// Mosaic Siemens Insights Hub connector: core logic against the Insights Hub simulator (several configurations), the
// MCP bridge process (HTTP, pinned TLS, proxy, both address styles, both sign-ins), the setup checks and the policy
// classification. Truths come from the simulator's model (tools/ih-connector/sim/ih-model.mjs), independently of the
// connector's code path. Every request the connector sends is checked against Siemens' published specs.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, execSync, type ChildProcess } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
// @ts-ignore plain ESM module, no types
import * as M from '../tools/ih-connector/sim/ih-model.mjs'
// @ts-ignore plain ESM module, no types
import { makeTools, TOOLS, WRITE_TOOLS, isoTime, parseInterval, qcClass, ihError, checkRequest, findOp, SERVICES, configFrom, aggWindows, ID32 } from '../tools/ih-connector/ih-core.mjs'
import { runIhChecks, ihReportMarkdown, ihTarget, ihResolve } from './ih-check'
import { classifyTool } from './mcp-policy'

type Any = Record<string, any>
const DIR = path.resolve('tools/ih-connector')
const CID = 'mosaic-tu', CSEC = 'Sim-Secret-' + 'x'.repeat(16)
const procs: ChildProcess[] = []
const freePort = () => new Promise<number>(r => { const s = net.createServer(); s.listen(0, () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)) }) })
async function waitUp(url: string, ms = 15000) { const t0 = Date.now(); for (;;) { try { const r = await fetch(url); if (r.ok) return } catch { /* not yet */ } if (Date.now() - t0 > ms) throw new Error(`not up: ${url}`); await new Promise(r => setTimeout(r, 100)) } }
async function startSim(env: Record<string, string> = {}) {
  const port = await freePort()
  const p = spawn(process.execPath, [path.join(DIR, 'sim/ih-sim.mjs')], { env: { ...process.env, PORT: String(port), SIM_CLIENT_ID: CID, SIM_CLIENT_SECRET: CSEC, SIM_RATE: '500', ...env }, stdio: ['ignore', 'ignore', 'inherit'] })
  procs.push(p)
  const proto = env.SIM_TLS_CERT ? 'https' : 'http'
  if (proto === 'http') await waitUp(`http://127.0.0.1:${port}/healthz`); else await new Promise(r => setTimeout(r, 1200))
  return { port, base: `${proto}://127.0.0.1:${port}` }
}
// A small transport for the core tests (the real one is ih-mcp.mjs, tested further down): classic paths, one token.
const sent: Array<{ service: string; version: string; method: string; path: string; query: Any }> = []
function transport(base: string) {
  let tok = ''
  const token = async () => {
    if (tok) return tok
    const r = await fetch(`${base}/oauth/token`, { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(`${CID}:${CSEC}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials' })
    tok = (await r.json()).access_token; return tok
  }
  return async (service: string, p: string, o: Any = {}) => {
    const method = o.method || 'GET'
    sent.push({ service, version: o.version, method, path: p, query: o.query || {} })
    const u = new URL(`${base}/api/${service}/${o.version}/${String(p).replace(/^\/+/, '')}`.replace(/\/+$/, ''))
    for (const [k, v] of Object.entries(o.query || {})) if (v != null && v !== '') u.searchParams.set(k, String(v))
    const r = await fetch(u, { method, headers: { Authorization: `Bearer ${await token()}` } })
    const text = await r.text()
    if (!r.ok) throw Object.assign(new Error(ihError(r.status, text, `${service} ${p}`)), { status: r.status })
    return { data: text ? JSON.parse(text) : null, status: r.status, headers: { link: r.headers.get('link') || undefined, count: r.headers.get('count') || undefined } }
  }
}
const mk = (base: string, env: Record<string, string> = {}) => { const t = makeTools({ call: transport(base), cfg: configFrom(env), info: async () => ({ api_base: base }) }); return (n: string, a: Any = {}) => t.call(n, a) as Promise<Any> }

let S: { base: string }, call: ReturnType<typeof mk>
beforeAll(async () => { S = await startSim(); call = mk(S.base) }, 30000)
afterAll(() => { for (const p of procs) p.kill() })

const A = (p: string) => M.find(p)
// independent truths from the model
function truthMean(asset: Any, aspectType: string, vi: number, from: number, to: number) {
  let n = 0, sum = 0, bad = 0, max = -Infinity, maxT = 0
  for (let t = Math.floor(from / 60000) * 60000 + 60000; t <= to; t += 60000) {
    if (!M.hasData(asset, t)) continue
    if (M.qc(asset, aspectType, vi, t) === '80000000') { bad++; continue }
    const v = M.value(asset, aspectType, vi, t); n++; sum += v; if (v > max) { max = v; maxT = t }
  }
  return { n, bad, mean: sum / n, max, maxT }
}

describe('validation and spec', () => {
  it('times, intervals, quality codes', () => {
    const now = Date.parse('2027-01-02T10:30:00Z')
    expect(isoTime('-7d', 'f', now)).toBe('2026-12-26T10:30:00.000Z')
    expect(isoTime('today', 'f', now)).toBe('2027-01-02T00:00:00.000Z')
    expect(isoTime('yesterday', 'f', now)).toBe('2027-01-01T00:00:00.000Z')
    expect(isoTime('-2mo', 'f', now)).toBe('2026-11-02T10:30:00.000Z')
    expect(isoTime('2026-12-01', 'f', now)).toBe('2026-12-01T00:00:00.000Z')
    expect(isoTime('2026-12-01T06:00:00', 'f', now)).toBe('2026-12-01T06:00:00.000Z')
    expect(() => isoTime("2026'; drop", 'f', now)).toThrow(/not a time/)
    expect(() => isoTime('', 'from', now)).toThrow(/required/)
    expect(parseInterval('15m')).toMatchObject({ unit: 'minute', value: 15 })
    expect(parseInterval('1mo')).toMatchObject({ unit: 'month', value: 1 })
    expect(parseInterval('day')).toMatchObject({ unit: 'day', value: 1 }); expect(parseInterval('hourly')).toMatchObject({ unit: 'hour', value: 1 }); expect(parseInterval('2 hours')).toMatchObject({ unit: 'hour', value: 2 })
    expect(() => parseInterval('61m')).toThrow(/outside/)
    expect(() => parseInterval('often')).toThrow(/not understood/)
    expect([qcClass(undefined), qcClass(0), qcClass('00000000'), qcClass('40000000'), qcClass('80000000'), qcClass(192), qcClass(80), qcClass(8)]).toEqual(['good', 'good', 'good', 'uncertain', 'bad', 'good', 'uncertain', 'bad'])
    expect(qcClass(192, 'opcua')).toBe('good'); expect(qcClass(0, 'opcda')).toBe('bad')
  })
  it('explains Siemens errors with the fix', () => {
    expect(ihError(401, '{"message":"Not authorized"}')).toMatch(/refused the sign-in.*client id and secret/)
    expect(ihError(403, '{"errors":[{"code":"mdsp.core.generic.forbidden","message":"no"}]}', 'iottimeseries')).toMatch(/not allowed to read.*roles/)
    expect(ihError(429, '{"message":"API rate limit exceeded"}')).toMatch(/rate limit.*retried/)
    expect(ihError(503, 'x')).toMatch(/not answering properly/)
  })
  it('the spec index covers every Insights Hub service, and requests are checked against it', () => {
    for (const s of ['assetmanagement', 'iottimeseries', 'iottsaggregates', 'iottsbulk', 'eventmanagement', 'agentmanagement', 'casemanagement', 'iotfile', 'datalake', 'usagetransparency', 'notification', 'rulesmanagement', 'tenantmanagement', 'mindconnect']) expect(SERVICES).toContain(s)
    expect(findOp('assetmanagement', 'v3', 'GET', '/assets/root').p).toBe('/assets/root')           // exact path beats /assets/{id}
    expect(findOp('assetmanagement', 'v3', 'GET', '/assets/abc/aspects').p).toBe('/assets/{id}/aspects')
    expect(() => checkRequest('assetmanagement', 'v3', 'GET', '/nothing', {})).toThrow(/not a documented/)
    expect(() => checkRequest('iottimeseries', 'v3', 'GET', '/timeseries/a/b', { bogus: 1 })).toThrow(/not a parameter.*Allowed: from, to/)
    expect(() => checkRequest('iottimeseries', 'v3', 'GET', '/timeseries/a/b', { limit: 5000 })).toThrow(/at most 2000/)
    expect(() => checkRequest('iottimeseries', 'v3', 'GET', '/timeseries/a/b', { sort: 'sideways' })).toThrow(/one of asc, desc/)
    expect(() => checkRequest('iottsaggregates', 'v4', 'GET', '/aggregates', { aspectName: 'x' })).toThrow(/needs the parameter "assetId"/)
    expect(() => checkRequest('madeup', 'v3', 'GET', '/', {})).toThrow(/not an Insights Hub service/)
  })
  it('tools: all read-only except call_api_write, which the policy classifies as a write', () => {
    expect(TOOLS.map((t: Any) => t.name)).toEqual(['connection_info', 'search_assets', 'browse_assets', 'get_asset', 'list_assets', 'list_asset_types', 'get_current_values', 'get_history', 'get_aggregates', 'search_events', 'list_event_types', 'get_connectivity', 'search_cases', 'list_files', 'get_bulk_history', 'list_endpoints', 'call_api', 'call_api_write'])
    for (const t of TOOLS) {
      const c = classifyTool({ name: t.name, description: t.description, input_schema: t.inputSchema, annotations: WRITE_TOOLS.has(t.name) ? { readOnlyHint: false, destructiveHint: true } : { readOnlyHint: true } } as never)
      expect([t.name, c.cls]).toEqual([t.name, WRITE_TOOLS.has(t.name) ? 'write' : 'read'])
    }
  })
  it('configuration is read from IH_* and clamped to Siemens\' limits', () => {
    const c = configFrom({ IH_TS_PAGE: '9000', IH_EVENT_PAGE: '10000', IH_AGG_MAX_ITEMS: '500', IH_HISTORY_CAP: '5000', IH_QC_MODE: 'weird', IH_WRITE_OPS: 'CreateWom' })
    expect(c).toMatchObject({ ts_page: 2000, event_page: 500, agg_max_items: 200, history_cap: 5000, qc_mode: 'auto', write_ops: 'CreateWom' })
  })
  it('aggregate windows respect Siemens\' range limits and the 200-per-call cap', () => {
    const c = configFrom({})
    const d = 86400e3
    expect(aggWindows(0, 90 * d, parseInterval('1h'), c).length).toBe(Math.ceil(90 * 24 / 200))      // 200 hours per call < 30 days
    expect(aggWindows(0, 7 * d, parseInterval('1m'), c).length).toBe(Math.ceil(7 * 1440 / 200))        // 200 minutes per call < 48 h
    expect(aggWindows(0, 400 * d, parseInterval('1d'), c).length).toBe(2)                                // 200 days per call
    const w = aggWindows(0, 30 * d, parseInterval('1h'), configFrom({ IH_AGG_RANGE_HOUR_D: '2' }))
    expect(w.every(([a, b]: number[]) => b - a <= 2 * d)).toBe(true)
  })
})

describe('assets', () => {
  it('connection info: tenant, counts, versions, top level', async () => {
    const r = await call('connection_info')
    expect(r).toMatchObject({ assets: M.ASSETS.length, assets_complete: true, asset_types: Object.keys(M.ASSET_TYPES).length, gateways: 6, top_level: ['Chakan Plant', 'Nashik Plant'] })
    expect(r.versions).toMatchObject({ assetmanagement: 'v3', iottimeseries: 'v3', iottsaggregates: 'v4', iotfile: 'v3' })
  })
  it('search by name, by type (inherited types included), by parent', async () => {
    expect((await call('search_assets', { name: 'cnc' })).matches).toBe(12)
    const machines = await call('search_assets', { type: 'Machine', limit: 1000 })   // CNC, presses, compressors, drives
    expect(machines.matches).toBe(12 + 6 + 2 + 3)
    expect((await call('search_assets', { type: 'ugx.Press' })).assets.map((a: Any) => a.path)).toEqual(['Chakan Plant/Press Shop/Press 1', 'Chakan Plant/Press Shop/Press 2', 'Chakan Plant/Press Shop/Press 3', 'Chakan Plant/Press Shop/Press 4', 'Nashik Plant/Press Line/Press 1', 'Nashik Plant/Press Line/Press 2'])
    expect((await call('search_assets', { parent: 'Nashik Plant' })).matches).toBe(4)
    expect((await call('search_assets', { text: 'SINAMICS' })).matches).toBe(3)
  })
  it('browse the tree with depth', async () => {
    const r = await call('browse_assets', { depth: 2 })
    expect(r.items.map((x: Any) => x.name)).toEqual(['Chakan Plant', 'Nashik Plant'])
    expect(r.items[0].items.map((x: Any) => `${x.name}:${x.children}`)).toEqual(['Machining Hall:12', 'Press Shop:4', 'Utilities:5', 'Conveyors:3'])
  })
  it('an asset with aspects, units, quality codes and nameplate values', async () => {
    const r = await call('get_asset', { asset: 'CNC-07' })
    expect(r.path).toBe('Chakan Plant/Machining Hall/CNC-07')
    expect(r.aspects.find((a: Any) => a.name === 'Spindle').variables.find((v: Any) => v.name === 'temperature')).toMatchObject({ unit: '°C', quality_code: true })
    expect(r.aspects.find((a: Any) => a.name === 'Nameplate')).toMatchObject({ kind: 'static' })
    expect(r.aspects.find((a: Any) => a.name === 'Nameplate').variables.map((v: Any) => v.value)).toEqual(['DMG MORI', 'CTX beta 800', 'SN-1007'])
  })
  it('an ambiguous name is reported with the candidates, never guessed; paths and ids resolve', async () => {
    await expect(call('get_asset', { asset: 'Press 1' })).rejects.toThrow(/matches 2 assets: Chakan Plant\/Press Shop\/Press 1; Nashik Plant\/Press Line\/Press 1/)
    expect((await call('get_asset', { asset: 'Nashik Plant/Press Line/Press 1' })).id).toBe(A('Press Line/Press 1').assetId)
    expect((await call('get_asset', { asset: A('Utilities/Compressor B').assetId })).name).toBe('Compressor B')
    await expect(call('get_asset', { asset: 'Compresor B' })).rejects.toThrow(/no asset named/)
    await expect(call('get_asset', { asset: 'Compressor' })).rejects.toThrow(/Did you mean: .*Compressor A/)
  })
  it('list_assets pages for the asset map', async () => {
    const p1 = await call('list_assets', { page: 1, limit: 20 }), p2 = await call('list_assets', { page: 2, limit: 20 })
    expect(p1.assets.length).toBe(20); expect(p1.more).toBe(true); expect(p2.more).toBe(false)
    expect(p1.assets.length + p2.assets.length).toBe(M.ASSETS.length)
    expect(p1.assets.find((a: Any) => a.label === 'CNC-07')).toMatchObject({ key: 'Chakan Plant/Machining Hall/CNC-07', type: 'ugx.CNCMachine', location: 'Chakan Plant / Machining Hall' })
  })
  it('asset and aspect types', async () => {
    const t = await call('list_asset_types', { name: 'cnc' })
    expect(t.types[0]).toMatchObject({ id: 'ugx.CNCMachine', parent: 'ugx.Machine', aspects: ['Spindle', 'State', 'Nameplate'] })
    const s = await call('list_asset_types', { kind: 'aspect', name: 'Hydraulics' })
    expect(s.types[0].variables.map((v: Any) => `${v.name}:${v.unit}`)).toEqual(['pressure:bar', 'oilTemp:°C'])
  })
})

describe('values, history, aggregates', () => {
  it('current values: fresh for a running machine, stale age for the offline compressor; bad names do not sink the call', async () => {
    const r = await call('get_current_values', { assets: ['Compressor A', 'Compressor B', 'Nope 9'] })
    const a = r.results.find((x: Any) => x.asset.endsWith('Compressor A')), b = r.results.find((x: Any) => x.asset.endsWith('Compressor B'))
    expect(a.values[0].age_seconds).toBeLessThan(15 * 60)
    if (Date.now() - M.F.compB_offline < 89 * 86400e3) expect(b.values[0].time).toBe(new Date(M.F.compB_offline - 60000).toISOString())   // the last stored minute before the gateway went offline
    expect(r.results.find((x: Any) => x.asset === 'Nope 9').error).toMatch(/no asset named/)
  })
  it('history: bad-quality values are counted, never averaged; stats equal the model', async () => {
    const from = Date.parse('2026-12-20T07:00:00Z'), to = Date.parse('2026-12-20T11:00:00Z')
    const r = await call('get_history', { asset: 'CNC-07', aspect: 'Spindle', variables: ['temperature'], from: new Date(from).toISOString(), to: new Date(to).toISOString() })
    const tr = truthMean(A('Machining Hall/CNC-07'), 'ugx.Spindle', 2, from, to)
    expect(r.stats.temperature).toMatchObject({ values: 240, good_numeric: tr.n, bad: 120 })
    expect(r.stats.temperature.mean).toBeCloseTo(tr.mean, 4)
    expect(r.records.length).toBe(240)
  })
  it('history pages across Siemens\' 2,000-record limit: every record exactly once', async () => {
    const from = Date.parse('2026-11-01T00:00:00Z'), to = Date.parse('2026-11-15T00:00:00Z')
    const n0 = sent.length
    const r = await call('get_history', { asset: 'Press 4', aspect: 'Hydraulics', from: new Date(from).toISOString(), to: new Date(to).toISOString(), max_records: 50000 })
    expect(r).toMatchObject({ records_read: 14 * 1440, complete: true })
    expect(sent.slice(n0).filter(x => x.service === 'iottimeseries').length).toBe(Math.ceil(14 * 1440 / 2000))
    expect(r.stats.pressure.first).toBe('2026-11-01T00:01:00.000Z'); expect(r.stats.pressure.last).toBe('2026-11-15T00:00:00.000Z')
  })
  it('a partial history read says so and why', async () => {
    const r = await call('get_history', { asset: 'Press 4', aspect: 'Cycle', from: '2026-11-01', to: '2026-12-01', max_records: 5000 })
    expect(r).toMatchObject({ records_read: 5000, complete: false })
    expect(r.reason).toMatch(/max_records.*get_aggregates/)
  })
  it('daily aggregates: the spike is the day\'s maximum at its exact time; the month average equals the model', async () => {
    const r = await call('get_aggregates', { assets: ['Energy Meter Main'], aspect: 'Energy', variables: ['activePower'], from: '2026-12-01', to: '2027-01-01', interval: '1d' })
    const x = r.results[0]
    expect(x.intervals).toBe(31)
    const d15 = x.rows.find((row: Any) => row.start.startsWith('2026-12-15'))
    expect(d15.activePower.max).toBe(950)
    expect(x.total.activePower).toMatchObject({ max: 950, max_time: '2026-12-15T11:23:00.000Z', count_good: 31 * 1440 })
    const tr = truthMean(A('Utilities/Energy Meter Main'), 'ugx.Energy', 0, Date.parse('2026-12-01'), Date.parse('2027-01-01'))
    expect(x.total.activePower.average).toBeCloseTo(tr.mean, 3)
  })
  it('the energy register agrees with the integrated power (within 0.5 %)', async () => {
    const r = await call('get_aggregates', { assets: ['Energy Meter Main'], aspect: 'Energy', variables: ['activePower', 'energy'], from: '2026-12-01', to: '2027-01-01', interval: 'day' })
    const t = r.results[0].total
    const fromRegister = t.energy.last.value - t.energy.first.value, fromPower = t.activePower.average * 24 * 31
    expect(Math.abs(fromRegister - fromPower) / fromPower).toBeLessThan(0.005)
  })
  it('hourly aggregates over 90 days are split to stay inside Siemens\' limits (the simulator refuses anything larger)', async () => {
    const r = await call('get_aggregates', { assets: ['Compressor A'], aspect: 'Air', variables: ['power'], from: '2026-10-01', to: '2026-12-30', interval: '1h' })
    expect(r.windows_per_asset).toBe(Math.ceil(90 * 24 / 200))
    expect(r.results[0].intervals).toBe(90 * 24)
  })
  it('a stopped press shows zero pressure in exactly the downtime hours; fleet comparison in one call', async () => {
    const r = await call('get_aggregates', { assets: ['Chakan Plant/Press Shop/Press 3', 'Press 4'], aspect: 'Hydraulics', variables: ['pressure'], from: '2026-12-21T00:00:00Z', to: '2026-12-24T00:00:00Z', interval: '1h' })
    const p3 = r.results.find((x: Any) => x.asset.endsWith('Press 3')), p4 = r.results.find((x: Any) => x.asset.endsWith('Press 4'))
    // hours whose average is ~0: exactly the 30 hours 22 Dec 00:00 → 23 Dec 06:00 (an interval's end is inclusive, as in Siemens' API)
    expect(p3.rows.filter((row: Any) => row.pressure.avg < 50).map((row: Any) => row.start)[0]).toBe('2026-12-22T00:00:00.000Z')
    expect(p3.rows.filter((row: Any) => row.pressure.avg < 50).length).toBe(30)
    expect(p4.rows.filter((row: Any) => row.pressure.avg < 50).length).toBe(0)
  })
  it('refuses intervals Insights Hub does not support and requests that would need too many calls', async () => {
    await expect(call('get_aggregates', { assets: ['Press 4'], aspect: 'Hydraulics', from: '2026-12-01', interval: '90m' })).rejects.toThrow(/outside what Insights Hub supports/)
    await expect(call('get_aggregates', { assets: ['Press 4'], aspect: 'Hydraulics', from: '2026-01-01', to: '2026-12-31', interval: '1m' })).rejects.toThrow(/calls per asset/)
    await expect(call('get_history', { asset: 'Press 4', aspect: 'Lubrication', from: '-1d' })).rejects.toThrow(/no aspect "Lubrication".*Hydraulics, Cycle, Nameplate \(static\)/)
    await expect(call('get_history', { asset: 'Press 4', aspect: 'Hydraulics', variables: ['flow'], from: '-1d' })).rejects.toThrow(/no variable flow.*pressure, oilTemp/)
  })
  it('private cloud: aggregates fall back to v3 with the same numbers', async () => {
    const P = await startSim({ SIM_PRIVATE: '1' })
    const pc = mk(P.base)
    const args = { assets: ['Energy Meter Main'], aspect: 'Energy', variables: ['activePower'], from: '2026-12-10', to: '2026-12-20', interval: '1d' }
    const [a, b] = [await call('get_aggregates', args), await pc('get_aggregates', args)]
    expect(b.results[0].api).toBe('iottsaggregates v3')
    expect(b.results[0].total).toEqual(a.results[0].total)
  }, 30000)
})

describe('events, connectivity, cases, files', () => {
  it('events: counts by asset and severity equal the model; parent, severity and text filters', async () => {
    const r = await call('search_events', { from: '2026-12-01', to: '2027-01-01', limit: 5 })
    expect(r.by_asset['Chakan Plant/Machining Hall/CNC-12']).toBe(31)
    expect(r.matching).toBe(31 + 2 + 1 + 1)
    expect(r.events.length).toBe(5); expect(r.events[0].time > r.events[4].time).toBe(true)
    expect((await call('search_events', { under: 'Press Shop', from: '2026-12-01', to: '2027-01-01' })).matching).toBe(2)
    expect((await call('search_events', { severity: 30, from: '2026-12-01', to: '2027-01-01' })).matching).toBe(2)
    expect((await call('search_events', { text: 'wire break', from: '2026-12-01', to: '2027-01-01' })).events[0].asset).toBe('Chakan Plant/Machining Hall/CNC-07')
    expect((await call('search_events', { asset: 'CNC-12', acknowledged: false, from: '2026-12-01', to: '2027-01-01' })).matching).toBeGreaterThan(0)
  })
  it('connectivity: the offline gateway, since when, and what it reads', async () => {
    const r = await call('get_connectivity', { status: 'offline', details: true })
    expect(r).toMatchObject({ gateways: 6, online: 5, offline: 1 })
    expect(r.items[0]).toMatchObject({ asset: 'Chakan Plant/Utilities/Compressor B', online: false, since: new Date(M.F.compB_offline).toISOString() })
    expect(r.items[0].data_sources.map((d: Any) => d.name)).toEqual(['Compressor B'])
    expect(r.items[0].data_sources[0]).toMatchObject({ protocol: 'Modbus RTU', reading_cycle_s: 5 })
    const all = await call('get_connectivity', { details: true })
    expect(all.items.find((g: Any) => g.asset === 'Chakan Plant/Utilities').data_sources.map((d: Any) => d.name)).toEqual(['Compressor A', 'Energy Meter Main', 'EM Machining', 'EM Press Shop'])
  })
  it('cases by status, by asset, with comments', async () => {
    expect((await call('search_cases', { status: 'OPEN' })).cases.map((c: Any) => c.handle)).toEqual(['CA-101', 'CA-104'])
    expect((await call('search_cases', { asset: 'CNC-07' })).cases[0]).toMatchObject({ handle: 'CA-101', asset: 'Chakan Plant/Machining Hall/CNC-07', priority: 'HIGH' })
    const c = await call('search_cases', { text: 'hydraulic pump', comments: true })
    expect(c.cases[0].comments[0].text).toMatch(/Pump replaced/)
    expect((await call('search_cases', {})).by_status).toEqual({ OPEN: 2, DONE: 1, INPROGRESS: 1, ONHOLD: 1 })
  })
  it('files on an asset', async () => {
    const r = await call('list_files', { asset: 'CNC-07' })
    expect(r.count).toBe(2); expect(r.files[0].name).toMatch(/operating manual/)
  })
})

describe('every documented endpoint', () => {
  it('lists services and endpoints; GET endpoints run through call_api, checked against the spec', async () => {
    const all = await call('list_endpoints')
    expect(all.services.find((s: Any) => s.service === 'identitymanagement').reachable).toBe(false)
    const am = await call('list_endpoints', { service: 'assetmanagement', search: 'variables' })
    expect(am.endpoints.some((e: Any) => e.path === '/assets/{id}/variables' && e.allowed)).toBe(true)
    const r = await call('call_api', { service: 'assetmanagement', path: `/assets/${A('Machining Hall/CNC-07').assetId}/variables`, query: { size: 50 } })
    expect(r.data._embedded.variableDefinitions.map((v: Any) => v.name)).toContain('Spindle.temperature')
    await expect(call('call_api', { service: 'assetmanagement', path: '/assets/{id}' })).rejects.toThrow(/placeholders/)
    await expect(call('call_api', { service: 'assetmanagement', path: '/secret/admin' })).rejects.toThrow(/not a documented/)
    await expect(call('call_api', { service: 'identitymanagement', path: '/Users' })).rejects.toThrow(/not reachable/)
    await expect(call('call_api', { service: 'assetmanagement', path: '/assets', query: { evil: 1 } })).rejects.toThrow(/not a parameter/)
    await expect(call('call_api', { service: 'assetmanagement', path: '/../../etc' })).rejects.toThrow(/invalid path|not a documented/)
  })
  it('writes: refused with no write operations listed; only listed operations, and only documented ones, otherwise', async () => {
    await expect(call('call_api_write', { service: 'casemanagement', method: 'POST', path: '/cases', body: { title: 'x' } })).rejects.toThrow(/allows no changes/)
    const w = mk(S.base, { IH_WRITE_OPS: 'CreateWom' })
    await expect(w('call_api_write', { service: 'assetmanagement', method: 'DELETE', path: `/assets/${A('Machining Hall/CNC-07').assetId}` })).rejects.toThrow(/is not allowed for this connection\. Allowed: CreateWom/)
    await expect(w('call_api_write', { service: 'casemanagement', method: 'POST', path: '/cases', body: { title: 'x' } })).rejects.toThrow(/read-only|405/)   // reached Insights Hub (the simulator is read-only)
  })
  it('every request the connector sent in these tests was a documented GET with documented parameters', () => {
    expect(sent.length).toBeGreaterThan(50)
    for (const r of sent.filter(x => x.method === 'GET')) expect(() => checkRequest(r.service, r.version, 'GET', r.path, r.query)).not.toThrow()
  })
})

describe('roles, rate limits, scale', () => {
  it('a missing role is explained per service; the rest keeps working', async () => {
    const R = await startSim({ SIM_ROLES: 'assetmanagement,eventmanagement' })
    const c = mk(R.base)
    expect((await c('get_asset', { asset: 'CNC-01' })).name).toBe('CNC-01')
    await expect(c('get_history', { asset: 'CNC-01', aspect: 'Spindle', from: '-1h' })).rejects.toThrow(/not allowed to read.*roles/)
    expect((await c('search_events', { from: '2026-12-20', to: '2026-12-21' })).matching).toBeGreaterThan(0)
  }, 30000)
  it('5,000 extra assets: the name map is complete, search and paths stay fast', async () => {
    const B = await startSim({ SIM_EXTRA_ASSETS: '5000' })
    const c = mk(B.base, { IH_PAGE_SIZE: '500' })
    const t0 = Date.now()
    const info = await c('connection_info')
    expect(info.assets).toBe(M.ASSETS.length + 1 + 20 + 5000)
    expect(info.assets_complete).toBe(true)
    const s = await c('search_assets', { name: 'Sensor 04999' })
    expect(s.assets[0].path).toBe('Fleet/Fleet Area 20/Sensor 04999')
    expect((await c('get_asset', { asset: 'Sensor 04999' })).aspects[0].name).toBe('Energy')
    expect(Date.now() - t0).toBeLessThan(15000)
    const capped = mk(B.base, { IH_PAGE_SIZE: '500', IH_ASSET_SCAN_CAP: '1000' })
    const ci = await capped('connection_info')
    expect(ci.assets_complete).toBe(false)
    expect((await capped('get_asset', { asset: 'Sensor 04999' })).name).toBe('Sensor 04999')   // falls back to a server-side name search
  }, 60000)
})

// ---- the MCP bridge process -------------------------------------------------------------------------------------
async function startBridge(env: Record<string, string>) {
  const port = await freePort()
  const p = spawn(process.execPath, [path.join(DIR, 'ih-mcp.mjs')], { env: { PATH: process.env.PATH || '', PORT: String(port), MCP_TOKEN: 'mcp-token-0123456789abcdef', IH_CLIENT_ID: CID, IH_CLIENT_SECRET: CSEC, ...env } as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] }) as ChildProcess
  procs.push(p)
  let out = ''; p.stdout?.on('data', (d: Buffer) => { out += d }); p.stderr?.on('data', (d: Buffer) => { out += d })
  const exited = new Promise<number>(r => p.on('exit', c => r(c ?? 0)))
  const t0 = Date.now()
  while (!/MCP on/.test(out)) { if (p.exitCode != null || Date.now() - t0 > 10000) return { port, out: () => out, exited, rpc: null as never }; await new Promise(r => setTimeout(r, 50)) }
  const rpc = async (method: string, params: Any = {}, token = 'mcp-token-0123456789abcdef') => {
    const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    return { status: r.status, body: r.status === 200 ? await r.json() : await r.text() }
  }
  const tool = async (name: string, args: Any = {}) => { const r = await rpc('tools/call', { name, arguments: args }); const res = r.body.result; if (res.isError) throw new Error(res.content[0].text); return res.structuredContent }
  return { port, out: () => out, exited, rpc, tool }
}
describe('MCP bridge process', () => {
  let dir = '', fp = '', TLS: { base: string; port: number }
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ihsim-'))
    execSync(`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${dir}/k.pem -out ${dir}/c.pem -days 30 -subj "/CN=ih-sim" -addext "subjectAltName=IP:127.0.0.1" 2>/dev/null`)
    fp = execSync(`openssl x509 -in ${dir}/c.pem -noout -fingerprint -sha256`).toString().split('=')[1].replace(/[^0-9A-F]/gi, '')
    TLS = await startSim({ SIM_TLS_CERT: `${dir}/c.pem`, SIM_TLS_KEY: `${dir}/k.pem` })
  }, 30000)
  it('refuses callers without Mosaic\'s token; lists tools with read-only / destructive annotations; answers', async () => {
    const b = await startBridge({ IH_API_BASE: S.base, IH_ALLOW_HTTP: '1', IH_TOKEN_URL: `${S.base}/oauth/token` })
    expect((await b.rpc('tools/list', {}, 'wrong-token-0123456789')).status).toBe(401)
    const list = (await b.rpc('tools/list')).body.result.tools
    expect(list.find((t: Any) => t.name === 'call_api_write').annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false })
    expect(list.find((t: Any) => t.name === 'get_history').annotations).toMatchObject({ readOnlyHint: true })
    expect((await b.tool('search_assets', { name: 'conveyor drive' })).matches).toBe(3)
    const bad = await b.rpc('tools/call', { name: 'get_history', arguments: { asset: 'Press 4', aspect: 'Hydraulics', from: 'soon' } })
    expect(bad.body.result.isError).toBe(true)
    expect(b.out()).not.toContain(CSEC)
  }, 20000)
  it('new-style addresses (/<service>-<n>/v3) and app credentials work the same', async () => {
    const b = await startBridge({ IH_API_BASE: S.base, IH_ALLOW_HTTP: '1', IH_PATH_STYLE: 'xcelerator', IH_AUTH: 'app_credentials', IH_APP_NAME: 'mosaic', IH_APP_VERSION: '1.0.0', IH_HOST_TENANT: 'ugxdemo', IH_USER_TENANT: 'ugxdemo' })
    expect((await b.tool('get_asset', { asset: 'CNC-03' })).name).toBe('CNC-03')
    expect((await b.tool('connection_info')).path_style).toBe('xcelerator')
  }, 20000)
  it('renews an expired token and retries through rate limits (Retry-After honoured)', async () => {
    const R = await startSim({ SIM_TOKEN_TTL: '2', SIM_RATE: '4' })
    const b = await startBridge({ IH_API_BASE: R.base, IH_ALLOW_HTTP: '1', IH_TOKEN_URL: `${R.base}/oauth/token`, IH_RETRIES: '6', IH_CONCURRENCY: '4' })
    expect((await b.tool('get_connectivity', { details: true })).gateways).toBe(6)   // ~15 requests at 4/s → 429s, retried
    await new Promise(r => setTimeout(r, 2500))
    expect((await b.tool('get_asset', { asset: 'Press 4' })).name).toBe('Press 4')    // token expired meanwhile → renewed
    expect(b.out()).toMatch(/"status":429/)
  }, 60000)
  it('pinned TLS: works with the confirmed certificate, refuses to send anything to another', async () => {
    const ok = await startBridge({ IH_API_BASE: TLS.base, IH_TOKEN_URL: `${TLS.base}/oauth/token`, IH_CERT_SHA256: fp, IH_CA_PEM: fs.readFileSync(`${dir}/c.pem`, 'utf8') })
    expect((await ok.tool('get_asset', { asset: 'CNC-01' })).name).toBe('CNC-01')
    const bad = await startBridge({ IH_API_BASE: TLS.base, IH_TOKEN_URL: `${TLS.base}/oauth/token`, IH_CERT_SHA256: 'AA'.repeat(32), IH_CA_PEM: fs.readFileSync(`${dir}/c.pem`, 'utf8') })
    await expect(bad.tool('get_asset', { asset: 'CNC-01' })).rejects.toThrow(/CHANGED|certificate/)
    const untrusted = await startBridge({ IH_API_BASE: TLS.base, IH_TOKEN_URL: `${TLS.base}/oauth/token` })
    await expect(untrusted.tool('get_asset', { asset: 'CNC-01' })).rejects.toThrow(/not trusted|certificate/i)
  }, 30000)
  it('through an HTTPS proxy (CONNECT tunnel)', async () => {
    let tunnels = 0
    const proxy = http.createServer().on('connect', (req, sock, head) => { tunnels++; const [h, p] = String(req.url).split(':'); const up = net.connect(Number(p), h, () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.write(head); up.pipe(sock); sock.pipe(up) }); up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy()) })
    const pport = await new Promise<number>(r => proxy.listen(0, () => r((proxy.address() as net.AddressInfo).port)))
    try {
      const b = await startBridge({ IH_API_BASE: TLS.base, IH_TOKEN_URL: `${TLS.base}/oauth/token`, IH_CA_PEM: fs.readFileSync(`${dir}/c.pem`, 'utf8'), IH_HTTPS_PROXY: `http://127.0.0.1:${pport}` })
      expect((await b.tool('get_asset', { asset: 'CNC-02' })).name).toBe('CNC-02')
      expect(tunnels).toBeGreaterThan(0)
    } finally { proxy.close() }
  }, 30000)
  it('refuses to start without what it needs, or on plain http without the flag', async () => {
    for (const env of [{ IH_API_BASE: S.base, IH_TOKEN_URL: `${S.base}/oauth/token` }, { IH_API_BASE: 'https://x.example', IH_CLIENT_SECRET: '' }, { IH_API_BASE: 'https://x.example', IH_AUTH: 'kerberos' }]) {
      const b = await startBridge(env as Record<string, string>)
      expect(await b.exited).not.toBe(0)
    }
  }, 30000)
})

describe('setup checks', () => {
  const base = () => ({ IH_API_BASE: S.base, IH_ALLOW_HTTP: '1', IH_TOKEN_URL: `${S.base}/oauth/token`, IH_CLIENT_ID: CID, IH_CLIENT_SECRET: CSEC })
  it('pass on a correct connection; the record names the tenant and has no secret', async () => {
    const r = await runIhChecks(base())
    expect(r.ok).toBe(true)
    expect(r.steps.map(s => `${s.id}:${s.status}`)).toEqual(['address:pass', 'sign_in:pass', 'api_paths:pass', 'model:pass', 'services:pass', 'data:warn', 'least_privilege:pass', 'response_time:pass'])
    expect(r.steps.find(s => s.id === 'data')!.detail).toMatch(/6 gateway\(s\), 1 offline/)
    const md = ihReportMarkdown(r, { site: 'Chakan', by: 'qa@ugx.ai' })
    expect(md).toContain('Tenant: ugxdemo'); expect(md).not.toContain(CSEC)
  }, 30000)
  it('a wrong secret is explained', async () => {
    const r = await runIhChecks({ ...base(), IH_CLIENT_SECRET: 'nope' })
    expect(r.steps.find(s => s.id === 'sign_in')).toMatchObject({ status: 'fail' })
    expect(r.steps.find(s => s.id === 'sign_in')!.fix).toMatch(/secret is shown only once/)
  })
  it('the wrong address style is detected and the right one recommended', async () => {
    const r = await runIhChecks({ ...base(), IH_PATH_STYLE: 'xcelerator' })
    // the simulator answers both, so force a gateway that only has classic paths: wrap the request function
    expect(r.ok).toBe(true)
    const classicOnly = async (t: never, u: URL, o: Any = {}) => { if (/\/[a-z]+-\d+\/v\d/i.test(u.pathname)) return { status: 404, body: '{"message":"no route"}', ms: 1, headers: {} }; const { ihReq } = await import('./ih-check'); return ihReq(t, u, o) }
    const r2 = await runIhChecks({ ...base(), IH_PATH_STYLE: 'xcelerator' }, { req: classicOnly as never })
    expect(r2.steps.find(s => s.id === 'api_paths')).toMatchObject({ status: 'warn' })
    expect(r2.recommend).toMatchObject({ IH_PATH_STYLE: 'classic' })
    expect(r2.ok).toBe(true)
  }, 30000)
  it('private cloud on aggregates v3: detected and recommended', async () => {
    const P = await startSim({ SIM_PRIVATE: '1' })
    const r = await runIhChecks({ ...base(), IH_API_BASE: P.base, IH_TOKEN_URL: `${P.base}/oauth/token` })
    expect(r.ok).toBe(true)
    expect(r.recommend).toMatchObject({ IH_VERSIONS: 'iottsaggregates=v3' })
    expect(r.steps.find(s => s.id === 'services')!.detail).toMatch(/v3 only/)
  }, 30000)
  it('missing roles: required ones fail, optional ones are a Check naming the role', async () => {
    const R1 = await startSim({ SIM_ROLES: 'assetmanagement,iottimeseries' })
    const r1 = await runIhChecks({ ...base(), IH_API_BASE: R1.base, IH_TOKEN_URL: `${R1.base}/oauth/token` })
    expect(r1.ok).toBe(true)
    expect(r1.steps.find(s => s.id === 'services')).toMatchObject({ status: 'warn' })
    expect(r1.steps.find(s => s.id === 'services')!.fix).toMatch(/iottsaggregates, eventmanagement, agentmanagement, casemanagement, iotfile/)
    const R2 = await startSim({ SIM_ROLES: 'eventmanagement' })
    const r2 = await runIhChecks({ ...base(), IH_API_BASE: R2.base, IH_TOKEN_URL: `${R2.base}/oauth/token` })
    expect(r2.ok).toBe(false)
    expect(r2.steps.at(-1)).toMatchObject({ id: 'services', status: 'fail' })
  }, 30000)
  it('region + tenant fill the addresses; a private cloud needs its own', () => {
    expect(ihResolve({ IH_REGION: 'eu1', IH_TENANT: 'AcmeAuto' })).toMatchObject({ IH_API_BASE: 'https://gateway.eu1.mindsphere.io', IH_TOKEN_URL: 'https://acmeauto.piam.eu1.mindsphere.io/oauth/token' })
    expect(ihResolve({ IH_REGION: 'eu1', IH_TENANT: 'acme', IH_PATH_STYLE: 'xcelerator' }).IH_API_BASE).toBe('https://api.eu1.siemens.app')
    expect(ihTarget({ IH_REGION: 'eu2', IH_TENANT: 'x' }).base.origin).toBe('https://gateway.eu2.mindsphere.io')
    expect(() => ihTarget({ IH_REGION: 'private', IH_TENANT: 'x' })).toThrow(/private cloud's API gateway/)
    expect(ihTarget({ IH_REGION: 'private', IH_API_BASE: 'https://gw.plant.local', IH_TOKEN_URL: 'https://iam.plant.local/oauth/token' }).tokenUrl).toBe('https://iam.plant.local/oauth/token')
  })
  it('an untrusted private-cloud certificate must be given a CA or pinned before anything is sent', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ihchk-'))
    execSync(`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${dir}/k.pem -out ${dir}/c.pem -days 20 -subj "/CN=ih-private" -addext "subjectAltName=IP:127.0.0.1" 2>/dev/null`)
    const fp = execSync(`openssl x509 -in ${dir}/c.pem -noout -fingerprint -sha256`).toString().split('=')[1].replace(/[^0-9A-F]/gi, '')
    const T = await startSim({ SIM_TLS_CERT: `${dir}/c.pem`, SIM_TLS_KEY: `${dir}/k.pem` })
    const v = { IH_API_BASE: T.base, IH_TOKEN_URL: `${T.base}/oauth/token`, IH_CLIENT_ID: CID, IH_CLIENT_SECRET: CSEC }
    const r = await runIhChecks(v)
    expect(r.steps.find(s => s.id === 'certificate')).toMatchObject({ status: 'fail' })
    expect(r.steps.some(s => s.id === 'sign_in')).toBe(false)
    const ca = await runIhChecks({ ...v, IH_CA_PEM: fs.readFileSync(`${dir}/c.pem`, 'utf8') })
    expect(ca.ok).toBe(true)
    expect(ca.steps.find(s => s.id === 'cert_expiry')).toMatchObject({ status: 'warn' })     // 20 days left
    const pin = await runIhChecks({ ...v, IH_CERT_SHA256: fp, IH_CA_PEM: fs.readFileSync(`${dir}/c.pem`, 'utf8') })
    expect(pin.steps.find(s => s.id === 'certificate')!.detail).toMatch(/^Pinned/)
  }, 30000)
})

it('asset ids look like Siemens ids', () => { expect(M.ASSETS.every((a: Any) => ID32.test(a.assetId))).toBe(true) })
