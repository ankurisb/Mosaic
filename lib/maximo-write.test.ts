// Maximo write tools (create WO / SR, work log, status, field update) against the simulator: what is sent, what
// Maximo refuses, what is read back, and the rules that hold whatever the caller asks (no delete, site scope,
// no key/status edits through update, no double write on a retry, nothing offered unless writing is enabled).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
// @ts-ignore plain ESM module, no types
import { startSim, makeData } from '../tools/maximo-connector/sim/maximo-sim.mjs'
// @ts-ignore plain ESM module, no types
import { maximoError } from '../tools/maximo-connector/maximo-core.mjs'
// @ts-ignore plain ESM module, no types
import { makeWriter, WRITE_TOOLS } from '../tools/maximo-connector/maximo-write.mjs'
import { classifyTool, normalizeDecision } from './mcp-policy'

type Row = Record<string, any>
const DATA = makeData({ wo: 3000, assets: 600, locations: 60, pms: 50, srs: 200, items: 60 })
let sim: any, base = ''
const url = (rel: string, p: Row = {}) => { const u = new URL(rel, base); for (const [k, v] of Object.entries(p)) u.searchParams.set(k, String(v)); return u }
const get = async (rel: string, p: Row = {}) => { const r = await fetch(url(rel, p), { headers: { apikey: sim.key } }); const b = await r.text(); if (!r.ok) throw new Error(maximoError(r.status, b, rel)); return JSON.parse(b) }
const sent: Row[] = []
const send = async ({ method, rel, params, headers, body }: Row) => {
  sent.push({ method, rel, params, headers, body })
  const r = await fetch(url(rel, params), { method, headers: { apikey: sim.key, 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
  const t = await r.text()
  if (![200, 201, 204].includes(r.status)) throw new Error(maximoError(r.status, t, `write to ${rel}`))
  return { status: r.status, json: t ? JSON.parse(t) : null, location: r.headers.get('location') }
}
let clock = Date.parse('2026-12-31T00:00:00Z')
const W = (extra: Row = {}) => makeWriter({ send, get, now: () => clock, ...extra })
const ctl = (b: Row) => fetch(`http://127.0.0.1:${sim.port}/__sim`, { method: 'POST', body: JSON.stringify(b) }).then(r => r.json())
const site = DATA.mxapiasset[0].siteid as string
const asset = DATA.mxapiasset[0].assetnum as string

beforeAll(async () => { sim = await startSim({ data: DATA }); base = `http://127.0.0.1:${sim.port}/maximo/api/` })
afterAll(async () => { await sim?.close() })

describe('maximo writes', () => {
  it('creates a work order in WAPPR, records who wrote it, and returns what Maximo stored', async () => {
    const w = W()
    const r = await w.call('create_workorder', { siteid: site, description: 'Recurring seal leak — inspect pump', long_description: 'Mosaic RCA: 4 CM WOs in 30 days, LEAK.', assetnum: asset, worktype: 'CM', wopriority: 2 })
    expect(r.created).toBe('work order')
    expect(r.status).toBe('WAPPR')
    const stored = DATA.mxapiwodetail.find((x: Row) => x.wonum === r.wonum)
    expect(stored).toMatchObject({ siteid: site, assetnum: asset, worktype: 'CM', wopriority: 2, status: 'WAPPR' })
    expect(stored.description_longdescription).toMatch(/Mosaic RCA[\s\S]*Written by Mosaic after approval/)
  })
  it('does not write twice when the same call is repeated (model retry), but does after 10 minutes', async () => {
    const w = W(); const a = { siteid: site, description: 'Dedupe check', assetnum: asset }
    const n0 = DATA.mxapiwodetail.length
    const r1 = await w.call('create_workorder', a)
    const r2 = await w.call('create_workorder', a)
    expect(r2.wonum).toBe(r1.wonum); expect(r2.duplicate).toMatch(/not written again/)
    expect(DATA.mxapiwodetail.length).toBe(n0 + 1)
    clock += 11 * 60 * 1000
    const r3 = await w.call('create_workorder', a)
    expect(r3.wonum).not.toBe(r1.wonum)
  })
  it('creates a service request', async () => {
    const r = await W().call('create_service_request', { siteid: site, description: 'Noise from conveyor', assetnum: asset, reportedpriority: 2 })
    expect(r).toMatchObject({ created: 'service request', status: 'NEW', siteid: site })
  })
  it('refuses what Maximo would refuse, with Maximo\'s reason, and long descriptions before sending', async () => {
    await expect(W().call('create_workorder', { siteid: 'NOWHERE', description: 'x' })).rejects.toThrow(/BMXAA4153E[\s\S]*Site NOWHERE is not valid/)
    await expect(W().call('create_workorder', { siteid: site, description: 'x', assetnum: 'NO-SUCH' })).rejects.toThrow(/Asset NO-SUCH is not valid/)
    const before = sent.length
    await expect(W().call('create_workorder', { siteid: site, description: 'y'.repeat(101) })).rejects.toThrow(/101 characters; Maximo allows 100 \(put the rest in long_description\)/)
    expect(sent.length).toBe(before)                                     // nothing sent
  })
  it('adds a work log and keeps the existing ones', async () => {
    const wo = DATA.mxapiwodetail.find((x: Row) => x.status === 'INPRG')
    wo.worklog = [{ description: 'earlier note', logtype: 'CLIENTNOTE' }]
    const r = await W().call('add_worklog', { object: 'workorder', record: wo.wonum, siteid: wo.siteid, summary: 'Mosaic finding', details: 'Vibration up 40% since 12 Dec.' })
    expect(r.log_entries_now).toBe(2)
    expect(wo.worklog.map((l: Row) => l.description)).toEqual(['earlier note', 'Mosaic finding'])
    const last = sent[sent.length - 1]
    expect(last.headers).toMatchObject({ 'x-method-override': 'PATCH', patchtype: 'MERGE' })
  })
  it('changes status through Maximo\'s changeStatus and confirms it; Maximo\'s rules decide', async () => {
    const wo = DATA.mxapiwodetail.find((x: Row) => x.status === 'WAPPR')
    const r = await W().call('change_status', { object: 'workorder', record: wo.wonum, siteid: wo.siteid, status: 'appr', memo: 'Approved after review in Mosaic' })
    expect(r).toMatchObject({ from: 'WAPPR', to: 'APPR', confirmed: true })
    expect(sent[sent.length - 1].params.action).toBe('wsmethod:changeStatus')
    const closed = DATA.mxapiwodetail.find((x: Row) => x.status === 'CLOSE')
    await expect(W().call('change_status', { object: 'workorder', record: closed.wonum, siteid: closed.siteid, status: 'INPRG' })).rejects.toThrow(/BMXAA4590E[\s\S]*cannot be changed from CLOSE to INPRG/)
    const same = await W().call('change_status', { object: 'workorder', record: wo.wonum, siteid: wo.siteid, status: 'APPR' })
    expect(same.unchanged).toBe(true)
  })
  it('closes and cancels when asked (allowed scope), never deletes', async () => {
    const comp = DATA.mxapiwodetail.find((x: Row) => x.status === 'COMP')
    expect((await W().call('change_status', { object: 'workorder', record: comp.wonum, siteid: comp.siteid, status: 'CLOSE' })).to).toBe('CLOSE')
    const wappr = DATA.mxapiwodetail.find((x: Row) => x.status === 'WAPPR')
    expect((await W().call('change_status', { object: 'workorder', record: wappr.wonum, siteid: wappr.siteid, status: 'CAN' })).to).toBe('CAN')
    expect((await ctl({})).stats.deletes).toBe(0)
    expect(sent.every(s => s.method === 'POST' && (!s.headers?.['x-method-override'] || s.headers['x-method-override'] === 'PATCH'))).toBe(true)
  })
  it('updates plain fields with before/after, and refuses keys, site, status, lists and denied objects', async () => {
    const wo = DATA.mxapiwodetail.find((x: Row) => x.status === 'APPR')
    const r = await W().call('update_record', { object: 'workorder', record: wo.wonum, siteid: wo.siteid, changes: { wopriority: 1, description: 'Raised by Mosaic' } })
    expect(r.fields.wopriority).toMatchObject({ after: 1, as_requested: true })
    expect(r.fields.description.after).toBe('Raised by Mosaic')
    for (const ch of [{ wonum: '1' }, { siteid: 'X' }, { status: 'COMP' }, { orgid: 'X' }, { worklog: [{ description: 'x' }] }, { 'bad name': 1 }])
      await expect(W().call('update_record', { object: 'workorder', record: wo.wonum, siteid: wo.siteid, changes: ch })).rejects.toThrow(/cannot be changed|only plain values|not a valid Maximo attribute/)
    await expect(W().call('update_record', { object: 'mxapiuser', record: 'MAXADMIN', siteid: site, changes: { status: 'x' } })).rejects.toThrow(/not readable|cannot be changed/)
    await expect(W().call('update_record', { object: 'workorder', key: 'NOPE', siteid: site, changes: { wopriority: 1 } })).rejects.toThrow(/work order NOPE not found/)
  })
  it('keeps writes inside the connection\'s sites', async () => {
    const other = DATA.mxapiwodetail.find((x: Row) => x.siteid !== site)
    await expect(W({ sites: [site] }).call('change_status', { object: 'workorder', record: other.wonum, siteid: other.siteid, status: 'APPR' })).rejects.toThrow(/outside this connection's sites/)
    await expect(W({ sites: [site] }).call('create_workorder', { siteid: other.siteid, description: 'x' })).rejects.toThrow(/outside this connection's sites/)
  })
  it('explains a user that may read but not write', async () => {
    await ctl({ fault: { readonly_user: true } })
    try { await expect(W().call('create_service_request', { siteid: site, description: 'blocked' })).rejects.toThrow(/HTTP 403 BMXAA9051E[\s\S]*not authorized to insert/) }
    finally { await ctl({ reset: true }) }
  })
})

describe('write tools are offered only when enabled, and always need a person\'s approval in Mosaic', () => {
  let proc: ChildProcess | null = null
  const TOKEN = 'write-token-0123456789abcdef'
  async function bridge(allow: boolean, port: number) {
    proc = spawn(process.execPath, [path.resolve('tools/maximo-connector/maximo-mcp.mjs')], { env: { PATH: process.env.PATH || '', PORT: String(port), MCP_TOKEN: TOKEN, MAXIMO_URL: `http://127.0.0.1:${sim.port}/maximo`, MAXIMO_ALLOW_HTTP: '1', MAXIMO_APIKEY: sim.key, ...(allow ? { MAXIMO_ALLOW_WRITE: '1' } : {}) } as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] }) as ChildProcess
    await new Promise<void>((res, rej) => { let out = ''; const t = setTimeout(() => rej(new Error(out)), 5000); proc!.stdout?.on('data', (d: Buffer) => { out += d; if (/MCP on/.test(out)) { clearTimeout(t); res() } }) })
  }
  const mcp = async (port: number, method: string, params: Row = {}) => (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as Row
  afterAll(() => { proc?.kill() })
  it('read-only connection: no write tools listed, and a write call is refused', async () => {
    await bridge(false, 18931)
    const list = (await mcp(18931, 'tools/list')).result.tools.map((t: Row) => t.name)
    expect(list).not.toContain('create_workorder')
    const r = await mcp(18931, 'tools/call', { name: 'create_workorder', arguments: { siteid: site, description: 'x' } })
    expect(JSON.stringify(r)).toMatch(/writing is not enabled/)
    proc!.kill(); proc = null
  })
  it('write-enabled connection: write tools listed as not read-only; Mosaic classes them as writes needing approval', async () => {
    await bridge(true, 18932)
    const tools = (await mcp(18932, 'tools/list')).result.tools as Row[]
    for (const t of WRITE_TOOLS) {
      const listed = tools.find(x => x.name === t.name)!
      expect(listed.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false })
      const c = classifyTool(listed as never)
      expect(c.cls).toBe('write')
      expect(normalizeDecision(c.cls, 'allow')).toBe('confirm')     // an admin cannot make a write run unattended
    }
    const r = await mcp(18932, 'tools/call', { name: 'create_service_request', arguments: { siteid: site, description: 'From the bridge' } })
    expect(r.result.structuredContent).toMatchObject({ created: 'service request', status: 'NEW' })
    expect((await ctl({})).stats.deletes).toBe(0)
  })
})
