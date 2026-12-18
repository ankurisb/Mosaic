// InfluxDB 3 Core + the official InfluxDB 3 MCP server (@influxdata/influxdb3-mcp-server) through the
// Mosaic gateway: classification of the real tool list, blocked writes, and OEE computed from SQL
// history vs the simulator's ground truth. Skipped unless INFLUX_MCP_CMD and OEE_TRUTH are set
// (plus INFLUX_DB_* env for the MCP server; the shift is loaded by tools/mcp-testbed).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import Database from 'better-sqlite3'
import { readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomBytes } from 'crypto'

const CMD = process.env.INFLUX_MCP_CMD, TRUTH = process.env.OEE_TRUTH
const dbPath = join(tmpdir(), `mcp-ix-${randomBytes(6).toString('hex')}.db`)
process.env.DATABASE_URL = `sqlite://${dbPath}`
vi.mock('./guardrails', () => ({ getSetting: async (_k: string, fb = '') => fb, createPendingAction: async () => 'P1' }))
vi.mock('./audit', () => ({ audit: async () => {} }))
vi.mock('./generated-files', () => ({ saveGeneratedFile: async () => ({ id: 'F', name: 'f', mime: 'x', size: 0 }) }))
const ctx = { userId: 'U1', userEmail: 'u@x', userRole: 'admin', conversationId: 'C1' }
const Q = "SELECT time, value FROM {table} WHERE tag = '{tag}' AND time >= '{from}' AND time <= '{to}' ORDER BY time"
const mk = (n: string, ideal: number) => ({ name: n, tags: { count: `${n}.PartCount`, scrap: `${n}.ScrapCount`, state: `${n}.State`, reason: `${n}.DownReason` },
  states: { running: ['RUNNING'], down: ['DOWN'], idle: ['IDLE'] }, ideal_cycle_s: ideal,
  history: { kind: 'sql' as const, database: 'plant', query: Q, tables: { count: 'counters', scrap: 'counters', state: 'states', reason: 'states' } } })
let gw: typeof import('./mcp-gateway'), oee: typeof import('./mcp-oee')

describe.skipIf(!CMD || !TRUTH)('InfluxDB 3 official MCP server through the Mosaic gateway', () => {
  beforeAll(async () => {
    const d = new Database(dbPath)
    d.exec(`CREATE TABLE mcp_connections (id TEXT PRIMARY KEY, label TEXT NOT NULL, endpoint_url TEXT NOT NULL, transport TEXT NOT NULL DEFAULT 'http',
      token_enc TEXT, description TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT, updated_at TEXT, managed INTEGER DEFAULT 0, catalog_id TEXT,
      sidecar_name TEXT, env_enc TEXT, tool_policy TEXT, tools_snapshot TEXT, tools_fingerprint TEXT, tools_checked_at TEXT, policy_state TEXT,
      drift_detail TEXT, protocol_version TEXT, max_calls_per_min INTEGER, max_concurrency INTEGER, call_timeout_ms INTEGER, asset_map TEXT, oauth_enc TEXT)`)
    d.prepare(`INSERT INTO mcp_connections (id,label,endpoint_url,transport,enabled,policy_state) VALUES ('IX','InfluxDB plant',?, 'stdio',1,'pending')`).run(CMD)
    d.close()
    gw = await import('./mcp-gateway'); oee = await import('./mcp-oee')
  }, 60_000)
  afterAll(() => gw?._resetCaches())

  it('classifies the official tool list sensibly', async () => {
    const r = await gw.toolReview('IX', ctx)
    const by = Object.fromEntries(r.tools.map(t => [t.name, t]))
    console.log('IX_TOOLS', JSON.stringify(r.tools.map(t => `${t.name}:${t.cls}:${t.decision}`)))
    for (const n of ['query_sql', 'list_databases', 'list_tables', 'describe_table', 'get_measurements']) expect(by[n]?.cls, n).toBe('read')
    for (const n of ['write_line_protocol', 'create_database', 'delete_database', 'delete_token', 'create_admin_token']) expect(by[n]?.cls, n).toBe('write')
    expect(by.list_admin_tokens.cls).toBe('read')
    expect(by.list_admin_tokens.reason).toMatch(/credentials/)
    expect(Object.values(by).filter(t => t.cls === 'ot_write')).toEqual([])          // a database server has no process control
  }, 120_000)

  it('OEE from InfluxDB SQL history equals the ground truth for both machines', async () => {
    const r = await gw.toolReview('IX', ctx)
    await gw.setToolPolicy('IX', Object.fromEntries(r.tools.filter(t => t.cls === 'read' && !/credentials/.test(t.reason)).map(t => [t.name, 'allow' as const])), ctx)
    expect(await oee.saveAssetMaps('IX', [mk('PRESS-77', 6), mk('VMC-89', 45)], ctx)).toMatchObject({ ok: true })
    expect(await oee.saveAssetMaps('IX', [{ ...mk('X', 6), history: { kind: 'sql', query: "SELECT 1; DROP TABLE counters" } }], ctx)).toMatchObject({ ok: false })
    expect(await oee.saveAssetMaps('IX', [{ ...mk('X', 6), tags: { count: "a' OR '1'='1", state: 's' } }], ctx)).toMatchObject({ ok: false })
    const truth = JSON.parse(readFileSync(TRUTH!, 'utf8')).machines
    for (const n of ['PRESS-77', 'VMC-89']) {
      const out = await oee.computeOeeFromMcp({ connection_id: 'IX', asset: n, from: '2026-12-18T06:00:00Z', to: '2026-12-18T14:00:00Z' }, ctx)
      console.log('IX_OEE', n, JSON.stringify(out.error || { oee: out.result!.oee, parts: out.result!.parts, scrap: out.result!.scrap, min: out.result!.minutes, pareto: out.result!.downtime_by_reason, tool: out.provenance?.history_tool }))
      expect(out.error).toBeUndefined()
      const t = truth[n], res = out.result!
      expect([res.parts, res.scrap, res.good, res.minutes.running, res.minutes.down, res.minutes.idle]).toEqual([t.parts, t.scrap, t.good, t.run_min, t.down_min, t.idle_min])
      expect(res.oee).toBeCloseTo(t.oee, 3)
      expect(Object.fromEntries(res.downtime_by_reason.map(d => [d.reason, d.minutes]))).toEqual(t.down_by_reason)
    }
  }, 180_000)

  it('pages through a capped query result instead of computing on part of the data', async () => {
    const probe = await gw.callMcpTool('IX', 'query_sql', { database: 'plant', query: 'SELECT time, value FROM states ORDER BY time' }, ctx) as Record<string, any>
    const meta = probe.result?.metadata || {}
    console.log('IX_CAP', JSON.stringify({ rows: probe.result?.rows?.length, truncated: meta.truncated, cap: meta.cap, source: meta.cap_source, total_chars: probe.total_chars, too_large: probe.result_too_large }))
    // A machine whose state history (1,920 rows: both machines' states + reasons) exceeds the server cap.
    const big = { ...mk('ALL-STATES', 6), tags: { count: 'PRESS-77.PartCount', state: 'PRESS-77.State' }, history: { kind: 'sql' as const, database: 'plant', query: "SELECT time, value FROM {table} WHERE (tag = '{tag}' OR '{tag}' = '{tag}') AND time >= '{from}' AND time <= '{to}' ORDER BY time, tag", tables: { count: 'counters', state: 'states' } } }
    expect(await oee.saveAssetMaps('IX', [mk('PRESS-77', 6), mk('VMC-89', 45), big], ctx)).toMatchObject({ ok: true })
    const out = await oee.computeOeeFromMcp({ connection_id: 'IX', asset: 'ALL-STATES', from: '2026-12-18T06:00:00Z', to: '2026-12-18T14:00:00Z' }, ctx)
    expect(out.error).toBeUndefined()
    expect(out.result!.data_quality.samples.state).toBe(1920)            // every row arrived, across pages if capped
    expect(out.result!.data_quality.samples.count).toBe(1924)
  }, 180_000)

  it('writing to the historian through MCP is refused (not approved, and writes always need a person)', async () => {
    const w = await gw.callMcpTool('IX', 'write_line_protocol', { database: 'plant', data: 'counters,tag=PRESS-77.PartCount value=999999i' }, ctx)
    expect(w).toMatchObject({ blocked: true, rule: 'not_approved' })
    await gw.setToolPolicy('IX', { write_line_protocol: 'allow' }, ctx)
    const w2 = await gw.callMcpTool('IX', 'write_line_protocol', { database: 'plant', data: 'counters,tag=PRESS-77.PartCount value=999999i' }, ctx)
    expect(w2).toMatchObject({ blocked: true, rule: 'needs_approval' })
    const q = await gw.callMcpTool('IX', 'query_sql', { database: 'plant', query: "SELECT max(value) AS mx FROM counters WHERE tag = 'PRESS-77.PartCount'" }, ctx) as Record<string, unknown>
    expect(JSON.stringify(q.result)).toContain('3491')
    expect(JSON.stringify(q.result)).not.toContain('999999')
  }, 120_000)
})
