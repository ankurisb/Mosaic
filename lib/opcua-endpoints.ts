// Minimal, dependency-free OPC UA client for ONE service: GetEndpoints over an unsecured channel
// (SecurityPolicy None, the discovery path every OPC UA server must offer). Mosaic uses it only to
// read the plant server's application certificate, so an administrator can confirm its thumbprint
// once and Mosaic can refuse to connect if the certificate later changes (the OPC Foundation MCP
// server's GetEndpoints tool does not return the certificate).
//
// Wire format: OPC 10000-6 (UA TCP + UA Binary). Messages: HEL/ACK, OPN (None), MSG GetEndpoints, CLO.

import net from 'node:net'
import crypto from 'node:crypto'

export interface UaEndpoint {
  endpointUrl: string
  securityMode: 'None' | 'Sign' | 'SignAndEncrypt' | 'Invalid'
  securityPolicyUri: string
  securityLevel: number
  userTokenTypes: string[]
  certificate: { thumbprintSha1: string; sha256: string; bytes: number; validTo?: string } | null
}
export interface UaServerInfo { applicationUri: string; productUri: string; applicationName: string; endpoints: UaEndpoint[] }

const POLICY_NONE = 'http://opcfoundation.org/UA/SecurityPolicy#None'
const MODES = ['Invalid', 'None', 'Sign', 'SignAndEncrypt'] as const
const TOKEN_TYPES = ['Anonymous', 'UserName', 'Certificate', 'IssuedToken']

// ── Encoder ──────────────────────────────────────────────────────────────────
class W {
  private parts: Buffer[] = []
  u8(v: number) { const b = Buffer.alloc(1); b.writeUInt8(v); this.parts.push(b); return this }
  u16(v: number) { const b = Buffer.alloc(2); b.writeUInt16LE(v); this.parts.push(b); return this }
  u32(v: number) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); this.parts.push(b); return this }
  i32(v: number) { const b = Buffer.alloc(4); b.writeInt32LE(v); this.parts.push(b); return this }
  i64(v: bigint) { const b = Buffer.alloc(8); b.writeBigInt64LE(v); this.parts.push(b); return this }
  str(s: string | null) { if (s == null) return this.i32(-1); const b = Buffer.from(s, 'utf8'); this.i32(b.length); this.parts.push(b); return this }
  bytes(b: Buffer | null) { if (b == null) return this.i32(-1); this.i32(b.length); this.parts.push(b); return this }
  raw(b: Buffer) { this.parts.push(b); return this }
  /** Four-byte NodeId (namespace 0, id < 65536). */
  nodeId(id: number) { return this.u8(0x01).u8(0).u16(id) }
  nullNodeId() { return this.u8(0x00).u8(0x00) }
  buf() { return Buffer.concat(this.parts) }
}
// OPC UA DateTime: 100 ns ticks since 1601-01-01.
const uaNow = () => BigInt(Date.now()) * BigInt(10_000) + BigInt("116444736000000000")

function requestHeader(w: W, handle: number, timeoutMs: number) {
  w.nullNodeId()            // AuthenticationToken
    .i64(uaNow())           // Timestamp
    .u32(handle)            // RequestHandle
    .u32(0)                 // ReturnDiagnostics
    .str(null)              // AuditEntryId
    .u32(timeoutMs)         // TimeoutHint
    .nullNodeId().u8(0)     // AdditionalHeader: ExtensionObject, no body
}

function frame(type: 'HEL' | 'OPN' | 'MSG' | 'CLO', body: Buffer): Buffer {
  const h = Buffer.alloc(8)
  h.write(type, 0, 'ascii'); h.write('F', 3, 'ascii'); h.writeUInt32LE(8 + body.length, 4)
  return Buffer.concat([h, body])
}

// ── Decoder ──────────────────────────────────────────────────────────────────
class R {
  constructor(private b: Buffer, public o = 0) {}
  need(n: number) { if (this.o + n > this.b.length) throw new Error('OPC UA message truncated') }
  u8() { this.need(1); return this.b.readUInt8(this.o++) }
  u16() { this.need(2); const v = this.b.readUInt16LE(this.o); this.o += 2; return v }
  u32() { this.need(4); const v = this.b.readUInt32LE(this.o); this.o += 4; return v }
  i32() { this.need(4); const v = this.b.readInt32LE(this.o); this.o += 4; return v }
  skip(n: number) { this.need(n); this.o += n }
  str(): string | null { const n = this.i32(); if (n < 0) return null; this.need(n); const s = this.b.toString('utf8', this.o, this.o + n); this.o += n; return s }
  bytes(): Buffer | null { const n = this.i32(); if (n < 0) return null; this.need(n); const s = this.b.subarray(this.o, this.o + n); this.o += n; return Buffer.from(s) }
  nodeId(): number {
    const enc = this.u8()
    let id = -1
    switch (enc & 0x3f) {
      case 0: id = this.u8(); break
      case 1: this.u8(); id = this.u16(); break
      case 2: this.u16(); id = this.u32(); break
      case 3: this.u16(); this.str(); break
      case 4: this.u16(); this.skip(16); break
      case 5: this.u16(); this.bytes(); break
      default: throw new Error(`bad NodeId encoding ${enc}`)
    }
    if (enc & 0x80) this.str()        // NamespaceUri
    if (enc & 0x40) this.u32()        // ServerIndex
    return id
  }
  extObj() { this.nodeId(); const enc = this.u8(); if (enc === 1 || enc === 2) this.bytes() }
  diag(depth = 0) {
    const m = this.u8()
    if (m & 0x01) this.i32(); if (m & 0x02) this.i32(); if (m & 0x08) this.i32(); if (m & 0x04) this.i32()
    if (m & 0x10) this.str(); if (m & 0x20) this.u32()
    if (m & 0x40) { if (depth > 4) throw new Error('diagnostics too deep'); this.diag(depth + 1) }
  }
  locText(): string { const m = this.u8(); if (m & 1) this.str(); return (m & 2) ? (this.str() || '') : '' }
  strArray(): string[] { const n = this.i32(); const out: string[] = []; for (let i = 0; i < n; i++) out.push(this.str() || ''); return out }
  /** ResponseHeader; returns the ServiceResult status code. */
  responseHeader(): number {
    this.skip(8)                 // Timestamp
    this.u32()                   // RequestHandle
    const status = this.u32()    // ServiceResult
    this.diag()
    this.strArray()              // StringTable
    this.extObj()                // AdditionalHeader
    return status
  }
}

// ── Transport ────────────────────────────────────────────────────────────────
function parseUrl(endpointUrl: string): { host: string; port: number } {
  const m = /^opc\.tcp:\/\/(\[[^\]]+\]|[^:/]+)(?::(\d+))?(\/.*)?$/i.exec(endpointUrl.trim())
  if (!m) throw new Error('Endpoint must look like opc.tcp://host:port[/path]')
  return { host: m[1].replace(/^\[|\]$/g, ''), port: m[2] ? Number(m[2]) : 4840 }
}

// Internal marker for a dropped connection (distinct from a real OPC UA 'ERR' message, which carries a status code).
const FAIL = '\u0000fail'

/** Reads whole UA TCP messages (and reassembles chunked MSG/OPN replies). */
class Conn {
  private buf = Buffer.alloc(0)
  private waiters: Array<(m: { type: string; final: string; body: Buffer }) => void> = []
  private queue: Array<{ type: string; final: string; body: Buffer }> = []
  private err: Error | null = null
  constructor(private s: net.Socket) {
    s.on('data', d => { this.buf = Buffer.concat([this.buf, d]); this.drain() })
    s.on('error', e => this.fail(e))
    s.on('close', () => this.fail(new Error('connection closed by the server')))
  }
  private fail(e: Error) { if (!this.err) this.err = e; while (this.waiters.length) this.waiters.shift()!({ type: FAIL, final: 'F', body: Buffer.alloc(0) }) }
  private drain() {
    while (this.buf.length >= 8) {
      const size = this.buf.readUInt32LE(4)
      if (size < 8 || size > 16 * 1024 * 1024) { this.fail(new Error('bad OPC UA message size')); return }
      if (this.buf.length < size) return
      const m = { type: this.buf.toString('ascii', 0, 3), final: this.buf.toString('ascii', 3, 4), body: this.buf.subarray(8, size) }
      this.buf = this.buf.subarray(size)
      const w = this.waiters.shift(); if (w) w(m); else this.queue.push(m)
    }
  }
  next(): Promise<{ type: string; final: string; body: Buffer }> {
    const q = this.queue.shift(); if (q) return Promise.resolve(q)
    if (this.err) return Promise.reject(this.err)
    return new Promise(res => this.waiters.push(res)).then(m => { if ((m as { type: string }).type === FAIL) throw this.err || new Error('connection failed'); return m as { type: string; final: string; body: Buffer } })
  }
  send(b: Buffer) { this.s.write(b) }
}

function uaError(body: Buffer): Error {
  const r = new R(body)
  const code = r.u32(); const reason = r.str()
  return new Error(`OPC UA server refused: 0x${code.toString(16).padStart(8, '0')}${reason ? ` ${reason}` : ''}`)
}

/** Read the server's endpoints, including each endpoint's application certificate thumbprint. */
export async function getServerEndpoints(endpointUrl: string, opts: { timeoutMs?: number } = {}): Promise<UaServerInfo> {
  const { host, port } = parseUrl(endpointUrl)
  const timeoutMs = opts.timeoutMs ?? 10_000
  const socket = net.connect({ host, port })
  socket.setNoDelay(true)
  const timer = setTimeout(() => socket.destroy(new Error(`no answer from ${host}:${port} within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs)
  const conn = new Conn(socket)
  try {
    await new Promise<void>((res, rej) => { socket.once('connect', () => res()); socket.once('error', rej) })
    // Hello
    conn.send(frame('HEL', new W().u32(0).u32(65536).u32(65536).u32(0).u32(0).str(endpointUrl).buf()))
    let m = await conn.next()
    if (m.type === 'ERR') throw uaError(m.body)
    if (m.type !== 'ACK') throw new Error(`unexpected ${m.type} after Hello`)

    // OpenSecureChannel (None)
    const opnBody = new W()
    opnBody.u32(0).str(POLICY_NONE).bytes(null).bytes(null)   // channel id, asym security header
      .u32(1).u32(1)                                           // sequence number, request id
      .nodeId(446)                                             // OpenSecureChannelRequest_Encoding_DefaultBinary
    requestHeader(opnBody, 1, timeoutMs)
    opnBody.u32(0).u32(0).u32(1).i32(0).u32(600_000)          // protocol version, Issue, mode None, empty nonce, lifetime
    conn.send(frame('OPN', opnBody.buf()))
    m = await conn.next()
    if (m.type === 'ERR') throw uaError(m.body)
    if (m.type !== 'OPN') throw new Error(`unexpected ${m.type} after OpenSecureChannel`)
    let r = new R(m.body)
    const channelId = r.u32(); r.str(); r.bytes(); r.bytes(); r.u32(); r.u32()
    if (r.nodeId() !== 449) throw new Error('unexpected OpenSecureChannel response')
    const opnStatus = r.responseHeader()
    if (opnStatus !== 0) throw new Error(`OpenSecureChannel failed: 0x${opnStatus.toString(16)}`)
    r.u32()                                                    // server protocol version
    r.u32(); const tokenId = r.u32()                           // SecurityToken.ChannelId, TokenId

    // GetEndpoints
    const msg = new W()
    msg.u32(channelId).u32(tokenId).u32(2).u32(2).nodeId(428)  // symmetric header, sequence header, GetEndpointsRequest
    requestHeader(msg, 2, timeoutMs)
    msg.str(endpointUrl).i32(-1).i32(-1)                       // EndpointUrl, LocaleIds, ProfileUris
    conn.send(frame('MSG', msg.buf()))
    const chunks: Buffer[] = []
    for (;;) {
      m = await conn.next()
      if (m.type === 'ERR') throw uaError(m.body)
      if (m.type !== 'MSG') throw new Error(`unexpected ${m.type} reply`)
      if (m.final === 'A') throw new Error('server aborted the GetEndpoints reply')
      chunks.push(m.body.subarray(16))                          // after channel id, token id, sequence header
      if (m.final === 'F') break
      if (chunks.length > 64) throw new Error('GetEndpoints reply too large')
    }
    r = new R(Buffer.concat(chunks))
    if (r.nodeId() !== 431) throw new Error('unexpected GetEndpoints response')
    const st = r.responseHeader()
    if (st !== 0) throw new Error(`GetEndpoints failed: 0x${st.toString(16)}`)
    const n = r.i32()
    const endpoints: UaEndpoint[] = []
    let app = { applicationUri: '', productUri: '', applicationName: '' }
    for (let i = 0; i < Math.max(0, n); i++) {
      const url = r.str() || ''
      const applicationUri = r.str() || '', productUri = r.str() || '', applicationName = r.locText()
      r.i32(); r.str(); r.str(); r.strArray()                  // ApplicationType, GatewayServerUri, DiscoveryProfileUri, DiscoveryUrls
      if (!app.applicationUri) app = { applicationUri, productUri, applicationName }
      const cert = r.bytes()
      const mode = r.i32()
      const policy = r.str() || ''
      const nt = r.i32(); const tokens: string[] = []
      for (let k = 0; k < Math.max(0, nt); k++) { r.str(); const tt = r.i32(); r.str(); r.str(); r.str(); tokens.push(TOKEN_TYPES[tt] || `type${tt}`) }
      r.str()                                                  // TransportProfileUri
      const level = r.u8()
      endpoints.push({
        endpointUrl: url, securityMode: MODES[mode] || 'Invalid', securityPolicyUri: policy, securityLevel: level, userTokenTypes: tokens,
        certificate: cert && cert.length ? { thumbprintSha1: thumbprint(leafDer(cert)), sha256: crypto.createHash('sha256').update(leafDer(cert)).digest('hex').toUpperCase(), bytes: cert.length, validTo: certValidTo(leafDer(cert)) } : null,
      })
    }
    // Close politely; the server drops the channel either way.
    try { const clo = new W(); clo.u32(channelId).u32(tokenId).u32(3).u32(3).nodeId(452); requestHeader(clo, 3, timeoutMs); conn.send(frame('CLO', clo.buf())) } catch { /* ignore */ }
    return { ...app, endpoints }
  } finally {
    clearTimeout(timer)
    socket.end(); setTimeout(() => socket.destroy(), 200).unref()
  }
}

/** Expiry of a DER certificate (ISO), or undefined if it cannot be parsed. */
export function certValidTo(der: Buffer): string | undefined {
  try { return new Date(new crypto.X509Certificate(der).validTo).toISOString() } catch { return undefined }
}

/** OPC UA application certificate thumbprint convention: SHA-1 of the DER certificate, upper-case hex. */
export function thumbprint(der: Buffer): string { return crypto.createHash('sha1').update(der).digest('hex').toUpperCase() }

/** A ServerCertificate field may hold a chain (leaf first); take the leaf's DER bytes. */
export function leafDer(b: Buffer): Buffer {
  // DER SEQUENCE: 0x30, then length (short or long form).
  if (b.length < 2 || b[0] !== 0x30) return b
  let len = b[1], hdr = 2
  if (len & 0x80) { const k = len & 0x7f; if (k < 1 || k > 4 || b.length < 2 + k) return b; len = 0; for (let i = 0; i < k; i++) len = (len << 8) | b[2 + i]; hdr = 2 + k }
  const total = hdr + len
  return total > 0 && total <= b.length ? b.subarray(0, total) : b
}

/** Normalise a pasted thumbprint ("AB:CD…", spaces, lower-case) for comparison. */
export function normThumb(s: string | null | undefined): string { return String(s || '').replace(/[^0-9a-f]/gi, '').toUpperCase() }

/** The certificate thumbprints a server presents (distinct; usually one). */
export function serverThumbprints(info: UaServerInfo): string[] {
  return [...new Set(info.endpoints.map(e => e.certificate?.thumbprintSha1).filter((x): x is string => !!x))]
}
