// 30-day scenario (tools/mcp-testbed/month-sim.mjs) through the npm opcua-mcp-server, whose history
// reads are capped at 5,000 values per call: partial results must be flagged, and OEE over the
// month must follow continuations to the exact ground truth (incl. a counter reset, a 3-hour Bad
// quality outage and Sunday planned stops). Skipped unless MONTH_MCP_CMD and MONTH_TRUTH are set.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import Database from 'better-sqlite3'
import { readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomBytes } from 'crypto'

const CMD = process.env.MONTH_MCP_CMD, TRUTH = process.env.MONTH_TRUTH
const dbPath = join(tmpdir(), `mcp-month-${randomBytes(6).toString('hex')}.db`)
process.env.DATABASE_URL = `sqlite://${dbPath}`
vi.mock('./guardrails', () => ({ getSetting: async (_k: string, fb = '') => fb, createPendingAction: async () => 'P1' }))
vi.mock('./audit', () => ({ audit: async () => {} }))
const store = new Map<string, { name: string; bytes: Buffer }>()
vi.mock('./generated-files', () => ({
  saveGeneratedFile: async (p: { name: string; bytes: Buffer }) => { const id = `F${store.size + 1}`; store.set(id, p); return { id, name: p.name, mime: 'x', size: p.bytes.length } },
  getGeneratedFileForUser: async (id: string) => store.has(id) ? { id, name: store.get(id)!.name } : null,
  readGeneratedFileBytes: async (row: { id: string }) => store.get(row.id)!.bytes,
}))
const ctx = { userId: 'U1', userEmail: 'u@x', userRole: 'admin', conversationId: 'C1' }
const mk = (n: string, ideal: number) => ({ name: n, tags: { count: `ns=1;s=${n}.PartCount`, scrap: `ns=1;s=${n}.ScrapCount`, state: `ns=1;s=${n}.State`, reason: `ns=1;s=${n}.DownReason`, energy: `ns=1;s=${n}.Energy_kWh` },
  states: { running: ['RUNNING'], down: ['DOWN'], idle: ['IDLE'], planned_stop: ['PLANNED_STOP'] }, ideal_cycle_s: ideal })
let gw: typeof import('./mcp-gateway'), oee: typeof import('./mcp-oee')

describe.skipIf(!CMD || !TRUTH)('Month of data through a capped OPC UA history server', () => {
  beforeAll(async () => {
    const d = new Database(dbPath)
    d.exec(`CREATE TABLE mcp_connections (id TEXT PRIMARY KEY, label TEXT NOT NULL, endpoint_url TEXT NOT NULL, transport TEXT NOT NULL DEFAULT 'http',
      token_enc TEXT, description TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT, updated_at TEXT, managed INTEGER DEFAULT 0, catalog_id TEXT,
      sidecar_name TEXT, env_enc TEXT, tool_policy TEXT, tools_snapshot TEXT, tools_fingerprint TEXT, tools_checked_at TEXT, policy_state TEXT,
      drift_detail TEXT, protocol_version TEXT, max_calls_per_min INTEGER, max_concurrency INTEGER, call_timeout_ms INTEGER, asset_map TEXT, oauth_enc TEXT)`)
    d.prepare(`INSERT INTO mcp_connections (id,label,endpoint_url,transport,enabled,max_calls_per_min) VALUES ('MO','Plant month',?, 'stdio',1,600)`).run(CMD)
    d.close()
    gw = await import('./mcp-gateway'); oee = await import('./mcp-oee')
  }, 60_000)
  afterAll(() => gw?._resetCaches())

  it('a capped raw read is flagged INCOMPLETE at the top of the result, with how to continue', async () => {
    const r = await gw.callMcpTool('MO', 'read_opcua_history', { node_id: 'ns=1;s=PRESS-77.PartCount', start_time: '2026-11-18T00:00:00Z', end_time: '2026-12-18T00:00:00Z', num_values: 0 }, ctx) as Record<string, any>
    expect(r.incomplete_result).toMatchObject({ returned: 5000, limit: 5000 })
    expect(r.incomplete_result.warning).toMatch(/^INCOMPLETE/)
    expect(JSON.stringify(r.incomplete_result.continuation)).toContain('start_time')
  }, 120_000)

  it('month OEE for all three machines equals the truth (43,200 minutes each, paged 5,000 at a time)', async () => {
    expect(await oee.saveAssetMaps('MO', [mk('PRESS-77', 6), mk('VMC-89', 45), mk('LATHE-12', 30)], ctx)).toMatchObject({ ok: true })
    const truth = JSON.parse(readFileSync(TRUTH!, 'utf8')).machines
    for (const n of ['PRESS-77', 'VMC-89', 'LATHE-12']) {
      const t0 = Date.now()
      const out = await oee.computeOeeFromMcp({ connection_id: 'MO', asset: n, from: '2026-11-18T00:00:00Z', to: '2026-12-18T00:00:00Z' }, ctx)
      const r = out.result!, t = truth[n].month
      console.log('MONTH_OEE', n, Date.now() - t0, 'ms', JSON.stringify(out.error || { oee: r.oee, t_oee: t.oee, parts: r.parts, t_parts: t.parts, min: r.minutes, resets: r.data_quality.counter_resets, excluded: r.data_quality.excluded_bad_or_uncertain, notes: r.data_quality.notes }))
      expect(out.error).toBeUndefined()
      expect([r.parts, r.scrap, r.minutes.running, r.minutes.down, r.minutes.idle, r.minutes.planned_stop]).toEqual([t.parts, t.scrap, t.run_min, t.down_min, t.idle_min, t.planned_stop_min])
      expect(r.oee).toBeCloseTo(t.oee, 3)
    }
  }, 600_000)

  it('one grouped call answers shift, daily, reliability and energy questions exactly', async () => {
    const truth = JSON.parse(readFileSync(TRUTH!, 'utf8')).machines
    const W = { connection_id: 'MO', from: '2026-11-18T00:00:00Z', to: '2026-12-18T00:00:00Z' }
    const shifts = [{ name: 'A', start: '06:00', end: '14:00' }, { name: 'B', start: '14:00', end: '22:00' }, { name: 'C', start: '22:00', end: '06:00' }]
    const t0 = Date.now()
    const s = await oee.computeOeeFromMcp({ ...W, asset: 'PRESS-77', group_by: 'shift', shifts, failure_reasons: truth['PRESS-77'].failure_reasons }, ctx)
    console.log('GROUPED shift ms', Date.now() - t0, 'chars', JSON.stringify(s).length)
    expect(s.error).toBeUndefined()
    for (const sh of s.grouped!.by_shift!) {
      const t = truth['PRESS-77'].byShift[sh.key]
      expect([sh.parts, sh.scrap, sh.run_min, sh.down_min]).toEqual([t.parts, t.scrap, t.run_min, t.down_min])
      expect(sh.oee).toBeCloseTo(t.oee, 3)
    }
    const rel = s.grouped!.total.reliability
    console.log('REL PRESS', JSON.stringify(rel), 'energy', JSON.stringify(s.grouped!.total.energy))
    expect([rel.failures, rel.mtbf_min, rel.mttr_min]).toEqual([truth['PRESS-77'].failures, truth['PRESS-77'].mtbf_min, truth['PRESS-77'].mttr_min])
    expect(s.grouped!.total.energy!.kwh_per_good_part).toBeCloseTo(truth['PRESS-77'].month.kwh_per_good_part, 3)
    for (const n of ['VMC-89', 'LATHE-12']) {
      const d = await oee.computeOeeFromMcp({ ...W, asset: n, group_by: 'day', failure_reasons: truth[n].failure_reasons }, ctx)
      expect(d.error).toBeUndefined()
      expect(d.grouped!.groups).toHaveLength(30)
      for (const g of d.grouped!.groups) expect(g.oee!).toBeCloseTo(truth[n].daily[g.key].oee, 3)
      const r = d.grouped!.total.reliability
      console.log('REL', n, JSON.stringify(r))
      expect([r.failures, r.mtbf_min, r.mttr_min]).toEqual([truth[n].failures, truth[n].mtbf_min, truth[n].mttr_min])
    }
  }, 600_000)

  it('weekly Cpk straight from the saved history file — no values pass through the model', async () => {
    const truth = JSON.parse(readFileSync(TRUTH!, 'utf8')).machines['VMC-89'].cpk_weekly
    const r = await gw.callMcpTool('MO', 'read_opcua_history', { node_id: 'ns=1;s=VMC-89.BoreDiameter', start_time: '2026-11-18T00:00:00Z', end_time: '2026-12-18T00:00:00Z', num_values: 5000 }, ctx) as Record<string, any>
    const fid = r.full_result_file_id || r.data_file_id
    expect(fid).toBeTruthy()
    const { runTool } = await import('./tools')
    for (const w of truth) {
      const to = new Date(Date.parse(w.to) + 86_400_000).toISOString()
      const s = await runTool('run_statistical_analysis', { analysis_type: 'process_capability', data_file_id: fid, from: `${w.from}T00:00:00Z`, to, params: { lsl: 12.0, usl: 12.018 } }, ctx as never) as Record<string, any>
      console.log('CPK', w.from, JSON.stringify(s).slice(0, 300))
      expect(s.input.used).toBe(w.n)
      expect(Number(s.cpk ?? s.Cpk ?? s.result?.cpk)).toBeCloseTo(w.cpk, 2)
    }
  }, 300_000)
})
