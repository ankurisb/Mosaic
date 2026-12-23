import { describe, it, expect, afterEach } from 'vitest'
import net from 'node:net'
import crypto from 'node:crypto'
import { getServerEndpoints, serverThumbprints, leafDer, normThumb, thumbprint } from './opcua-endpoints'

// A tiny fake OPC UA server: answers HEL, OPN and one GetEndpoints MSG the way a real server does
// (UA TCP framing, UA Binary). Lets us test parsing, chunked replies and errors without a PLC.
const enc = {
  u8: (v: number) => Buffer.from([v]),
  u16: (v: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b },
  u32: (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b },
  i32: (v: number) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b },
  str: (s: string | null) => s == null ? enc.i32(-1) : Buffer.concat([enc.i32(Buffer.byteLength(s)), Buffer.from(s)]),
  bytes: (b: Buffer | null) => b == null ? enc.i32(-1) : Buffer.concat([enc.i32(b.length), b]),
  node4: (id: number) => Buffer.concat([enc.u8(1), enc.u8(0), enc.u16(id)]),
  respHeader: (status = 0) => Buffer.concat([Buffer.alloc(8), enc.u32(1), enc.u32(status), enc.u8(0), enc.i32(-1), enc.u8(0), enc.u8(0), enc.u8(0)]),
  frame: (type: string, final: string, body: Buffer) => { const h = Buffer.alloc(8); h.write(type + final, 0, 'ascii'); h.writeUInt32LE(8 + body.length, 4); return Buffer.concat([h, body]) },
}
// A fake DER certificate: SEQUENCE with long-form length, so leafDer has something real to parse.
function fakeCert(seed: string, extra = 0): Buffer {
  const content = crypto.createHash('sha512').update(seed).digest()
  const body = Buffer.concat([content, content, content])   // 192 bytes
  return Buffer.concat([Buffer.from([0x30, 0x81, body.length]), body, Buffer.alloc(extra)])
}
function endpoint(url: string, mode: number, policy: string, cert: Buffer | null): Buffer {
  return Buffer.concat([
    enc.str(url),
    enc.str('urn:fake:server'), enc.str('urn:fake:product'), enc.u8(2), enc.str('Fake Server'),
    enc.i32(0), enc.str(null), enc.str(null), enc.i32(1), enc.str(url),
    enc.bytes(cert), enc.i32(mode), enc.str(policy),
    enc.i32(2), enc.str('1'), enc.i32(0), enc.str(null), enc.str(null), enc.str(null), enc.str('2'), enc.i32(1), enc.str(null), enc.str(null), enc.str(null),
    enc.str('http://opcfoundation.org/UA-Profile/Transport/uatcp-uasc-uabinary'), enc.u8(mode === 3 ? 110 : 0),
  ])
}

type Mode = 'ok' | 'chunked' | 'refuse' | 'silent'
let server: net.Server | null = null
afterEach(() => { server?.close(); server = null })
async function fake(mode: Mode, cert: Buffer): Promise<string> {
  server = net.createServer(s => {
    let buf = Buffer.alloc(0)
    s.on('data', d => {
      buf = Buffer.concat([buf, d])
      while (buf.length >= 8 && buf.length >= buf.readUInt32LE(4)) {
        const size = buf.readUInt32LE(4); const type = buf.toString('ascii', 0, 3); buf = buf.subarray(size)
        if (mode === 'silent') continue
        if (type === 'HEL') {
          if (mode === 'refuse') { s.write(enc.frame('ERR', 'F', Buffer.concat([enc.u32(0x80130000), enc.str('BadSecurityChecksFailed')]))); s.end(); return }
          s.write(enc.frame('ACK', 'F', Buffer.concat([enc.u32(0), enc.u32(65536), enc.u32(65536), enc.u32(0), enc.u32(0)])))
        } else if (type === 'OPN') {
          s.write(enc.frame('OPN', 'F', Buffer.concat([
            enc.u32(77), enc.str('http://opcfoundation.org/UA/SecurityPolicy#None'), enc.bytes(null), enc.bytes(null), enc.u32(1), enc.u32(1),
            enc.node4(449), enc.respHeader(), enc.u32(0), enc.u32(77), enc.u32(5), Buffer.alloc(8), enc.u32(600000), enc.bytes(Buffer.alloc(0)),
          ])))
        } else if (type === 'MSG') {
          const payload = Buffer.concat([enc.node4(431), enc.respHeader(), enc.i32(3),
            endpoint('opc.tcp://fake:4840', 1, 'http://opcfoundation.org/UA/SecurityPolicy#None', cert),
            endpoint('opc.tcp://fake:4840', 3, 'http://opcfoundation.org/UA/SecurityPolicy#Basic256Sha256', cert),
            endpoint('opc.tcp://fake:4840', 3, 'http://opcfoundation.org/UA/SecurityPolicy#Aes256_Sha256_RsaPss', cert)])
          const sec = (seq: number) => Buffer.concat([enc.u32(77), enc.u32(5), enc.u32(seq), enc.u32(2)])
          if (mode === 'chunked') {
            const cut = Math.floor(payload.length / 3)
            s.write(enc.frame('MSG', 'C', Buffer.concat([sec(2), payload.subarray(0, cut)])))
            s.write(enc.frame('MSG', 'C', Buffer.concat([sec(3), payload.subarray(cut, 2 * cut)])))
            s.write(enc.frame('MSG', 'F', Buffer.concat([sec(4), payload.subarray(2 * cut)])))
          } else s.write(enc.frame('MSG', 'F', Buffer.concat([sec(2), payload])))
        }
      }
    })
    s.on('error', () => {})
  })
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', () => r()))
  return `opc.tcp://127.0.0.1:${(server!.address() as net.AddressInfo).port}/UA/Fake`
}

describe('OPC UA GetEndpoints client (certificate pinning)', () => {
  it('reads endpoints, modes, token types and the certificate thumbprint', async () => {
    const cert = fakeCert('plant-1')
    const info = await getServerEndpoints(await fake('ok', cert), { timeoutMs: 3000 })
    expect(info.applicationUri).toBe('urn:fake:server')
    expect(info.applicationName).toBe('Fake Server')
    expect(info.endpoints.map(e => e.securityMode)).toEqual(['None', 'SignAndEncrypt', 'SignAndEncrypt'])
    expect(info.endpoints[0].userTokenTypes).toEqual(['Anonymous', 'UserName'])
    expect(serverThumbprints(info)).toEqual([thumbprint(cert)])
    expect(serverThumbprints(info)[0]).toMatch(/^[0-9A-F]{40}$/)
  })
  it('reassembles a reply split across chunks', async () => {
    const cert = fakeCert('plant-2')
    const info = await getServerEndpoints(await fake('chunked', cert), { timeoutMs: 3000 })
    expect(info.endpoints).toHaveLength(3)
    expect(serverThumbprints(info)).toEqual([thumbprint(cert)])
  })
  it('reports a server refusal with its status code', async () => {
    await expect(getServerEndpoints(await fake('refuse', fakeCert('x')), { timeoutMs: 3000 })).rejects.toThrow(/0x80130000 BadSecurityChecksFailed/)
  })
  it('gives up on a server that never answers', async () => {
    await expect(getServerEndpoints(await fake('silent', fakeCert('x')), { timeoutMs: 400 })).rejects.toThrow(/no answer|closed/)
  })
  it('thumbprints the leaf when the field holds a chain, and normalises pasted thumbprints', () => {
    const leaf = fakeCert('leaf'); const chain = Buffer.concat([leaf, fakeCert('ca')])
    expect(leafDer(chain).equals(leaf)).toBe(true)
    expect(thumbprint(leafDer(chain))).toBe(thumbprint(leaf))
    expect(normThumb('26:48:32 2c f8')).toBe('2648322CF8')
  })
  it('rejects a non-OPC UA address before connecting', async () => {
    await expect(getServerEndpoints('http://plc:4840')).rejects.toThrow(/opc\.tcp/)
  })
})
