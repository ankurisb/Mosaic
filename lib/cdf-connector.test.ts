// Mosaic Cognite Data Fusion / Rockwell FactoryTalk DataMosaix connector: core logic against the CDF simulator (classic
// and Core Data Model projects, missing capabilities, rate limits, short tokens, TLS), the MCP bridge process (DataMosaix
// and Entra sign-in, pinning, proxy), the setup checks and the policy classification. Truths come from the simulator's
// model, independently of the connector. Every request the connector sends is checked against Cognite's spec.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, execSync, type ChildProcess } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
// @ts-ignore plain ESM module
import * as M from '../tools/cdf-connector/sim/cdf-model.mjs'
// @ts-ignore plain ESM module
import { makeTools, TOOLS, WRITE_TOOLS, toMs, granularity, statusClass, cdfError, checkRequest, findOp, configFrom, localDayMs, OP_COUNT } from '../tools/cdf-connector/cdf-core.mjs'
import { runCdfChecks, cdfReportMarkdown, cdfTarget } from './cdf-check'
import { classifyTool } from './mcp-policy'

type Any = Record<string, any>
const DIR = path.resolve('tools/cdf-connector')
const CID = 'mosaic-reader', CSEC = 'Sim-Secret-' + 'y'.repeat(16)
const procs: ChildProcess[] = []
const freePort = () => new Promise<number>(r => { const s = net.createServer(); s.listen(0, () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)) }) })
async function waitUp(url: string, ms = 15000) { const t0 = Date.now(); for (;;) { try { const r = await fetch(url); if (r.ok) return } catch { /* */ } if (Date.now() - t0 > ms) throw new Error(`not up: ${url}`); await new Promise(r => setTimeout(r, 100)) } }
async function startSim(env: Record<string, string> = {}) {
  const port = await freePort()
  const p = spawn(process.execPath, [path.join(DIR, 'sim/cdf-sim.mjs')], { env: { ...process.env, PORT: String(port), SIM_CLIENT_ID: CID, SIM_CLIENT_SECRET: CSEC, SIM_RATE: '1000', ...env }, stdio: ['ignore', 'ignore', 'inherit'] })
  procs.push(p)
  if (env.SIM_TLS_CERT) await new Promise(r => setTimeout(r, 1200)); else await waitUp(`http://127.0.0.1:${port}/healthz`)
  return { port, base: `${env.SIM_TLS_CERT ? 'https' : 'http'}://127.0.0.1:${port}` }
}
const sent: Array<{ method: string; path: string; query: Any; body: Any }> = []
function transport(base: string) {
  let tok = ''
  const token = async () => { if (tok) return tok; const r = await fetch(`${base}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', client_id: CID, client_secret: CSEC, audience: 'https://cognitedata.com' }) }); tok = (await r.json()).access_token; return tok }
  return async (method: string, p: string, o: Any = {}) => {
    sent.push({ method, path: p, query: o.query || {}, body: o.body })
    const op = findOp(method, p)
    const u = new URL(`${base}${op?.at === 'cluster' ? '/api/v1' : '/api/v1/projects/riverside'}/${String(p).replace(/^\/+/, '')}`)
    for (const [k, v] of Object.entries(o.query || {})) if (v != null && v !== '') u.searchParams.set(k, String(v))
    const r = await fetch(u, { method, headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(o.body || {}) })
    const text = await r.text()
    if (!r.ok) throw Object.assign(new Error(cdfError(r.status, text, `${method} ${p}`)), { status: r.status })
    return { data: text ? JSON.parse(text) : null, status: r.status, headers: {} }
  }
}
const mk = (base: string, env: Record<string, string> = {}) => { const t = makeTools({ call: transport(base), cfg: configFrom(env), info: async () => ({ cluster: base, project: 'riverside' }) }); return (n: string, a: Any = {}) => t.call(n, a) as Promise<Any> }
let S: { base: string }, call: ReturnType<typeof mk>
beforeAll(async () => { S = await startSim(); call = mk(S.base) }, 30000)
afterAll(() => { for (const p of procs) p.kill() })

const T = (name: string) => M.tsFind(name)
function truth(t: Any, from: number, to: number) {   // points in [from, to), status Bad excluded
  let n = 0, bad = 0, sum = 0, max = -Infinity, maxT = 0
  for (let at = Math.ceil(from / 60000) * 60000; at < to; at += 60000) { if (!M.hasData(t, at)) continue; if (M.status(t, at)) { bad++; continue } const v = M.value(t, at); n++; sum += v; if (v > max) { max = v; maxT = at } }
  return { n, bad, mean: sum / n, max, maxT }
}

describe('validation and spec', () => {
  it('times, granularities, status codes, local days', () => {
    const now = Date.parse('2027-01-02T10:30:00Z')
    expect(toMs('-7d', 'f', now)).toBe(now - 7 * 864e5)
    expect(toMs('2d-ago', 'f', now)).toBe(now - 2 * 864e5)
    expect(toMs('today', 'f', now)).toBe(Date.parse('2027-01-02T00:00:00Z'))
    expect(toMs('2026-12-01', 'f', now)).toBe(Date.parse('2026-12-01T00:00:00Z'))
    expect(() => toMs('soonish', 'from', now)).toThrow(/not a time/)
    expect(granularity('day')).toMatchObject({ g: '1d' }); expect(granularity('2 hours')).toMatchObject({ g: '2h' }); expect(granularity('1mo')).toMatchObject({ g: '1mo' })
    expect(() => granularity('fortnightly')).toThrow(/not understood/)
    expect([statusClass(undefined), statusClass({ code: 0, symbol: 'Good' }), statusClass({ code: 2147483648, symbol: 'Bad' }), statusClass({ code: 1073741824 }), statusClass({ symbol: 'UncertainLastUsableValue' })]).toEqual(['good', 'good', 'bad', 'uncertain', 'uncertain'])
    expect(localDayMs('2026-12-01', 'America/Chicago')).toBe(Date.parse('2026-12-01T06:00:00Z'))
    expect(localDayMs('2026-07-01', 'America/Chicago')).toBe(Date.parse('2026-07-01T05:00:00Z'))   // daylight saving
    expect(localDayMs('2026-12-01', 'Asia/Kolkata')).toBe(Date.parse('2026-11-30T18:30:00Z'))
    expect(localDayMs('2026-12-01T00:00:00Z', 'Asia/Kolkata')).toBe(null)
  })
  it('explains Cognite errors', () => {
    expect(cdfError(403, '{"error":{"code":403,"message":"Resource not found.","missing":[{"timeSeriesAcl":{"actions":["READ"]}}]}}')).toMatch(/capability.*Management Console/)
    expect(cdfError(400, '{"error":{"code":400,"message":"bad","missing":[{"id":1}]}}')).toMatch(/Missing: \[\{"id":1\}\]/)
    expect(cdfError(429, '')).toMatch(/rate limit/)
  })
  it('read/write classification comes from the permission Cognite documents for each operation', () => {
    expect(OP_COUNT).toBe(480)
    expect(findOp('POST', '/timeseries/data/list')).toMatchObject({ read: true })
    expect(findOp('POST', '/timeseries/data')).toMatchObject({ read: false })
    expect(findOp('POST', '/timeseries/data/delete')).toMatchObject({ read: false })
    expect(findOp('POST', '/assets')).toMatchObject({ read: false })
    expect(findOp('POST', '/assets/list')).toMatchObject({ read: true })
    expect(findOp('POST', '/models/instances')).toMatchObject({ read: false })
    expect(findOp('POST', '/models/instances/query')).toMatchObject({ read: true })
    expect(findOp('GET', '/token/inspect')).toMatchObject({ read: true, at: 'cluster' })
    expect(findOp('POST', '/simulators/run')).toMatchObject({ read: false })
    expect(findOp('GET', '/assets/123')).toMatchObject({ p: '/assets/{id}' })
  })
  it('requests are checked: documented path, query parameters, body fields; organisation administration refused', () => {
    expect(() => checkRequest('POST', '/nothing/here', {}, {})).toThrow(/not a documented/)
    expect(() => checkRequest('POST', '/files/search', {}, { search: {}, limit: 5 })).toThrow(/limit is not a field.*Fields: filter, search/)
    expect(() => checkRequest('GET', '/assets', { evil: 1 })).toThrow(/not a query parameter/)
    expect(() => checkRequest('GET', '/principals/me', {})).toThrow(/organisation administration/)
  })
  it('tools: all read-only except call_api_write (policy agrees)', () => {
    expect(TOOLS.length).toBe(18)
    for (const t of TOOLS) {
      const c = classifyTool({ name: t.name, description: t.description, input_schema: t.inputSchema, annotations: WRITE_TOOLS.has(t.name) ? { readOnlyHint: false, destructiveHint: true } : { readOnlyHint: true } } as never)
      expect([t.name, c.cls]).toEqual([t.name, WRITE_TOOLS.has(t.name) ? 'write' : 'read'])
    }
  })
  it('configuration is read from CDF_* and clamped to Cognite\'s limits', () => {
    expect(configFrom({ CDF_DP_PAGE: '500000', CDF_AGG_PAGE: '50000', CDF_PAGE_SIZE: '5000', CDF_MODE: 'weird', CDF_TIME_ZONE: 'Bad/Zone/x/y' })).toMatchObject({ dp_page: 100000, agg_page: 10000, page_size: 1000, mode: 'auto', time_zone: '' })
  })
})

describe('classic project (DataMosaix-style)', () => {
  it('connection info: organisation, capabilities, counts', async () => {
    const r = await call('connection_info')
    expect(r.organisation).toMatch(/classic/)
    expect(r.counts).toMatchObject({ assets: M.ASSETS.length, timeseries: M.TS.length, files: 3 })
    expect(r.capabilities).toContain('timeSeriesAcl:READ')
  })
  it('assets: tree, search under a parent, details with linked time series; ambiguity reported', async () => {
    const b = await call('browse_assets', { depth: 2 })
    expect(b.items[0].items.map((x: Any) => `${x.name}:${x.children}`)).toEqual(['Line 1:5', 'Line 2:5', 'Utilities:4'])
    expect((await call('search_assets', { query: 'compressor' })).assets.map((a: Any) => a.path)).toEqual(['Riverside Plant/Utilities/Compressor 1', 'Riverside Plant/Utilities/Compressor 2'])
    expect((await call('search_assets', { query: 'filler', under: 'Riverside Plant/Line 2' })).assets.map((a: Any) => a.path)).toEqual(['Riverside Plant/Line 2/Filler'])
    const g = await call('get_asset', { asset: 'Riverside Plant/Line 1/Filler' })
    expect(g.timeseries.map((t: Any) => t.name)).toEqual(['Line 1 Filler speed', 'Line 1 Filler bottle count', 'Line 1 Filler state'])
    expect(g.linked).toMatchObject({ timeseries: 3, files_under: 2 })
    await expect(call('get_asset', { asset: 'Conveyor 1' })).rejects.toThrow(/matches 2 assets: Riverside Plant\/Line 1\/Conveyor 1; Riverside Plant\/Line 2\/Conveyor 1/)
    expect((await call('get_asset', { asset: 'riverside:riverside-plant/line-2/conveyor-1' })).path).toBe('Riverside Plant/Line 2/Conveyor 1')
    await expect(call('get_asset', { asset: 'Compresor 9' })).rejects.toThrow(/no asset named/)
  })
  it('time series under an asset; list_assets for the asset map', async () => {
    expect((await call('search_timeseries', { asset: 'Riverside Plant/Utilities', query: 'pressure' })).timeseries.map((t: Any) => t.name)).toEqual(['Compressor 1 discharge pressure', 'Compressor 2 discharge pressure'])
    const la = await call('list_assets', { page: 1, limit: 1000 })
    expect(la.assets.length).toBe(M.ASSETS.length)
    expect(la.assets.find((a: Any) => a.label === 'Palletizer')).toMatchObject({ key: 'Riverside Plant/Line 1/Palletizer', location: 'Riverside Plant / Line 1' })
  })
  it('raw points: Bad status counted, never averaged; stats equal the model', async () => {
    const from = Date.parse('2026-12-18T08:00:00Z'), to = Date.parse('2026-12-18T12:00:00Z')
    const r = await call('get_datapoints', { timeseries: 'Line 1 Labeler glue temperature', from: new Date(from).toISOString(), to: new Date(to).toISOString() })
    const tr = truth(T('Line 1 Labeler glue temperature'), from, to)
    expect(r.stats).toMatchObject({ points: 240, bad: 120, good_or_uncertain: tr.n })
    expect(r.stats.mean).toBeCloseTo(tr.mean, 4)
    expect(r.points.filter((p: Any) => p.status === 'bad').length).toBe(120)
  })
  it('raw points page past the per-request limit, each point once; a partial read says so', async () => {
    const small = mk(S.base, { CDF_DP_PAGE: '1000' })
    const n0 = sent.length
    const r = await small('get_datapoints', { timeseries: 'Compressor 2 power', from: '2026-11-01', to: '2026-11-08', max_points: 50000 })
    expect(r).toMatchObject({ points_read: 7 * 1440, complete: true })
    expect(sent.slice(n0).filter(x => x.path === '/timeseries/data/list').length).toBe(Math.ceil(7 * 1440 / 1000))   // no wasted request after the last page
    const p = await small('get_datapoints', { timeseries: 'Compressor 2 power', from: '2026-11-01', to: '2026-12-01', max_points: 2500 })
    expect(p).toMatchObject({ points_read: 2500, complete: false }); expect(p.reason).toMatch(/max_points.*get_aggregates/)
  })
  it('daily aggregates in the plant\'s time zone: 31 local days, the spike in its day, the month average equals the model', async () => {
    const r = await call('get_aggregates', { timeseries: ['Main incomer real power'], from: '2026-12-01', to: '2027-01-01', granularity: 'day', time_zone: 'America/Chicago', aggregates: ['average', 'max', 'count'] })
    const x = r.results[0]
    expect(x.intervals).toBe(31)
    expect(x.rows[0].start).toBe('2026-12-01T06:00:00.000Z')
    expect(x.rows.find((row: Any) => row.start === '2026-12-09T06:00:00.000Z').max).toBe(1250)
    const tr = truth(T('Main incomer real power'), Date.parse('2026-12-01T06:00:00Z'), Date.parse('2027-01-01T06:00:00Z'))
    expect(x.total.average).toBeCloseTo(tr.mean, 2)
    expect(x.total.count).toBe(31 * 1440)
  })
  it('a stopped filler: speed zero for exactly the 8 downtime hours; two lines compared in one call', async () => {
    const r = await call('get_aggregates', { timeseries: ['Line 1 Filler speed', 'Line 2 Filler speed'], from: '2026-12-12T00:00:00Z', to: '2026-12-13T00:00:00Z', granularity: '1h', aggregates: ['max'] })
    expect(r.results[0].rows.filter((row: Any) => row.max === 0).map((row: Any) => row.start.slice(11, 13))).toEqual(['08', '09', '10', '11', '12', '13', '14', '15'])
    expect(r.results[1].rows.filter((row: Any) => row.max === 0).length).toBe(0)
  })
  it('downtime events: counts by subtype and total hours equal the model; text search; asset paths', async () => {
    const r = await call('search_events', { asset: 'Riverside Plant/Line 1/Filler', from: '2026-12-01', to: '2027-01-01', limit: 3 })
    expect(r.by_subtype).toEqual({ Changeover: 31, Jam: 5, 'Mechanical failure': 1 })
    expect(r.total_duration_hours).toBeCloseTo(31 * 0.5 + 5 * (20 / 60) + 8, 4)
    expect(Object.keys(r.by_asset)).toEqual(['Riverside Plant/Line 1/Filler'])
    const t = await call('search_events', { text: 'bearing', from: '2026-12-01', to: '2027-01-01' })
    expect(t.events[0]).toMatchObject({ subtype: 'Mechanical failure', hours: 8 })
    expect(t.events[0].metadata.workOrder).toBe('WO-48213')
  })
  it('current values: the compressor that stopped reporting shows its last point; files; relationships', async () => {
    const r = await call('get_current_values', { asset: 'Riverside Plant/Utilities/Compressor 1' })
    expect(r.results[0].time).toBe(new Date(M.F.comp1_off - 60000).toISOString())
    const u = await call('get_current_values', { asset: 'Riverside Plant/Utilities' })   // a parent: its whole subtree in one call
    expect(u).toMatchObject({ under: 'Riverside Plant/Utilities', from_subtree: true }); expect(u.results.length).toBe(7)
    expect(u.results.filter((x: Any) => x.age_seconds > 3600).map((x: Any) => x.timeseries)).toEqual(['Compressor 1 discharge pressure', 'Compressor 1 power'])
    const f = await call('list_files', { asset: 'Riverside Plant/Line 1/Filler' })
    expect(f.files.map((x: Any) => x.name)).toEqual(['Krones Modulfill operating manual.pdf', 'WO-48213 star-wheel bearing.docx'])
    const rel = await call('get_relationships', { external_id: 'riverside:riverside-plant/line-1' })
    expect(rel.relationships[0]).toMatchObject({ direction: 'to this', from: 'riverside:riverside-plant/utilities/compressor-1', type: 'supplies-air' })
  })
  it('every documented read endpoint through call_api; writes refused unless listed', async () => {
    const e = await call('list_endpoints', { area: 'Sequences' })
    expect(e.endpoints.some((x: Any) => x.path === '/sequences/list' && x.kind === 'read')).toBe(true)
    expect((await call('call_api', { method: 'POST', path: '/assets/list', body: { limit: 2 } })).data.items.length).toBe(2)
    await expect(call('call_api', { method: 'POST', path: '/assets', body: { items: [] } })).rejects.toThrow(/changes data.*assetsAcl:WRITE/)
    await expect(call('call_api', { method: 'POST', path: '/groups/list', body: {} })).rejects.toThrow(/not reachable|not a documented/)
    await expect(call('call_api', { method: 'GET', path: '/assets/{id}' })).rejects.toThrow(/placeholders/)
    await expect(call('call_api_write', { method: 'POST', path: '/events', body: { items: [] } })).rejects.toThrow(/allows no changes/)
    const w = mk(S.base, { CDF_WRITE_OPS: 'createEvents' })
    await expect(w('call_api_write', { method: 'POST', path: '/assets/delete', body: { items: [] } })).rejects.toThrow(/not allowed for this connection\. Allowed: createEvents/)
  })
  it('a missing capability is explained; the rest keeps working', async () => {
    const R = await startSim({ SIM_CAPS: 'assetsAcl,projectsAcl,groupsAcl' })
    const c = mk(R.base)
    const g = await c('get_asset', { asset: 'Riverside Plant/Line 1/Capper' })
    expect(g.name).toBe('Capper'); expect(g.not_readable).toMatch(/time series.*capability/)
    await expect(c('get_datapoints', { timeseries: 'Line 1 Capper torque', from: '-1h' })).rejects.toThrow(/may not read that.*capability/)
  }, 30000)
})

describe('Core Data Model project', () => {
  let D: ReturnType<typeof mk>
  beforeAll(async () => { const s = await startSim({ SIM_MODE: 'datamodel' }); D = mk(s.base) }, 30000)
  it('detects the organisation; assets, paths and time series come from data-model nodes', async () => {
    expect((await D('connection_info')).organisation).toMatch(/data model/)
    const g = await D('get_asset', { asset: 'Riverside Plant/Line 2/Filler' })
    expect(g).toMatchObject({ path: 'Riverside Plant/Line 2/Filler', instance: 'riverside_assets:riverside:riverside-plant/line-2/filler' })
    expect(g.timeseries.map((t: Any) => t.name)).toEqual(['Line 2 Filler speed', 'Line 2 Filler bottle count', 'Line 2 Filler state'])
    await expect(D('get_asset', { asset: 'Conveyor 1' })).rejects.toThrow(/matches 2 assets/)
    expect((await D('search_timeseries', { asset: 'Riverside Plant/Utilities', query: 'power' })).timeseries.map((t: Any) => t.name)).toEqual(['Compressor 1 power', 'Compressor 2 power', 'Main incomer real power'])
    expect((await D('browse_assets', { depth: 2 })).items[0].items.map((x: Any) => x.name)).toEqual(['Line 1', 'Line 2', 'Utilities'])
  })
  it('data points by instance id; views queried with filters; classic-only tools say what to use instead', async () => {
    expect((await D('get_current_values', { asset: 'Riverside Plant/Utilities' })).results.length).toBe(7)
    const r = await D('get_current_values', { timeseries: ['riverside_ts:riverside-plant.line-2.filler.Speed'] })
    expect(r.results[0].age_seconds).toBeLessThan(180)
    const q = await D('query_instances', { view: 'cdf_cdm:CogniteAsset/v1', where: { type: 'Compressor' }, properties: ['name'] })
    expect(q.instances.map((i: Any) => i.name)).toEqual(['Compressor 1', 'Compressor 2'])
    const a = await D('get_aggregates', { timeseries: ['riverside_ts:riverside-plant.line-1.labeler.GlueTemp'], from: '2026-12-18T00:00:00Z', to: '2026-12-19T00:00:00Z', granularity: '1h', aggregates: ['countBad'] })
    expect(a.results[0].rows.filter((row: Any) => row.countBad === 60).map((row: Any) => row.start.slice(11, 13))).toEqual(['09', '10'])
    await expect(D('search_events', { asset: 'Riverside Plant/Line 1/Filler' })).rejects.toThrow(/CogniteActivity/)
    await expect(D('query_instances', { view: 'not a view' })).rejects.toThrow(/space:externalId\/version/)
  })
})

it('every request the connector sent was documented and, unless listed, a read', () => {
  expect(sent.length).toBeGreaterThan(80)
  for (const r of sent) { const o = checkRequest(r.method, r.path, r.query, r.method === 'GET' ? undefined : r.body); expect([r.method, o.p, o.read]).toEqual([r.method, o.p, true]) }
})

// ---- MCP bridge process -----------------------------------------------------------------------------------------------
async function startBridge(env: Record<string, string>) {
  const port = await freePort()
  const p = spawn(process.execPath, [path.join(DIR, 'cdf-mcp.mjs')], { env: { PATH: process.env.PATH || '', PORT: String(port), MCP_TOKEN: 'mcp-token-0123456789abcdef', CDF_PROJECT: 'riverside', CDF_CLIENT_ID: CID, CDF_CLIENT_SECRET: CSEC, ...env } as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] }) as ChildProcess
  procs.push(p)
  let out = ''; p.stdout?.on('data', (d: Buffer) => { out += d }); p.stderr?.on('data', (d: Buffer) => { out += d })
  const exited = new Promise<number>(r => p.on('exit', c => r(c ?? 0)))
  const t0 = Date.now()
  while (!/MCP on/.test(out)) { if (p.exitCode != null || Date.now() - t0 > 10000) return { out: () => out, exited, rpc: null as never, tool: null as never }; await new Promise(r => setTimeout(r, 50)) }
  const rpc = async (method: string, params: Any = {}, token = 'mcp-token-0123456789abcdef') => { const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }); return { status: r.status, body: r.status === 200 ? await r.json() : await r.text() } }
  const tool = async (name: string, args: Any = {}) => { const r = await rpc('tools/call', { name, arguments: args }); const res = r.body.result; if (res.isError) throw new Error(res.content[0].text); return res.structuredContent }
  return { out: () => out, exited, rpc, tool }
}
describe('MCP bridge process', () => {
  let dir = '', fp = '', TLS: { base: string; port: number }
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdfsim-'))
    execSync(`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${dir}/k.pem -out ${dir}/c.pem -days 30 -subj "/CN=cdf-sim" -addext "subjectAltName=IP:127.0.0.1" 2>/dev/null`)
    fp = execSync(`openssl x509 -in ${dir}/c.pem -noout -fingerprint -sha256`).toString().split('=')[1].replace(/[^0-9A-F]/gi, '')
    TLS = await startSim({ SIM_TLS_CERT: `${dir}/c.pem`, SIM_TLS_KEY: `${dir}/k.pem` })
  }, 30000)
  it('DataMosaix sign-in: refuses callers without Mosaic\'s token, annotates tools, answers; the secret never logged', async () => {
    const b = await startBridge({ CDF_BASE_URL: S.base, CDF_ALLOW_HTTP: '1', CDF_AUTH: 'datamosaix', CDF_TOKEN_URL: `${S.base}/oauth/token` })
    expect((await b.rpc('tools/list', {}, 'wrong-token-0123456789')).status).toBe(401)
    const list = (await b.rpc('tools/list')).body.result.tools
    expect(list.find((t: Any) => t.name === 'call_api_write').annotations).toMatchObject({ destructiveHint: true })
    expect((await b.tool('connection_info')).sign_in).toBe('datamosaix')
    expect((await b.tool('get_aggregates', { timeseries: ['Chiller supply temperature'], from: '-1d', granularity: 'hour' })).results[0].intervals).toBeGreaterThan(20)
    expect(b.out()).not.toContain(CSEC)
  }, 20000)
  it('Entra sign-in and a Core Data Model project work the same', async () => {
    const s = await startSim({ SIM_MODE: 'datamodel' })
    const b = await startBridge({ CDF_BASE_URL: s.base, CDF_ALLOW_HTTP: '1', CDF_AUTH: 'entra', CDF_TOKEN_URL: `${s.base}/tenant-x/oauth2/v2.0/token`, CDF_SCOPES: 'https://x.cognitedata.com/.default' })
    expect((await b.tool('get_asset', { asset: 'Riverside Plant/Utilities/Chiller' })).instance).toMatch(/^riverside_assets:/)
  }, 20000)
  it('renews an expired token and retries through rate limits', async () => {
    const R = await startSim({ SIM_TOKEN_TTL: '2', SIM_RATE: '4' })
    const b = await startBridge({ CDF_BASE_URL: R.base, CDF_ALLOW_HTTP: '1', CDF_AUTH: 'datamosaix', CDF_TOKEN_URL: `${R.base}/oauth/token`, CDF_RETRIES: '6' })
    expect((await b.tool('browse_assets', { depth: 3 })).items.length).toBe(1)
    await new Promise(r => setTimeout(r, 2500))
    expect((await b.tool('get_asset', { asset: 'Riverside Plant/Utilities/Chiller' })).name).toBe('Chiller')
    expect(b.out()).toMatch(/"status":429/)
  }, 60000)
  it('pinned TLS works; a wrong pin or an untrusted certificate is refused before anything is sent; proxy tunnel works', async () => {
    const ca = fs.readFileSync(`${dir}/c.pem`, 'utf8')
    const ok = await startBridge({ CDF_BASE_URL: TLS.base, CDF_AUTH: 'datamosaix', CDF_TOKEN_URL: `${TLS.base}/oauth/token`, CDF_CERT_SHA256: fp, CDF_CA_PEM: ca })
    expect((await ok.tool('get_asset', { asset: 'Riverside Plant/Utilities/Chiller' })).name).toBe('Chiller')
    const bad = await startBridge({ CDF_BASE_URL: TLS.base, CDF_AUTH: 'datamosaix', CDF_TOKEN_URL: `${TLS.base}/oauth/token`, CDF_CERT_SHA256: 'AB'.repeat(32), CDF_CA_PEM: ca })
    await expect(bad.tool('connection_info')).resolves.toBeTruthy()   // info tolerates a failed sign-in …
    await expect(bad.tool('get_asset', { asset: 'Chiller' })).rejects.toThrow(/CHANGED|certificate/)   // … but nothing reaches the API
    let tunnels = 0
    const proxy = http.createServer().on('connect', (req, sock, head) => { tunnels++; const [h, p] = String(req.url).split(':'); const up = net.connect(Number(p), h, () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.write(head); up.pipe(sock); sock.pipe(up) }); up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy()) })
    const pport = await new Promise<number>(r => proxy.listen(0, () => r((proxy.address() as net.AddressInfo).port)))
    try {
      const b = await startBridge({ CDF_BASE_URL: TLS.base, CDF_AUTH: 'datamosaix', CDF_TOKEN_URL: `${TLS.base}/oauth/token`, CDF_CA_PEM: ca, CDF_HTTPS_PROXY: `http://127.0.0.1:${pport}` })
      expect((await b.tool('get_asset', { asset: 'Riverside Plant/Utilities/Chiller' })).name).toBe('Chiller')
      expect(tunnels).toBeGreaterThan(0)
    } finally { proxy.close() }
  }, 30000)
  it('refuses to start without what it needs', async () => {
    for (const env of [{ CDF_BASE_URL: S.base, CDF_ALLOW_HTTP: '1', CDF_PROJECT: '' }, { CDF_CLUSTER: 'westeurope-1', CDF_CLIENT_SECRET: '' }, { CDF_CLUSTER: 'westeurope-1', CDF_AUTH: 'entra' }, { CDF_BASE_URL: S.base }]) {
      const b = await startBridge(env as Record<string, string>); expect(await b.exited).not.toBe(0)
    }
  }, 30000)
})

describe('setup checks', () => {
  const base = () => ({ CDF_BASE_URL: S.base, CDF_ALLOW_HTTP: '1', CDF_PROJECT: 'riverside', CDF_AUTH: 'datamosaix', CDF_TOKEN_URL: `${S.base}/oauth/token`, CDF_CLIENT_ID: CID, CDF_CLIENT_SECRET: CSEC })
  it('pass on a correct connection; no secret in the record', async () => {
    const r = await runCdfChecks(base())
    expect(r.steps.map(s => `${s.id}:${s.status}`)).toEqual(['address:pass', 'sign_in:pass', 'project:pass', 'organisation:pass', 'capabilities:pass', 'data:pass', 'least_privilege:pass', 'response_time:pass'])
    expect(cdfReportMarkdown(r, { product: 'Rockwell FactoryTalk DataMosaix' })).not.toContain(CSEC)
  }, 30000)
  it('wrong secret, project and audience are each named with the fix', async () => {
    expect((await runCdfChecks({ ...base(), CDF_CLIENT_SECRET: 'x' })).steps.at(-1)!.fix).toMatch(/Management Console/)
    expect((await runCdfChecks({ ...base(), CDF_PROJECT: 'other-plant' })).steps.at(-1)!.detail).toMatch(/no access to project "other-plant".*riverside/)
    expect((await runCdfChecks({ ...base(), CDF_AUDIENCE: 'https://wrong' })).steps.at(-1)!.fix).toMatch(/audience.*https:\/\/cognitedata\.com/)
  }, 30000)
  it('Entra errors are explained', async () => {
    const r = await runCdfChecks({ ...base(), CDF_AUTH: 'entra', CDF_TOKEN_URL: `${S.base}/tenant-x/oauth2/v2.0/token`, CDF_CLIENT_SECRET: 'x', CDF_SCOPES: 'https://x.cognitedata.com/.default' })
    expect(r.steps.at(-1)!.fix).toMatch(/client secret is wrong.*AADSTS7000215/)
    const T2 = await startSim({ SIM_TENANT: 'riverside-tenant' })
    const w = await runCdfChecks({ ...base(), CDF_BASE_URL: T2.base, CDF_AUTH: 'entra', CDF_TOKEN_URL: `${T2.base}/nobody/oauth2/v2.0/token`, CDF_SCOPES: 'https://x.cognitedata.com/.default' })
    expect(w.steps.at(-1)!.fix).toMatch(/tenant ID is wrong.*AADSTS90002/)
  }, 30000)
  it('missing capabilities: required fail, optional warn with the capability named', async () => {
    const R1 = await startSim({ SIM_CAPS: 'assetsAcl,timeSeriesAcl,projectsAcl,groupsAcl' })
    const r1 = await runCdfChecks({ ...base(), CDF_BASE_URL: R1.base, CDF_TOKEN_URL: `${R1.base}/oauth/token` })
    expect(r1.ok).toBe(true)
    expect(r1.steps.find(s => s.id === 'capabilities')!.fix).toMatch(/eventsAcl, filesAcl, relationshipsAcl, datasetsAcl/)
    const R2 = await startSim({ SIM_CAPS: 'assetsAcl,projectsAcl,groupsAcl' })
    const r2 = await runCdfChecks({ ...base(), CDF_BASE_URL: R2.base, CDF_TOKEN_URL: `${R2.base}/oauth/token` })
    expect(r2.ok).toBe(false); expect(r2.steps.at(-1)).toMatchObject({ id: 'capabilities', status: 'fail' })
  }, 30000)
  it('a Core Data Model project is recognised and checked for data-model capabilities', async () => {
    const s = await startSim({ SIM_MODE: 'datamodel' })
    const r = await runCdfChecks({ ...base(), CDF_BASE_URL: s.base, CDF_TOKEN_URL: `${s.base}/oauth/token` })
    expect(r.ok).toBe(true)
    expect(r.steps.find(s2 => s2.id === 'organisation')!.detail).toMatch(/Data model/)
  }, 30000)
  it('addresses: cluster → URL; bad cluster or project names refused', () => {
    expect(cdfTarget({ CDF_CLUSTER: 'az-pnq-gp-001', CDF_PROJECT: 'acme' }).base.origin).toBe('https://az-pnq-gp-001.cognitedata.com')
    expect(cdfTarget({ CDF_CLUSTER: 'westeurope-1', CDF_PROJECT: 'acme' })).toMatchObject({ tokenUrl: 'https://datamosaix-prod.us.auth0.com/oauth/token', audience: 'https://cognitedata.com' })
    expect(cdfTarget({ CDF_CLUSTER: 'westeurope-1', CDF_PROJECT: 'acme', CDF_AUTH: 'entra', CDF_TENANT_ID: 't1' })).toMatchObject({ tokenUrl: 'https://login.microsoftonline.com/t1/oauth2/v2.0/token', scopes: 'https://westeurope-1.cognitedata.com/.default' })
    expect(() => cdfTarget({ CDF_CLUSTER: 'west europe', CDF_PROJECT: 'acme' })).toThrow(/cluster/)
    expect(() => cdfTarget({ CDF_CLUSTER: 'westeurope-1', CDF_PROJECT: 'a b' })).toThrow(/project/)
  })
})
