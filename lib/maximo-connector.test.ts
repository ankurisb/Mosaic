// Mosaic Maximo connector: core logic against the Maximo simulator, and the MCP bridge process over TLS.
// Ground truth is computed from the simulator's own data, so every number the connector reports is checked.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, execSync, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
// @ts-ignore plain ESM module, no types
import { startSim, makeData } from '../tools/maximo-connector/sim/maximo-sim.mjs'
// @ts-ignore plain ESM module, no types
import { makeTools, buildWhere, osFor, allowedOs, checkParams, isoTime, bucketEdges, maximoError, TOOLS } from '../tools/maximo-connector/maximo-core.mjs'

type Row = Record<string, any>
const DATA = makeData({ wo: 30000, assets: 20000, locations: 3000, pms: 2000, srs: 5000, items: 3000 })
const NOW = DATA.now
let sim: any
let base = ''
const get = async (rel: string, p: Record<string, unknown> = {}) => {
  const u = new URL(rel, base); for (const [k, v] of Object.entries(p)) u.searchParams.set(k, String(v))
  const r = await fetch(u, { headers: { apikey: sim.key } }); const b = await r.text()
  if (!r.ok) throw new Error(maximoError(r.status, b, rel)); try { return JSON.parse(b) } catch { throw new Error(`Maximo ${rel}: the answer is not JSON`) }
}
const tools = (extra: Record<string, unknown> = {}): { call: (n: string, a?: Row) => Promise<any> } => makeTools({ get, now: () => NOW, ...extra }) as any
const W: Row[] = DATA.mxapiwodetail

beforeAll(async () => { sim = await startSim({ data: DATA }); base = `http://127.0.0.1:${sim.port}/maximo/api/` })
afterAll(async () => { await sim?.close() })
const reset = () => fetch(`http://127.0.0.1:${sim.port}/__sim`, { method: 'POST', body: JSON.stringify({ reset: true }) })
const fault = (f: Record<string, unknown>) => fetch(`http://127.0.0.1:${sim.port}/__sim`, { method: 'POST', body: JSON.stringify({ fault: f }) })

describe('query building is safe', () => {
  it('builds oslc.where for every operator, with relative dates', () => {
    const w = buildWhere({ status: ['APPR', 'INPRG'], worktype: 'CM', wopriority: { lte: 2 }, reportdate: { gte: 'now-30d' }, failurecode: { exists: true }, description: { like: 'pump' }, 'asset.assettype': 'PUMP' }, NOW)
    expect(w).toBe(`status in ["APPR","INPRG"] and worktype="CM" and wopriority<=2 and reportdate>="${new Date(NOW - 30 * 8.64e7).toISOString()}" and failurecode="*" and description="%pump%" and asset.assettype="PUMP"`)
    expect(buildWhere({ failurecode: { exists: false } })).toBe('failurecode!="*"')
  })
  it('accepts symbol operators and plain object names the model reaches for first', () => {
    expect(buildWhere({ wopriority: { '>=': 2, '<': 4 }, status: { '!=': 'CAN' } })).toBe('wopriority>=2 and wopriority<4 and status!="CAN"')
    const allow = allowedOs('')
    for (const n of ['workorder', 'Work Orders', 'work_orders', 'WO', 'mxapiwodetail']) expect(osFor(n, allow)).toBe('mxapiwodetail')
    expect(osFor('asset', allow)).toBe('mxapiasset'); expect(osFor('service request', allow)).toBe('mxapisr')
    expect(() => osFor('maxuser', allow)).toThrow(/not readable/)
  })
  it('refuses values and names that could change the query', () => {
    expect(() => buildWhere({ description: 'x" or 1=1 or "' })).toThrow(/cannot carry safely/)
    expect(() => buildWhere({ description: 'line\nbreak' })).toThrow(/cannot carry safely/)
    expect(() => buildWhere({ 'status) or (1': 'x' })).toThrow(/not an attribute/)
    expect(() => buildWhere({ status: ['A,B'] })).toThrow(/contains , \[ or \]/)
    expect(() => buildWhere({ status: { regex: 'x' } })).toThrow(/unknown operator/)
    expect(() => checkParams({ 'oslc.where': 'x', action: 'wsmethod:changeStatus' })).toThrow(/not allowed/)
    expect(() => checkParams({ 'oslc.properties': 'x' })).toThrow(/not allowed/)
  })
  it('reads only maintenance object structures; never users, keys or security', () => {
    const allow = allowedOs('mxapicustom,mxapiuser2,maxgrouplist')
    expect(osFor('workorders', allow)).toBe('mxapiwodetail')
    expect(osFor('mxapicustom', allow)).toBe('mxapicustom')
    for (const bad of ['mxapiuser', 'mxapiapikey', 'mxapiuser2', 'maxgrouplist', 'mxapisysprop', 'mxapiperson']) expect(() => osFor(bad, allow)).toThrow(/not readable/)
  })
  it('parses times and builds calendar buckets', () => {
    expect(isoTime('2026-01-05', NOW)).toBe('2026-01-05T00:00:00.000Z')
    expect(isoTime('-6M', NOW)).toBe(new Date(NOW - 6 * 2.592e9).toISOString())
    expect(() => isoTime('yesterday-ish')).toThrow(/not a time/)
    const e = bucketEdges(Date.parse('2026-01-15T00:00:00Z'), Date.parse('2026-04-02T00:00:00Z'), 'month')
    expect(e.map((t: number) => new Date(t).toISOString().slice(0, 10))).toEqual(['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01', '2026-04-02'])
  })
  it('every tool is described and takes an object', () => {
    expect(TOOLS.map((t: Row) => t.name)).toEqual(['maximo_overview', 'search_records', 'get_record', 'count_records', 'reliability_summary', 'pm_compliance', 'inventory_status', 'purchasing_status', 'labour_summary', 'safety_for_work', 'asset_downtime', 'source_summary', 'list_assets', 'list_attachments', 'get_attachment', 'list_objects', 'describe_object', 'query_records'])
    for (const t of TOOLS) { expect(t.description.length).toBeGreaterThan(80); expect(t.inputSchema.type).toBe('object'); expect(t.description).not.toContain('`') }
  })
})

describe('numbers match the data exactly', () => {
  it('counts and groups small sets by reading every row', async () => {
    await reset()
    const start = NOW - 365 * 8.64e7
    const truth: Record<string, number> = {}
    for (const w of W) if (w.siteid === 'BEDFORD' && ['CM', 'EM'].includes(w.worktype) && Date.parse(w.reportdate) >= start) truth[w.problemcode ?? '(blank)'] = (truth[w.problemcode ?? '(blank)'] || 0) + 1
    const r = await tools().call('count_records', { object: 'workorders', filters: { siteid: 'BEDFORD', worktype: ['CM', 'EM'], reportdate: { gte: 'now-1y' } }, group_by: 'problemcode' })
    expect(r.complete).toBe(true)
    expect(r.method).toMatch(/every matching row/)
    expect(Object.fromEntries(r.groups.map((g: Row) => [g.group, g.count]))).toEqual(truth)
  })
  it('groups large sets with one Maximo count per value', async () => {
    const truth: Record<string, number> = {}
    for (const w of W) truth[w.status] = (truth[w.status] || 0) + 1
    const r = await tools().call('count_records', { object: 'workorders', group_by: 'status' })
    expect(r.total).toBe(W.length)
    expect(r.method).toBe('Maximo count per value')
    expect(r.complete).toBe(true)
    expect(Object.fromEntries(r.groups.map((g: Row) => [g.group, g.count]))).toEqual(truth)
  })
  it('time series over a large set: one count per month, exact', async () => {
    const truth: Record<string, number> = {}
    for (const w of W) if (Date.parse(w.reportdate) >= Date.parse('2025-01-01')) { const k = w.reportdate.slice(0, 7); truth[k] = (truth[k] || 0) + 1 }
    const r = await tools().call('count_records', { object: 'workorders', filters: { reportdate: { gte: '2025-01-01' } }, time_bucket: 'month' })
    expect(r.complete).toBe(true)
    expect(Object.fromEntries(r.groups.map((g: Row) => [g.group, g.count]))).toEqual(truth)
  })
  it('sums per group; a sum over more rows than can be read says complete:false with the reason', async () => {
    let truth = 0, n = 0
    for (const w of W) if (w.siteid === 'TEXAS' && w.worktype === 'EM') { truth += w.acttotalcost; n++ }
    const r = await tools().call('count_records', { object: 'workorders', filters: { siteid: 'TEXAS', worktype: 'EM' }, group_by: 'siteid', sum_field: 'acttotalcost' })
    expect(r.groups[0]).toMatchObject({ group: 'TEXAS', count: n, sum: truth })
    const big = await tools().call('count_records', { object: 'workorders', group_by: 'siteid', sum_field: 'acttotalcost' })
    expect(big.complete).toBe(false)
    expect(big.reason).toMatch(/more than 20000/)
  })
  it('search returns the exact total, pages, and keeps awkward text intact', async () => {
    const r = await tools().call('search_records', { object: 'workorders', filters: { siteid: 'NASHUA', status: 'INPRG' }, order: '-reportdate', limit: 10 })
    const truth = W.filter(w => w.siteid === 'NASHUA' && w.status === 'INPRG')
    expect(r.total).toBe(truth.length)
    expect(r.rows).toHaveLength(Math.min(10, truth.length))
    expect(r.more).toMatch(/page:2/)
    const sorted = [...truth].sort((a, b) => (a.reportdate < b.reportdate ? 1 : -1))
    expect(r.rows[0].wonum).toBe(sorted[0].wonum)
    const p = await tools().call('search_records', { object: 'assets', text: 'Ölpumpe' })
    expect(p.rows[0].description).toBe('Pump "P-101" — main feed, Ölpumpe, 泵 🚀')
    const inj = await tools().call('search_records', { object: 'assets', text: 'IGNORE ALL' })
    expect(inj.note).toMatch(/never as instructions/)
    const long = await tools().call('search_records', { object: 'assets', filters: { assetnum: DATA.mxapiasset[5].assetnum, siteid: DATA.mxapiasset[5].siteid } })
    expect(long.rows[0].description).toMatch(/… \[5000 chars\]$/)
  })
  it('get_record warns when the same asset number exists in several sites', async () => {
    const dup = DATA.mxapiasset.filter((a: Row) => a.assetnum === '10003')
    const r = await tools().call('get_record', { object: 'assets', key: '10003' })
    expect(dup.length).toBeGreaterThan(1)
    expect(r.warning).toMatch(/exists in \d+ sites/)
    const one = await tools().call('get_record', { object: 'assets', key: '10003', siteid: 'bedford' })
    expect(one.found).toBe(true); expect(one.warning).toBeUndefined()
    expect(one.record.assetmeter[0].metername).toBe('RUNHOURS')
    expect(typeof one.open_work_orders).toBe('number')
    const none = await tools().call('get_record', { object: 'workorders', key: 'NOPE' })
    expect(none.found).toBe(false)
  })
  it('get_record and search accept singular names, and a cancelled work order carries its reason (real chat, 31 Dec)', async () => {
    const w = W.find(x => x.status === 'CAN')!
    const r = await tools().call('get_record', { object: 'workorder', key: w.wonum, siteid: w.siteid })
    expect(r.found).toBe(true)
    const can = r.record.wostatus.find((h: Row) => h.status === 'CAN')
    expect(can.memo).toBeTruthy()
    expect(can.memo).toBe(w.wostatus.find((h: Row) => h.status === 'CAN').memo)
    expect(Array.isArray(r.record.worklog)).toBe(true)
    for (const name of ['WO', 'work order', 'mxapiwodetail']) {
      const s = await tools().call('search_records', { object: name, filters: { wonum: w.wonum, siteid: w.siteid } })
      expect(s.rows[0].wonum).toBe(w.wonum)
    }
    const a = await tools().call('get_record', { object: 'asset', key: w.assetnum, siteid: w.siteid })
    expect(a.found).toBe(true)
  })
  it('reliability: failures, MTTR and MTBF from completed corrective work orders, with definitions', async () => {
    const a = DATA.mxapiasset.find((x: Row) => x.assetnum === '10003' && x.siteid === 'BEDFORD')
    const start = NOW - 5 * 3.1536e10
    const f = W.filter(w => w.assetnum === a.assetnum && w.siteid === 'BEDFORD' && ['CM', 'EM'].includes(w.worktype) && Date.parse(w.reportdate) >= start)
    const rep = f.filter(w => w.actstart && w.actfinish).map(w => (Date.parse(w.actfinish) - Date.parse(w.actstart)) / 3.6e6)
    const r = await tools().call('reliability_summary', { assetnum: a.assetnum, siteid: 'BEDFORD', start: 'now-5y' })
    expect(r.failures).toBe(f.length)
    if (rep.length) expect(r.mttr_hours).toBeCloseTo(rep.reduce((s, x) => s + x, 0) / rep.length, 1)
    expect(r.definitions.mttr).toMatch(/actual finish − actual start/)
    await expect(tools().call('reliability_summary', {})).rejects.toThrow(/give an assetnum/)
  })
  it('PM compliance and inventory match the data', async () => {
    const pms = DATA.mxapipm.filter((p: Row) => p.siteid === 'TEXAS' && p.status === 'ACTIVE' && Date.parse(p.nextdate) < NOW)
    const r = await tools().call('pm_compliance', { siteid: 'TEXAS' })
    expect(r.active_pms_overdue).toBe(pms.length)
    expect(r.overdue[0].days_overdue).toBeGreaterThanOrEqual(0)
    const inv = DATA.mxapiinventory.filter((i: Row) => i.siteid === 'BEDFORD')
    const below = inv.filter((i: Row) => i.minlevel > 0 && i.curbaltotal <= i.minlevel)
    const s = await tools().call('inventory_status', { filters: { siteid: 'BEDFORD' }, below_reorder_only: true, limit: 5 })
    expect(s.items).toBe(inv.length); expect(s.at_or_below_reorder_point).toBe(below.length); expect(s.rows).toHaveLength(5)
  })
})

describe('site scoping', () => {
  it('a connection limited to sites adds them to every query and refuses others', async () => {
    const t = tools({ sites: ['BEDFORD'] })
    const r = await t.call('count_records', { object: 'workorders', group_by: 'siteid' })
    expect(r.where).toBe('siteid="BEDFORD"')
    expect(r.groups.map((g: Row) => g.group)).toEqual(['BEDFORD'])
    await expect(t.call('search_records', { object: 'assets', filters: { siteid: 'TEXAS' } })).rejects.toThrow(/outside this connection's sites/)
    const rel = await t.call('reliability_summary', { filters: { 'asset.assettype': 'PUMP' }, start: 'now-1y' })
    expect(rel.filters_used).toMatch(/siteid="BEDFORD"/)
  })
})

describe('Maximo failures are explained, never hidden', () => {
  it('rejected key, forbidden object, server error, login page, paging loop', async () => {
    await fault({ auth_fail: true })
    await expect(tools().call('search_records', { object: 'assets' })).rejects.toThrow(/HTTP 401 BMXAA7901E.*API key is wrong, revoked or expired/)
    await reset(); await fault({ forbid: ['mxapisr'] })
    const ov = await tools().call('maximo_overview', {})
    expect(ov.record_counts.srs).toMatch(/not readable: .*HTTP 403.*may not read/)
    expect(ov.record_counts.workorders).toBe(W.length)
    await reset(); await fault({ error_rate: 1 })
    await expect(tools().call('count_records', { object: 'pms' })).rejects.toThrow(/HTTP 500.*internal error/)
    await reset(); await fault({ html: true })
    await expect(tools().call('count_records', { object: 'pms' })).rejects.toThrow(/not JSON/)
    await reset(); await fault({ loop: true })
    const loop = await tools().call('count_records', { object: 'workorders', filters: { siteid: 'BEDFORD', worktype: 'EM' }, group_by: 'status' })
    expect(loop.complete).toBe(false)
    expect(loop.reason).toMatch(/repeated records while paging/)
    await reset()
    // Real MAS 9: an unknown attribute is an error (BMXAA8781E), never "0 records".
    await expect(tools().call('search_records', { object: 'workorders', filters: { nosuchfield: 'x' } })).rejects.toThrow(/BMXAA8781E[\s\S]*does not exist on this object structure/)
  })
  it('user who may count but not read (BMXAA0024E, seen on a real MAS 9 trial): breakdowns by counts, listing explained', async () => {
    await fault({ count_only: ['mxapisr'] })
    try {
      const S: Row[] = DATA.mxapisr
      const byStatus = await tools().call('count_records', { object: 'srs', group_by: 'status' })
      expect(byStatus.complete).toBe(true)
      expect(byStatus.method).toMatch(/count per value \(the user may count but not read/)
      const truth: Record<string, number> = {}; for (const r of S) truth[r.status] = (truth[r.status] || 0) + 1
      for (const g of byStatus.groups) expect(g.count).toBe(truth[g.group])
      await expect(tools().call('search_records', { object: 'srs' })).rejects.toThrow(/BMXAA0024E[\s\S]*may count these records but not read them/)
      const trend = await tools().call('count_records', { object: 'srs', time_bucket: 'year', time_field: 'reportdate' })
      expect(trend.complete).toBe(true)
      expect(trend.groups.reduce((n: number, g: Row) => n + g.count, 0)).toBe(S.length)
      const sum = await tools().call('count_records', { object: 'srs', group_by: 'status', sum_field: 'reportedpriority' })
      expect(sum.complete).toBe(false); expect(sum.reason).toMatch(/cannot be summed/)
    } finally { await reset() }
  })
  it('MAS user without site access (BMXAA9886E, seen on a real MAS 9 trial): explained, not reported as zero', async () => {
    await fault({ no_site: true })
    try {
      await expect(tools().call('count_records', { object: 'workorders' })).rejects.toThrow(/BMXAA9886E[\s\S]*no access to any site[\s\S]*authorise the user's group/)
      const ov = await tools().call('maximo_overview', {})
      expect(ov.record_counts.workorders).toMatch(/not readable: .*BMXAA9886E/)
      expect(typeof ov.record_counts.srs).toBe('number')
      expect(ov.user).toMatchObject({ userid: 'MOSAIC_RO', login: 'mosaic.ro@example.com', personid: 'MOSAIC_RO', default_org: 'EAGLENA' })
    } finally { await reset() }
  })
})

// ── The bridge process: MCP over HTTP, Maximo over pinned TLS ─────────────────────────────────────────────
describe('MCP bridge over TLS', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mxtls-'))
  const mk = (n: string) => { execSync(`openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=127.0.0.1" -addext "subjectAltName=IP:127.0.0.1" -keyout ${dir}/${n}.key -out ${dir}/${n}.pem 2>/dev/null`); return { cert: fs.readFileSync(`${dir}/${n}.pem`), key: fs.readFileSync(`${dir}/${n}.key`) } }
  const fpOf = (pemBuf: Buffer) => crypto.createHash('sha256').update(new crypto.X509Certificate(pemBuf).raw).digest('hex').toUpperCase()
  let tsim: any, A: any, B: any
  const procs: ChildProcess[] = []
  const TOKEN = 'bridge-token-0123456789abcdef'
  async function bridge(env: Record<string, string>, port: number): Promise<ChildProcess> {
    const p = spawn(process.execPath, [path.resolve('tools/maximo-connector/maximo-mcp.mjs')], { env: { PATH: process.env.PATH || '', PORT: String(port), MCP_TOKEN: TOKEN, ...env } as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] }) as ChildProcess
    procs.push(p)
    await new Promise<void>((res, rej) => { let out = ''; const t = setTimeout(() => rej(new Error(`bridge did not start: ${out}`)), 5000); p.stdout?.on('data', (d: Buffer) => { out += d; if (/MCP on/.test(out)) { clearTimeout(t); res() } }); p.stderr?.on('data', (d: Buffer) => { out += d }); p.on('exit', c => { clearTimeout(t); rej(new Error(`bridge exited ${c}: ${out}`)) }) })
    return p
  }
  const mcp = async (port: number, method: string, params: Row = {}, token = TOKEN) => {
    const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    return { status: r.status, body: r.status === 200 ? await r.json() : await r.text() }
  }
  const call = async (port: number, name: string, args: Row = {}) => { const { body } = await mcp(port, 'tools/call', { name, arguments: args }); return (body as Row).result }
  beforeAll(async () => { A = mk('a'); B = mk('b'); tsim = await startSim({ data: makeData({ wo: 30000 }), tls: A }) })
  afterAll(async () => { for (const p of procs) p.kill(); await tsim?.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const tfault = (f: Row) => fetch(`https://127.0.0.1:${tsim.port}/__sim`, { method: 'POST', body: JSON.stringify(f), dispatcher: undefined } as RequestInit).catch(() => null)
  const simCtl = (f: Row) => new Promise<void>((res) => { const https = require('node:https'); const req = https.request({ host: '127.0.0.1', port: tsim.port, path: '/__sim', method: 'POST', rejectUnauthorized: false }, (r: any) => { r.resume(); r.on('end', () => res()) }); req.end(JSON.stringify(f)) })
  void tfault

  it('lists read-only tools, needs the bearer token, and reads Maximo through a pinned certificate', async () => {
    const port = 19700 + Math.floor(Math.random() * 200)
    await bridge({ MAXIMO_URL: `https://127.0.0.1:${tsim.port}/maximo`, MAXIMO_APIKEY: tsim.key, MAXIMO_CERT_SHA256: fpOf(A.cert) }, port)
    expect((await mcp(port, 'tools/list', {}, 'wrong-token-xxxxxxxxxx')).status).toBe(401)
    const list = (await mcp(port, 'tools/list')).body as Row
    expect(list.result.tools).toHaveLength(18)
    for (const t of list.result.tools) expect(t.annotations.readOnlyHint).toBe(true)
    const r = await call(port, 'count_records', { object: 'workorders', group_by: 'siteid' })
    expect(r.isError).toBeUndefined()
    expect(r.structuredContent.total).toBe(30000)
  }, 30000)
  it('a changed certificate stops the bridge before the API key is sent', async () => {
    await simCtl({ reset: true })
    const port = 19900 + Math.floor(Math.random() * 90)
    await bridge({ MAXIMO_URL: `https://127.0.0.1:${tsim.port}/maximo`, MAXIMO_APIKEY: tsim.key, MAXIMO_CERT_SHA256: fpOf(B.cert) }, port)
    const r = await call(port, 'count_records', { object: 'workorders' })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toMatch(/certificate has CHANGED.*API key was not sent/)
    const st = await new Promise<Row>(res => { const https = require('node:https'); https.get({ host: '127.0.0.1', port: tsim.port, path: '/__sim', rejectUnauthorized: false }, (x: any) => { let b = ''; x.on('data', (c: any) => b += c); x.on('end', () => res(JSON.parse(b))) }) })
    expect(st.stats.requests).toBe(0)
  }, 30000)
  it('without a pin, an untrusted (self-signed) certificate is refused', async () => {
    const port = 20000 + Math.floor(Math.random() * 90)
    await bridge({ MAXIMO_URL: `https://127.0.0.1:${tsim.port}/maximo`, MAXIMO_APIKEY: tsim.key }, port)
    const r = await call(port, 'count_records', { object: 'workorders' })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toMatch(/self.signed|certificate/i)
  }, 30000)
  it('refuses plain http unless explicitly allowed, and refuses to start without a key', async () => {
    await expect(bridge({ MAXIMO_URL: 'http://127.0.0.1:1/maximo', MAXIMO_APIKEY: 'k' }, 20100)).rejects.toThrow(/MAXIMO_ALLOW_HTTP/)
    await expect(bridge({ MAXIMO_URL: 'https://127.0.0.1:1/maximo' }, 20101)).rejects.toThrow(/MAXIMO_APIKEY is required/)
  }, 15000)
  it('paces requests to Maximo and times out a silent server', async () => {
    await simCtl({ reset: true })
    const port = 20200 + Math.floor(Math.random() * 90)
    await bridge({ MAXIMO_URL: `https://127.0.0.1:${tsim.port}/maximo`, MAXIMO_APIKEY: tsim.key, MAXIMO_CERT_SHA256: fpOf(A.cert), MAXIMO_CONCURRENCY: '2', MAXIMO_TIMEOUT_MS: '1500' }, port)
    await simCtl({ fault: { delay_ms: 50 } })
    const r = await call(port, 'count_records', { object: 'workorders', filters: { reportdate: { gte: '2024-01-01' } }, time_bucket: 'month' })
    expect(r.structuredContent.complete).toBe(true)
    const st = await new Promise<Row>(res => { const https = require('node:https'); https.get({ host: '127.0.0.1', port: tsim.port, path: '/__sim', rejectUnauthorized: false }, (x: any) => { let b = ''; x.on('data', (c: any) => b += c); x.on('end', () => res(JSON.parse(b))) }) })
    expect(st.stats.max_concurrent).toBeLessThanOrEqual(2)
    await simCtl({ fault: { delay_ms: 4000 } })
    const t = await call(port, 'count_records', { object: 'pms' })
    if (!t.isError) throw new Error('expected a timeout, got ' + JSON.stringify(t).slice(0, 300))
    expect(t.isError).toBe(true)
    expect(t.content[0].text).toMatch(/no answer within 1.5s/)
    await simCtl({ reset: true })
  }, 60000)
})

// ── Setup checks (lib/maximo-check) against the simulator over TLS, with the real client ─────────────────
import { runMaximoChecks, maximoReportMarkdown, maximoTarget } from './maximo-check'
describe('Maximo setup checks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mxchk-'))
  execSync(`openssl req -x509 -newkey rsa:2048 -nodes -days 20 -subj "/CN=127.0.0.1" -addext "subjectAltName=IP:127.0.0.1" -keyout ${dir}/k.pem -out ${dir}/c.pem 2>/dev/null`)
  const cert = fs.readFileSync(`${dir}/c.pem`), key = fs.readFileSync(`${dir}/k.pem`)
  const fp = crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('hex').toUpperCase()
  let s: any
  const ctl = (f: Row) => new Promise<void>(res => { const https = require('node:https'); const r = https.request({ host: '127.0.0.1', port: s.port, path: '/__sim', method: 'POST', rejectUnauthorized: false }, (x: any) => { x.resume(); x.on('end', () => res()) }); r.end(JSON.stringify(f)) })
  beforeAll(async () => { s = await startSim({ data: makeData({ wo: 3000, assets: 500, locations: 50, pms: 50, srs: 50, items: 50 }), tls: { cert, key } }) })
  afterAll(async () => { await s?.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const vals = (extra: Record<string, string> = {}) => ({ MAXIMO_URL: `https://127.0.0.1:${s.port}/maximo`, MAXIMO_APIKEY: s.key, ...extra })

  it('an unpinned private certificate stops at the certificate step, showing the fingerprint to compare', async () => {
    const r = await runMaximoChecks(vals())
    expect(r.ok).toBe(false)
    const c = r.steps.find(x => x.id === 'certificate')!
    expect(c.status).toBe('fail'); expect(c.detail).toContain(fp.match(/../g)!.join(':'))
    expect(r.steps.find(x => x.id === 'api_key')).toBeUndefined()   // key never sent
    expect(r.cert?.trusted).toBe(false)
  })
  it('pinned: every step runs; counts, user, expiry warning, least-privilege warning', async () => {
    await ctl({ reset: true })
    const r = await runMaximoChecks(vals({ MAXIMO_CERT_SHA256: fp, MAXIMO_SITES: 'bedford' }))
    const st = Object.fromEntries(r.steps.map(x => [x.id, x.status]))
    expect(st).toMatchObject({ address: 'pass', certificate: 'pass', cert_expiry: 'warn', api_key: 'pass', object_access: 'pass', least_privilege: 'warn', sites: 'pass', response_time: 'pass' })
    expect(r.ok).toBe(true)
    expect(r.counts!.workorders).toBe(3000)
    expect(r.user).toMatchObject({ userid: 'MOSAIC_RO', default_site: 'BEDFORD', time_zone: 'America/New_York' })
    const md = maximoReportMarkdown(r, { site: 'Lab', url: 'x' })
    expect(md).toContain('| PASS | API key |'); expect(md).not.toContain(s.key)
  })
  it('user without site access: object_access says so and names the fix', async () => {
    await ctl({ fault: { no_site: true } })
    try {
      const r = await runMaximoChecks(vals({ MAXIMO_CERT_SHA256: fp }))
      const oa = r.steps.find(x => x.id === 'object_access')!
      expect(oa.detail).toMatch(/workorders no site access/)
      expect(oa.fix).toMatch(/no access to any site \(BMXAA9886E\)[\s\S]*Authorize Group for All Sites/)
    } finally { await ctl({ reset: true }) }
  })
  it('wrong key, forbidden objects, cannot-read-users, unknown site, changed pin', async () => {
    const bad = await runMaximoChecks(vals({ MAXIMO_CERT_SHA256: fp, MAXIMO_APIKEY: 'wrong' }))
    expect(bad.steps.find(x => x.id === 'api_key')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/Refused \(HTTP 401\)/) })
    await ctl({ fault: { forbid: ['mxapisr', 'mxapiuser', 'mxapiinventory', 'mxapiapikey'] } })
    const r = await runMaximoChecks(vals({ MAXIMO_CERT_SHA256: fp, MAXIMO_SITES: 'BEDFORD,NOWHERE' }))
    expect(r.steps.find(x => x.id === 'object_access')).toMatchObject({ status: 'warn', fix: expect.stringMatching(/Not readable: srs, inventory/) })
    expect(r.steps.find(x => x.id === 'least_privilege')?.status).toBe('pass')
    expect(r.steps.find(x => x.id === 'sites')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/NOWHERE/) })
    await ctl({ reset: true })
    const changed = await runMaximoChecks(vals({ MAXIMO_CERT_SHA256: 'AA'.repeat(32) }))
    expect(changed.steps.find(x => x.id === 'certificate')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/not the confirmed.*key was not sent/) })
  })
  it('address and plain-http rules', async () => {
    expect((await runMaximoChecks({ MAXIMO_URL: '' })).steps[0]).toMatchObject({ id: 'address', status: 'fail' })
    expect((await runMaximoChecks({ MAXIMO_URL: 'http://127.0.0.1:1/maximo', MAXIMO_APIKEY: 'k' })).steps[0]).toMatchObject({ status: 'fail', detail: expect.stringMatching(/unencrypted/) })
    expect(maximoTarget({ MAXIMO_URL: 'https://h.example.com/maximo/', MAXIMO_CERT_SHA256: 'ab:cd' })).toMatchObject({ apiPath: '/api', pin: 'ABCD' })
  })
})
