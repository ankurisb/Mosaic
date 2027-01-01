// Mosaic AVEVA PI connector: core logic against the PI Web API simulator, and the MCP bridge process (HTTP and
// pinned TLS). Truths are computed from the simulator's generator independently of the connector's code path.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, execSync, type ChildProcess } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
// @ts-ignore plain ESM module, no types
import { createSim, events, valueAt, downtimes, DS, AFS, DB } from '../tools/pi-connector/sim/pi-sim.mjs'
// @ts-ignore plain ESM module, no types
import { makeTools, piTime, piInterval, piRef, normValue, eventStats, piError, TOOLS } from '../tools/pi-connector/pi-core.mjs'

type Any = Record<string, any>
const NOW = Date.parse('2026-12-30T12:00:00Z')   // a Wednesday; the last Monday 10:00–12:00 is 28 Dec
const sim = createSim({ SIM_EXTRA_POINTS: '3000', now: () => NOW })
const AUTH = { authorization: 'Basic ' + Buffer.from('piuser:pipass').toString('base64') }
let calls = 0
const get = async (rel: string, params: Record<string, unknown> = {}) => {
  const u = new URL('/piwebapi/' + rel, 'http://sim')
  for (const [k, v] of Object.entries(params)) { if (v == null || v === '') continue; for (const x of Array.isArray(v) ? v : [v]) u.searchParams.append(k, String(x)) }
  calls++
  const [code, body] = sim.route('GET', u.pathname + u.search, AUTH)
  if (code !== 200) throw Object.assign(new Error(piError(code, JSON.stringify(body), rel)), { status: code })
  return body
}
const tools = makeTools({ get, dataServer: DS, afDatabase: `\\\\${AFS}\\${DB}`, now: () => NOW })
const call = (n: string, a: Any = {}) => tools.call(n, a) as Promise<Any>
const point = (name: string) => sim.model.points.get(name)

describe('validation', () => {
  it('accepts PI times and intervals, refuses junk', () => {
    expect(piTime('*-7d', 'start')).toBe('*-7d')
    expect(piTime('2026-12-01T06:00:00Z', 'start')).toBe('2026-12-01T06:00:00Z')
    expect(() => piTime('', 'start')).toThrow(/required/)
    expect(() => piTime("*'; DROP", 'start')).toThrow(/not a PI time/)
    expect(piInterval('1h')).toBe('1h'); expect(piInterval('10 m')).toBe('10m')
    expect(() => piInterval('forever')).toThrow(/not an interval/)
    expect(() => piRef('a\u0001b')).toThrow()
  })
  it('normalises PI values, including system states', () => {
    expect(normValue({ Timestamp: 't', Value: 3.5, Good: true })).toMatchObject({ v: 3.5, good: true })
    expect(normValue({ Timestamp: 't', Value: { Name: 'I/O Timeout', Value: 246, IsSystem: true }, Good: false })).toMatchObject({ good: false, state: 'I/O Timeout', v: null })
    expect(normValue({ Timestamp: 't', Value: { Name: 'Running', Value: 1, IsSystem: false }, Good: true })).toMatchObject({ good: true, v: 'Running', state: 'Running' })
    const s = eventStats([{ t: 'a', v: 1, good: true }, { t: 'b', v: 3, good: true }, { t: 'c', v: null, good: false, state: 'Shutdown' }])
    expect(s).toMatchObject({ values: 3, good_numeric: 2, bad: 1, min: 1, max: 3, mean: 2, states: { Shutdown: 1 } })
  })
  it('explains PI errors', () => {
    expect(piError(401, '{"Errors":["Authorization has been denied"]}')).toMatch(/refused the sign-in.*Basic/)
    expect(piError(404, '{"Errors":["PI Point not found"]}', 'points')).toMatch(/not found.*search for it/)
    expect(piError(502, '{"Errors":["x"]}')).toMatch(/could not reach the PI Data Archive/)
  })
  it('lists only read-only tools', () => {
    expect(TOOLS.map((t: Any) => t.name)).toEqual(['list_servers', 'search_points', 'browse_assets', 'find_assets', 'list_assets', 'get_current_values', 'get_history', 'get_summary', 'search_event_frames'])
  })
})

describe('servers, search and assets', () => {
  it('lists servers and defaults', async () => {
    const r = await call('list_servers')
    expect(r.data_servers.map((d: Any) => d.name)).toEqual([DS])
    expect(r.af_servers[0].databases.map((d: Any) => d.name)).toEqual([DB, 'Lab'])
    expect(r.defaults).toEqual({ data_server: DS, af_database: `\\\\${AFS}\\${DB}` })
  })
  it('asks which database when there are several and no default', async () => {
    const t = makeTools({ get, dataServer: DS })
    await expect(t.call('find_assets', { name: 'P-204' })).rejects.toThrow(/Several AF databases/)
  })
  it('searches points by name and by descriptor, with paging', async () => {
    const r = await call('search_points', { name: 'GGN.WT.P-204*' })
    expect(r.points.map((p: Any) => p.name)).toContain('GGN.WT.P-204.FLOW')
    expect(r.points.find((p: Any) => p.name === 'GGN.WT.P-204.FLOW')).toMatchObject({ units: 'm3/h', type: 'Float32' })
    const d = await call('search_points', { descriptor: 'feed pump flow' })
    expect(d.points.map((p: Any) => p.name)).toEqual(['GGN.WT.P-204.FLOW'])
    expect(d.complete).toBe(true)
    const p1 = await call('search_points', { name: 'GGN.FLEET.*', limit: 1000 })
    expect(p1.points).toHaveLength(1000); expect(p1.more).toBe(true); expect(p1.next_offset).toBe(1000)
    const p3 = await call('search_points', { name: 'GGN.FLEET.*', limit: 1000, offset: 2000 })
    expect(p3.points).toHaveLength(1000); expect(p3.more).toBe(false)
  })
  it('browses the hierarchy and reads attribute values', async () => {
    const top = await call('browse_assets')
    expect(top.elements.map((e: Any) => e.name)).toEqual(['Gurugram'])
    const wt = await call('browse_assets', { path: `\\\\${AFS}\\${DB}\\Gurugram\\Water Treatment` })
    expect(wt.children.map((e: Any) => e.name)).toContain('P-204')
    const p = await call('browse_assets', { path: `\\\\${AFS}\\${DB}\\Gurugram\\Water Treatment\\P-204`, with_values: true })
    const flow = p.attributes.find((a: Any) => a.name === 'Flow')
    expect(flow).toMatchObject({ units: 'm3/h', pi_point: `\\\\${DS}\\GGN.WT.P-204.FLOW` })
    expect(typeof flow.value).toBe('number')
    expect(p.attributes.find((a: Any) => a.name === 'Manufacturer')).toMatchObject({ static: true, value: 'KSB' })
    expect(p.attributes.some((a: Any) => 'webId' in a)).toBe(false)
  })
  it('finds assets by template and lists them for the asset map', async () => {
    const f = await call('find_assets', { template: 'Pump' })
    expect(f.elements).toHaveLength(8)
    const l = await call('list_assets', { page: 1, limit: 10 })
    expect(l.assets).toHaveLength(10); expect(l.more).toBe(true)
    const all = await call('list_assets', { page: 1, limit: 1000 })
    const p204 = all.assets.find((a: Any) => a.label === 'P-204')
    expect(p204).toMatchObject({ key: `\\\\${AFS}\\${DB}\\Gurugram\\Water Treatment\\P-204`, type: 'Pump', location: 'Gurugram / Water Treatment', aliases: ['Feed pump'] })
  })
})

describe('values', () => {
  it('current values by tag, path and AF attribute, with quality and age; bad tags do not sink the call', async () => {
    const r = await call('get_current_values', { tags: ['GGN.WT.P-204.FLOW', `\\\\${DS}\\GGN.BH.BLR-1.STEAM_FLOW`, `\\\\${AFS}\\${DB}\\Gurugram\\Compressor House\\AC-3|Status`, 'NO.SUCH.TAG', 'GGN.CT.CTF-3.VIBRATION'] })
    expect(r.values).toHaveLength(4)
    const ac3 = r.values.find((v: Any) => v.name === 'Status')
    expect(ac3).toMatchObject({ value: 'Stopped', good: true })           // AC-3 is stopped now
    const stale = r.values.find((v: Any) => v.name === 'GGN.CT.CTF-3.VIBRATION')
    expect(stale.age_seconds).toBeGreaterThanOrEqual(3 * 86400 - 60)       // no data for 3 days: the age says so
    expect(r.errors).toEqual([{ tag: 'NO.SUCH.TAG', error: expect.stringMatching(/not found/) }])
  })
  it('refuses more than 100 tags in one call', async () => {
    await expect(call('get_current_values', { tags: Array.from({ length: 101 }, (_, i) => `T${i}`) })).rejects.toThrow(/at most 100/)
  })
  it('recorded history is exact and paged: every archived value, once', async () => {
    const p = point('GGN.BH.BLR-2.DRUM_LEVEL')                              // 10 s scan
    const s = '2026-12-27T00:00:00Z', e = '2026-12-29T00:00:00Z'             // 2 days = 17,281 events → 2 pages
    const truth = [...events(p, Date.parse(s), Date.parse(e), NOW)]
    calls = 0
    const r = await call('get_history', { tags: ['GGN.BH.BLR-2.DRUM_LEVEL'], start: s, end: e })
    const t = r.tags[0]
    expect(t.complete).toBe(true)
    expect(t.values).toHaveLength(truth.length)
    expect(new Set(t.values.map((v: Any) => v[0])).size).toBe(truth.length)   // no duplicates across pages
    // Monday 28 Dec 10:00–12:00: I/O Timeout, reported as bad, never averaged.
    const bad = truth.filter((x: Any) => !x.good).length
    expect(bad).toBe(720)
    expect(t.stats.bad).toBe(bad); expect(t.stats.states).toEqual({ 'I/O Timeout': bad })
    const goodVals = truth.filter((x: Any) => x.good).map((x: Any) => x.v)
    expect(t.stats.mean).toBeCloseTo(goodVals.reduce((a: number, b: number) => a + b, 0) / goodVals.length, 4)
    expect(calls).toBeLessThanOrEqual(4)
  })
  it('says when a recorded read is partial, and why', async () => {
    const r = await call('get_history', { tags: ['GGN.BH.BLR-2.DRUM_LEVEL'], start: '2026-10-01T00:00:00Z', end: '2026-12-01T00:00:00Z', max_values: 20000 })
    expect(r.tags[0]).toMatchObject({ complete: false, reason: expect.stringMatching(/get_summary/) })
    expect(r.tags[0].values).toHaveLength(20000)
    expect(r.complete).toBe(false)
  })
  it('interpolated history matches the archive', async () => {
    const p = point('GGN.WT.P-201.FLOW')
    const r = await call('get_history', { tags: ['GGN.WT.P-201.FLOW'], start: '2026-12-29T00:00:00Z', end: '2026-12-29T06:00:00Z', mode: 'interpolated', interval: '1h' })
    expect(r.tags[0].values).toHaveLength(7)
    expect(r.tags[0].values[3][1]).toBeCloseTo(valueAt(p, Date.parse('2026-12-29T03:00:00Z'), NOW).v, 6)
  })
  it('summaries: PI\'s time-weighted average agrees with an independent fine-grained integration', async () => {
    const p = point('GGN.BH.BLR-1.STEAM_FLOW')
    const s = Date.parse('2026-12-21T00:00:00Z'), e = Date.parse('2026-12-28T00:00:00Z')
    const r = await call('get_summary', { tags: ['GGN.BH.BLR-1.STEAM_FLOW'], start: new Date(s).toISOString(), end: new Date(e).toISOString(), types: ['Average', 'Minimum', 'Maximum', 'Count', 'PercentGood'] })
    const sm = r.tags[0].summary
    let sum = 0, n = 0; for (let t = s; t < e; t += 5000) { sum += valueAt(p, t, NOW).v; n++ }     // 5-s sampling of the true curve
    expect(sm.Average).toBeCloseTo(sum / n, 1)
    const evs = [...events(p, s, e - 1, NOW)].map((x: Any) => x.v)
    expect(sm.Count).toBe(evs.length); expect(sm.Minimum).toBe(Math.min(...evs)); expect(sm.Maximum).toBe(Math.max(...evs))
    expect(sm.PercentGood).toBe(100)
  })
  it('daily summaries, and a shutdown shows as low PercentGood and no value, never a zero', async () => {
    const r = await call('get_summary', { tags: ['GGN.TH.TG-1.LOAD'], start: '2026-12-19T00:00:00Z', end: '2026-12-23T00:00:00Z', interval: '1d' })
    const rows = r.tags[0].intervals
    expect(rows).toHaveLength(4)
    const d20 = rows.find((x: Any) => x.start.startsWith('2026-12-20')), d22 = rows.find((x: Any) => x.start.startsWith('2026-12-22'))
    expect(d20.Average).toBeNull(); expect(d20.PercentGood).toBe(0); expect(d20.bad[0]).toMatch(/Average/)
    expect(d22.PercentGood).toBeCloseTo(75, 0)                                // good from 06:00
    expect(rows.find((x: Any) => x.start.startsWith('2026-12-19')).PercentGood).toBe(100)
  })
  it('a flat-lined sensor is visible: zero range over three days', async () => {
    const r = await call('get_summary', { tags: ['GGN.WT.STR-204.DIFFERENTIAL_PRESSURE'], start: '*-3d', end: '*', types: ['Minimum', 'Maximum', 'Range', 'StdDev'] })
    expect(r.tags[0].summary).toMatchObject({ Minimum: 15, Maximum: 15, Range: 0, StdDev: 0 })
  })
})

describe('event frames', () => {
  it('downtime totals per element and per reason agree with the generator', async () => {
    const s = Date.parse('2026-11-01T00:00:00Z'), e = Date.parse('2026-12-01T00:00:00Z')
    const r = await call('search_event_frames', { start: new Date(s).toISOString(), end: new Date(e).toISOString(), template: 'Downtime', group_by: 'Reason' })
    const pumps = ['FWP-101A', 'FWP-101B', 'P-201', 'P-202', 'P-203', 'P-204', 'P-205', 'P-206', 'AC-1', 'AC-2', 'AC-3', 'AC-4']
    const truth = pumps.flatMap(eq => downtimes(eq, s, e, NOW))
    expect(r.count).toBe(truth.length)
    const hours = truth.reduce((a: number, d: Any) => a + ((d.end ?? NOW) - d.start) / 3.6e6, 0)
    expect(r.total_hours).toBeCloseTo(hours, 3)
    const byReason: Any = {}; for (const d of truth) byReason[d.reason] = (byReason[d.reason] || 0) + 1
    for (const g of r.groups) expect(g.count).toBe(byReason[g.Reason])
    const one = await call('search_event_frames', { start: new Date(s).toISOString(), end: new Date(e).toISOString(), element: 'P-204', group_by: 'element' })
    expect(one.count).toBe(downtimes('P-204', s, e, NOW).length)
    expect(one.groups.every((g: Any) => g.element === 'P-204')).toBe(true)
  })
  it('an open frame is in progress and counts to now', async () => {
    const r = await call('search_event_frames', { start: '*-1d', in_progress: true })
    const ac3 = r.frames.find((f: Any) => f.element === 'AC-3')
    expect(ac3).toMatchObject({ in_progress: true, end: null })
    expect(ac3.hours).toBeCloseTo(5, 1)
  })
})

describe('errors and limits', () => {
  it('a wrong password is explained', async () => {
    const bad = makeTools({ get: async (rel: string) => { const [c, b] = sim.route('GET', '/piwebapi/' + rel, { authorization: 'Basic ' + Buffer.from('piuser:nope').toString('base64') }); if (c !== 200) throw new Error(piError(c, JSON.stringify(b))); return b } })
    await expect(bad.call('list_servers', {})).rejects.toThrow(/refused the sign-in/)
  })
  it('the simulator (like PI) refuses anything but GET', () => {
    expect(sim.route('POST', '/piwebapi/streams/x/value', AUTH)[0]).toBe(405)
  })
  it('PI\'s item cap is surfaced, not hidden', async () => {
    const [c, b] = sim.route('GET', '/piwebapi/dataservers/x/points?maxCount=200000', AUTH)
    expect(c).toBe(400); expect(JSON.stringify(b)).toMatch(/exceeds the configured maximum/)
  })
})

// ---- the MCP process ---------------------------------------------------------------------------
async function mcp(port: number, token: string, method: string, params: Any = {}) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  return new Promise<Any>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }, res => { let b = ''; res.on('data', c => { b += c }); res.on('end', () => { try { resolve({ status: res.statusCode, ...JSON.parse(b || '{}') }) } catch { resolve({ status: res.statusCode, raw: b }) } }) })
    req.on('error', reject); req.end(body)
  })
}
function startBridge(env: Record<string, string>, port: number): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.resolve('tools/pi-connector/pi-mcp.mjs')], { env: { PATH: process.env.PATH || '', PORT: String(port), ...env } as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] }) as ChildProcess
    let out = ''
    p.stdout!.on('data', d => { out += d; if (out.includes('mosaic-pi MCP on')) resolve(p) })
    p.stderr!.on('data', d => { out += d })
    p.on('exit', code => reject(new Error(`bridge exited ${code}: ${out}`)))
    setTimeout(() => reject(new Error('bridge did not start: ' + out)), 5000)
  })
}

describe('MCP bridge process', () => {
  const token = crypto.randomBytes(24).toString('hex')
  let simServer: http.Server, tlsServer: https.Server, bridge: ChildProcess, pinned: ChildProcess, wrongPin: ChildProcess
  let simPort = 0, tlsPort = 0, fp = ''
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sim-'))
  beforeAll(async () => {
    const live = createSim({ SIM_EXTRA_POINTS: '100' })
    simServer = http.createServer(live.handler); await new Promise<void>(r => simServer.listen(0, '127.0.0.1', () => r())); simPort = (simServer.address() as Any).port
    execSync(`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${dir}/k.pem -out ${dir}/c.pem -days 2 -subj /CN=localhost 2>/dev/null`)
    tlsServer = https.createServer({ key: fs.readFileSync(`${dir}/k.pem`), cert: fs.readFileSync(`${dir}/c.pem`) }, live.handler)
    await new Promise<void>(r => tlsServer.listen(0, '127.0.0.1', () => r())); tlsPort = (tlsServer.address() as Any).port
    fp = execSync(`openssl x509 -in ${dir}/c.pem -noout -fingerprint -sha256`).toString().split('=')[1].replace(/[^0-9A-F]/gi, '')
    bridge = await startBridge({ MCP_TOKEN: token, PI_URL: `http://127.0.0.1:${simPort}/piwebapi`, PI_ALLOW_HTTP: '1', PI_USER: 'piuser', PI_PASSWORD: 'pipass', PI_AF_DATABASE: `\\\\${AFS}\\${DB}` }, 18913)
    pinned = await startBridge({ MCP_TOKEN: token, PI_URL: `https://127.0.0.1:${tlsPort}/piwebapi`, PI_CERT_SHA256: fp, PI_USER: 'piuser', PI_PASSWORD: 'pipass', PI_AF_DATABASE: `\\\\${AFS}\\${DB}` }, 18914)
    wrongPin = await startBridge({ MCP_TOKEN: token, PI_URL: `https://127.0.0.1:${tlsPort}/piwebapi`, PI_CERT_SHA256: 'AA'.repeat(32), PI_USER: 'piuser', PI_PASSWORD: 'pipass' }, 18915)
  }, 30000)
  afterAll(() => { for (const p of [bridge, pinned, wrongPin]) p?.kill(); simServer?.close(); tlsServer?.close() })

  it('refuses a caller without Mosaic\'s token', async () => {
    expect((await mcp(18913, 'wrong-token-wrong-token', 'tools/list')).status).toBe(401)
  })
  it('lists the read-only tools and answers a call', async () => {
    const l = await mcp(18913, token, 'tools/list')
    expect(l.result.tools.every((t: Any) => t.annotations.readOnlyHint)).toBe(true)
    const r = await mcp(18913, token, 'tools/call', { name: 'get_current_values', arguments: { tags: ['GGN.WT.P-204.FLOW'] } })
    expect(r.result.structuredContent.values[0]).toMatchObject({ name: 'GGN.WT.P-204.FLOW', units: 'm3/h' })
  })
  it('a bad argument is a tool error, not a crash', async () => {
    const r = await mcp(18913, token, 'tools/call', { name: 'get_history', arguments: { tags: ['GGN.WT.P-204.FLOW'], start: "x'; drop" } })
    expect(r.result.isError).toBe(true); expect(r.result.content[0].text).toMatch(/not a PI time/)
  })
  it('works over TLS with the pinned certificate', async () => {
    const r = await mcp(18914, token, 'tools/call', { name: 'list_servers', arguments: {} })
    expect(r.result.structuredContent.data_servers[0].name).toBe(DS)
  })
  it('refuses to send credentials to a certificate that is not the pinned one', async () => {
    const r = await mcp(18915, token, 'tools/call', { name: 'list_servers', arguments: {} })
    expect(r.result.isError).toBe(true); expect(r.result.content[0].text).toMatch(/CHANGED.*credentials were not sent/)
  })
  it('refuses to start on plain http without the explicit flag, and without credentials', async () => {
    await expect(startBridge({ MCP_TOKEN: token, PI_URL: 'http://127.0.0.1:1/piwebapi', PI_USER: 'u', PI_PASSWORD: 'p' }, 18916)).rejects.toThrow(/PI_ALLOW_HTTP/)
    await expect(startBridge({ MCP_TOKEN: token, PI_URL: 'https://127.0.0.1:1/piwebapi' }, 18917)).rejects.toThrow(/PI_USER and PI_PASSWORD/)
  })
})

// ---- setup checks (lib/pi-check) ---------------------------------------------------------------
// @ts-ignore  TS module under test
import { runPiChecks, piReportMarkdown } from './pi-check'
describe('setup checks', () => {
  const mk = (opts: Any = {}) => {
    const s = createSim({ SIM_EXTRA_POINTS: '50', now: () => NOW, ...opts })
    return async (_t: Any, rel: string, params: Record<string, string | string[]> = {}, _ms?: number, bearer?: string) => {
      const u = new URL('/piwebapi/' + rel, 'http://sim')
      for (const [k, v] of Object.entries(params)) for (const x of Array.isArray(v) ? v : [v]) u.searchParams.append(k, x)
      const authorization = _t.auth === 'basic' ? 'Basic ' + Buffer.from(`${_t.user}:${_t.password}`).toString('base64') : `Bearer ${bearer || _t.token}`
      const [status, body, extra] = s.route('GET', u.pathname + u.search, { authorization })
      return { status, body: JSON.stringify(body), ms: 5, wwwAuth: extra?.['WWW-Authenticate'] || '' }
    }
  }
  const cert = async () => ({ sha256: 'AB'.repeat(32), subject: 'CN=pisrv01', issuer: 'CN=pisrv01', names: [], validTo: 'Dec 30 00:00:00 2028 GMT', selfSigned: true })
  const base = { PI_URL: 'https://pisrv01.plant.local/piwebapi', PI_USER: 'PLANT\\svc-mosaic', PI_PASSWORD: 'pipass', PI_CERT_SHA256: 'AB'.repeat(32), PI_AF_DATABASE: `\\\\${AFS}\\${DB}` }
  it('passes on a correctly set-up connection, and the record has no secrets', async () => {
    const r = await runPiChecks(base, { get: mk({ SIM_USER: 'PLANT\\svc-mosaic' }) as never, cert: cert as never, trusted: async () => ({ trusted: false }), now: () => NOW })
    expect(r.ok).toBe(true)
    expect(r.steps.map((s: Any) => `${s.id}:${s.status}`)).toEqual(['address:pass', 'certificate:pass', 'sign_in:pass', 'versions:pass', 'data_archives:pass', 'af_databases:pass', 'read_access:pass', 'least_privilege:pass', 'response_time:pass'])
    const md = piReportMarkdown(r, { url: base.PI_URL })
    expect(md).not.toContain('pipass')
  })
  it('an unpinned self-signed certificate must be pinned before anything is sent', async () => {
    const r = await runPiChecks({ ...base, PI_CERT_SHA256: '' }, { get: mk() as never, cert: cert as never, trusted: async () => ({ trusted: false, reason: 'self signed' }), now: () => NOW })
    expect(r.ok).toBe(false); expect(r.steps.at(-1)).toMatchObject({ id: 'certificate', status: 'fail' })
  })
  it('a wrong password fails sign-in with the fix', async () => {
    const r = await runPiChecks({ ...base, PI_PASSWORD: 'nope' }, { get: mk({ SIM_USER: 'PLANT\\svc-mosaic' }) as never, cert: cert as never, trusted: async () => ({ trusted: false }), now: () => NOW })
    expect(r.steps.at(-1)).toMatchObject({ id: 'sign_in', status: 'fail', fix: expect.stringMatching(/AuthenticationMethods/) })
  })
  it('recognises a Windows-only (Kerberos) PI Web API and says how to add Basic', async () => {
    const r = await runPiChecks(base, { get: mk({ SIM_USER: 'PLANT\\svc-mosaic', SIM_KERBEROS_ONLY: '1' }) as never, cert: cert as never, trusted: async () => ({ trusted: false }), now: () => NOW })
    const s = r.steps.at(-1)
    expect(s).toMatchObject({ id: 'sign_in', status: 'fail' }); expect(s.detail).toMatch(/only offers Windows sign-in/); expect(s.fix).toMatch(/add Basic to AuthenticationMethods/)
  })
  it('a wrong default AF database is caught; several databases without a default is a Check', async () => {
    const wrong = await runPiChecks({ ...base, PI_AF_DATABASE: '\\\\AFSRV01\\Nope' }, { get: mk({ SIM_USER: 'PLANT\\svc-mosaic' }) as never, cert: cert as never, trusted: async () => ({ trusted: false }), now: () => NOW })
    expect(wrong.steps.find((s: Any) => s.id === 'af_databases')).toMatchObject({ status: 'fail' })
    const none = await runPiChecks({ ...base, PI_AF_DATABASE: '' }, { get: mk({ SIM_USER: 'PLANT\\svc-mosaic' }) as never, cert: cert as never, trusted: async () => ({ trusted: false }), now: () => NOW })
    expect(none.steps.find((s: Any) => s.id === 'af_databases')).toMatchObject({ status: 'warn' }); expect(none.ok).toBe(true)
  })
  it('flags an administrator account', async () => {
    const r = await runPiChecks({ ...base, PI_USER: 'PLANT\\piadmin' }, { get: mk({ SIM_USER: 'PLANT\\piadmin' }) as never, cert: cert as never, trusted: async () => ({ trusted: false }), now: () => NOW })
    expect(r.steps.find((s: Any) => s.id === 'least_privilege')).toMatchObject({ status: 'warn' })
  })
  it('OIDC: a refused client is explained; a good one signs in with the token', async () => {
    const vals = { ...base, PI_AUTH: 'oidc', PI_OIDC_TOKEN_URL: 'https://idp/connect/token', PI_OIDC_CLIENT_ID: 'mosaic', PI_OIDC_CLIENT_SECRET: 's' }
    const refused = await runPiChecks(vals, { get: mk() as never, cert: cert as never, trusted: async () => ({ trusted: false }), token: async () => { throw new Error('HTTP 400: invalid_client') }, now: () => NOW })
    expect(refused.steps.at(-1)).toMatchObject({ id: 'sign_in', status: 'fail' })
    const ok = await runPiChecks(vals, { get: mk({ SIM_TOKEN: 'tok123' }) as never, cert: cert as never, trusted: async () => ({ trusted: false }), token: async () => 'tok123', now: () => NOW })
    expect(ok.steps.find((s: Any) => s.id === 'sign_in')).toMatchObject({ status: 'pass' })
  })
})
