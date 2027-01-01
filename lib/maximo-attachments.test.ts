// Maximo attachments (doclinks), end to end: the real connector process against the simulator, the file
// travelling as an MCP embedded resource, and Mosaic reading its text with the chat-upload parser (pdf-parse).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { startSim, makeData } from '../tools/maximo-connector/sim/maximo-sim.mjs'
import { makePdf, reportText } from '../tools/maximo-connector/sim/maximo-sim-docs.mjs'
import { readDocumentBlocks, readDocument } from './mcp-documents'
import { normalizeResult } from './mcp-gateway'

type Row = Record<string, any>
const DATA = makeData({ wo: 5000, assets: 300 }) as Row
const W0 = DATA.mxapiwodetail[0]
const TOKEN = 'attach-token-0123456789abcdef'
let sim: any, proc: ChildProcess, port = 0
const procs: ChildProcess[] = []

async function bridge(env: Record<string, string>, p: number) {
  const c = spawn(process.execPath, [path.resolve('tools/maximo-connector/maximo-mcp.mjs')], { env: { PATH: process.env.PATH || '', PORT: String(p), MCP_TOKEN: TOKEN, MAXIMO_ALLOW_HTTP: '1', ...env } as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] }) as ChildProcess
  procs.push(c)
  await new Promise<void>((res, rej) => { let out = ''; const t = setTimeout(() => rej(new Error(out)), 6000); c.stdout?.on('data', (d: Buffer) => { out += d; if (/MCP on/.test(out)) { clearTimeout(t); res() } }); c.stderr?.on('data', (d: Buffer) => { out += d }); c.on('exit', x => { clearTimeout(t); rej(new Error(`exit ${x}: ${out}`)) }) })
  return c
}
const call = async (name: string, args: Row, p = port) => {
  const r = await fetch(`http://127.0.0.1:${p}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
  return ((await r.json()) as Row).result as Row
}
// What the gateway does with a result: normalise, then read the file blocks.
const asMosaic = async (result: Row) => { const n = normalizeResult(result); const docs = await readDocumentBlocks(result.content); return { value: n.value as Row, docs, nonText: n.nonText } }

beforeAll(async () => {
  sim = await startSim({ data: DATA })
  port = 19950 + Math.floor(Math.random() * 40)
  proc = await bridge({ MAXIMO_URL: `http://127.0.0.1:${sim.port}/maximo`, MAXIMO_APIKEY: sim.key }, port)
}, 20000)
afterAll(async () => { for (const p of procs) p.kill(); await sim?.close() })

describe('Maximo attachments: listing', () => {
  it('lists a work order\'s attachments with id, name, type, size and link type', async () => {
    const r = (await call('list_attachments', { key: W0.wonum, siteid: W0.siteid })).structuredContent
    expect(r.found).toBe(true)
    const names = r.attachments.map((a: Row) => a.file_name)
    expect(names).toEqual(expect.arrayContaining([`${W0.wonum}-scan.pdf`, `${W0.wonum}-readings.csv`, 'OEM manual', `${W0.wonum}-notes.txt`]))
    const csv = r.attachments.find((a: Row) => a.id === '990002')
    expect(csv).toMatchObject({ type: 'text/csv', doc_type: 'Attachments', link_type: 'FILE' })
    expect(csv.size_bytes).toBeGreaterThan(50)
    expect(r.how_to_read).toMatch(/get_attachment/)
  })
  it('an asset\'s attachments (manuals); a record with none; a record that does not exist', async () => {
    const a = DATA.mxapiasset[3]
    const r = (await call('list_attachments', { object: 'assets', key: a.assetnum, siteid: a.siteid })).structuredContent
    expect(r.attachments[0].file_name).toBe(`${a.assetnum}-manual.txt`)
    const none = DATA.mxapiwodetail.find((w: Row, i: number) => i % 211 !== 0 && i > 0)
    expect((await call('list_attachments', { key: none.wonum, siteid: none.siteid })).structuredContent).toMatchObject({ found: true, count: 0 })
    expect((await call('list_attachments', { key: 'NOPE-1', siteid: W0.siteid })).structuredContent.found).toBe(false)
  })
  it('an object that keeps no attachments says so instead of failing', async () => {
    const loc = DATA.mxapioperloc[0]
    const r = (await call('list_attachments', { object: 'locations', key: loc.location, siteid: loc.siteid })).structuredContent
    expect(r).toMatchObject({ count: 0 })
    expect(r.reason).toMatch(/keeps no attachments/)
  })
  it('usage errors name what is missing', async () => {
    const r = await call('get_attachment', { key: W0.wonum })
    expect(JSON.stringify(r)).toMatch(/needs id/)
  })
})

describe('Maximo attachments: reading', () => {
  const pdfDoc = DATA.mxapidocinfo.find((d: Row) => /report/.test(d.document))
  it('a PDF report: the file is an embedded resource, Mosaic reads its text, and no base64 reaches the JSON', async () => {
    const w = DATA.mxapiwodetail.find((x: Row) => x.wonum === pdfDoc.ownerid)
    const res = await call('get_attachment', { key: w.wonum, siteid: w.siteid, id: String(pdfDoc.docinfoid) })
    expect(res.content.map((c: Row) => c.type)).toEqual(['text', 'resource'])
    expect(res.content[1].resource.mimeType).toBe('application/pdf')
    expect(JSON.stringify(res.structuredContent)).not.toMatch(/base64|JVBERi/)
    const m = await asMosaic(res)
    expect(m.docs).toHaveLength(1)
    expect(m.docs[0].text).toMatch(/Vibration 7\.1 mm\/s RMS/)
    expect(m.docs[0].text).toMatch(new RegExp(w.wonum))
    expect(m.value.attachment).toMatchObject({ file_name: pdfDoc.urlname.split('/').pop(), type: 'application/pdf' })
  }, 20000)
  it('CSV and text files are read as text', async () => {
    const csv = await asMosaic(await call('get_attachment', { key: W0.wonum, siteid: W0.siteid, id: '990002' }))
    expect(csv.docs[0].text).toMatch(/2026-12-03T08:00,92,7\.1/)
    const txt = await asMosaic(await call('get_attachment', { key: W0.wonum, siteid: W0.siteid, id: '990005' }))
    expect(txt.docs[0].text).toMatch(/coupling guard missing bolt/)
  })
  it('a scanned PDF says it has no text layer; a photo says it has no text; neither is guessed at', async () => {
    const scan = await asMosaic(await call('get_attachment', { key: W0.wonum, siteid: W0.siteid, id: '990001' }))
    expect(scan.docs[0].text).toBeUndefined()
    expect(scan.docs[0].note).toMatch(/no text layer/)
    const photo = DATA.mxapidocinfo.find((d: Row) => /photo/.test(d.document))
    const w = DATA.mxapiwodetail.find((x: Row) => x.wonum === photo.ownerid)
    const p = await asMosaic(await call('get_attachment', { key: w.wonum, siteid: w.siteid, id: String(photo.docinfoid) }))
    expect(p.docs[0].note).toMatch(/picture: it has no text[\s\S]*do not guess/)
  }, 20000)
  it('a link attachment is not fetched; a file over the size cap is not downloaded', async () => {
    const link = (await call('get_attachment', { key: W0.wonum, siteid: W0.siteid, id: '990003' })).structuredContent
    expect(link.reason).toMatch(/is a link \(URL\)[\s\S]*not fetched/)
    const before = (await (await fetch(`http://127.0.0.1:${sim.port}/__sim`)).json()) as Row
    const big = await call('get_attachment', { key: W0.wonum, siteid: W0.siteid, id: '990004' })
    expect(big.structuredContent.reason).toMatch(/larger than this connection's 20 MB limit/)
    expect(big.content).toHaveLength(1)
    void before
  }, 30000)
  it('a smaller cap from the connection setting applies', async () => {
    const p2 = port + 100
    await bridge({ MAXIMO_URL: `http://127.0.0.1:${sim.port}/maximo`, MAXIMO_APIKEY: sim.key, MAXIMO_ATTACHMENT_MAX_MB: '1' }, p2)
    const csv = await call('get_attachment', { key: W0.wonum, siteid: W0.siteid, id: '990002' }, p2)
    expect(csv.content).toHaveLength(2)
    const w = DATA.mxapiwodetail.find((x: Row) => x.wonum === pdfDoc.ownerid)
    expect((await call('get_attachment', { key: w.wonum, siteid: w.siteid, id: String(pdfDoc.docinfoid) }, p2)).content).toHaveLength(2)
    expect((await call('get_attachment', { key: W0.wonum, siteid: W0.siteid, id: '990004' }, p2)).structuredContent.reason).toMatch(/1 MB limit/)
  }, 30000)
  it('an unknown attachment id lists the real ones', async () => {
    const r = (await call('get_attachment', { key: W0.wonum, siteid: W0.siteid, id: '123' })).structuredContent
    expect(r.found).toBe(false)
    expect(r.attachments.length).toBeGreaterThan(3)
  })
})

describe('MCP documents (any server)', () => {
  it('reads embedded text resources, caps long text, refuses huge files, reads HTML as text', async () => {
    const long = 'x'.repeat(30000)
    const [a, b] = await readDocumentBlocks([{ type: 'resource', resource: { uri: 'file:///a.txt', mimeType: 'text/plain', text: long } }, { type: 'resource', resource: { uri: 'x://r/page', mimeType: 'text/html', blob: Buffer.from('<p>Hello <b>plant</b></p><script>x()</script>').toString('base64') } }])
    expect(a.text!.length).toBe(20000); expect(a.truncated).toBe(true)
    expect(b.name).toBe('page.html'); expect(b.text).toBe('Hello plant')
    const huge = await readDocument(Buffer.alloc(21 * 1024 * 1024), 'h.pdf', 'application/pdf')
    expect(huge.note).toMatch(/over the 20 MB limit/)
    const odd = await readDocument(Buffer.from('PK'), 'x.dwg', 'application/acad')
    expect(odd.note).toMatch(/not read as text/)
  })
  it('a real PDF is read through the shared parser; at most five files per result', async () => {
    const pdf = makePdf(reportText('WO-1', 'permit')).toString('base64')
    const docs = await readDocumentBlocks(Array.from({ length: 7 }, (_, i) => ({ type: 'resource', resource: { uri: `x:///p${i}.pdf`, mimeType: 'application/pdf', blob: pdf } })))
    expect(docs).toHaveLength(5)
    expect(docs[0].text).toMatch(/Fire watch required/)
  }, 20000)
  it('image blocks become a note, never data', async () => {
    const [d] = await readDocumentBlocks([{ type: 'image', data: Buffer.from('abc').toString('base64'), mimeType: 'image/png' }])
    expect(d).toMatchObject({ name: 'image.png', mime: 'image/png' })
    expect(JSON.stringify(d)).not.toMatch(/YWJj/)
  })
})
