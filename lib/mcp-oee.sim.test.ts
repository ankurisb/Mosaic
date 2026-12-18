// OEE from raw OPC UA tags vs the simulator's ground truth (tools/mcp-testbed/plant-sim.mjs → truth.json).
// Skipped unless OEE_MCP_CMD (stdio MCP server command) and OEE_TRUTH (path to truth.json) are set.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import Database from 'better-sqlite3'
import { readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomBytes } from 'crypto'

const CMD = process.env.OEE_MCP_CMD, TRUTH = process.env.OEE_TRUTH
const dbPath = join(tmpdir(), `mcp-oee-${randomBytes(6).toString('hex')}.db`)
process.env.DATABASE_URL = `sqlite://${dbPath}`
vi.mock('./guardrails', () => ({ getSetting: async (_k: string, fb = '') => fb, createPendingAction: async () => 'P1' }))
vi.mock('./audit', () => ({ audit: async () => {} }))
vi.mock('./generated-files', () => ({ saveGeneratedFile: async () => ({ id: 'F', name: 'f', mime: 'x', size: 0 }) }))

const ctx = { userId: 'U1', userEmail: 'u@x', userRole: 'admin', conversationId: 'C1' }
const maps = [
  { name: 'PRESS-77', tags: { count: 'ns=1;s=PRESS-77.PartCount', scrap: 'ns=1;s=PRESS-77.ScrapCount', state: 'ns=1;s=PRESS-77.State', reason: 'ns=1;s=PRESS-77.DownReason' }, states: { running: ['RUNNING'], down: ['DOWN'], idle: ['IDLE'] }, ideal_cycle_s: 6 },
  { name: 'VMC-89', tags: { count: 'ns=1;s=VMC-89.PartCount', scrap: 'ns=1;s=VMC-89.ScrapCount', state: 'ns=1;s=VMC-89.State', reason: 'ns=1;s=VMC-89.DownReason' }, states: { running: ['RUNNING'], down: ['DOWN'], idle: ['IDLE'] }, ideal_cycle_s: 45 },
]
let gw: typeof import('./mcp-gateway'), oee: typeof import('./mcp-oee')

describe.skipIf(!CMD || !TRUTH)('OEE from OPC UA tags matches ground truth', () => {
  beforeAll(async () => {
    const d = new Database(dbPath)
    d.exec(`CREATE TABLE mcp_connections (id TEXT PRIMARY KEY, label TEXT NOT NULL, endpoint_url TEXT NOT NULL, transport TEXT NOT NULL DEFAULT 'http',
      token_enc TEXT, description TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT, updated_at TEXT, managed INTEGER DEFAULT 0, catalog_id TEXT,
      sidecar_name TEXT, env_enc TEXT, tool_policy TEXT, tools_snapshot TEXT, tools_fingerprint TEXT, tools_checked_at TEXT, policy_state TEXT,
      drift_detail TEXT, protocol_version TEXT, max_calls_per_min INTEGER, max_concurrency INTEGER, call_timeout_ms INTEGER, asset_map TEXT, oauth_enc TEXT)`)
    d.prepare(`INSERT INTO mcp_connections (id,label,endpoint_url,transport,enabled,policy_state) VALUES ('OEE','Plant',?, 'stdio',1,'pending')`).run(CMD)
    d.close()
    gw = await import('./mcp-gateway'); oee = await import('./mcp-oee')
  }, 60_000)
  afterAll(() => gw?._resetCaches())

  it('refuses until the history tool is approved and an asset map exists', async () => {
    expect((await oee.computeOeeFromMcp({ connection_id: 'OEE', asset: 'PRESS-77', from: '2026-12-18T06:00:00Z', to: '2026-12-18T14:00:00Z' }, ctx)).error).toMatch(/No asset maps/)
    expect(await oee.saveAssetMaps('OEE', [{ ...maps[0], ideal_cycle_s: 0 }], ctx)).toMatchObject({ ok: false })
    expect(await oee.saveAssetMaps('OEE', maps, ctx)).toMatchObject({ ok: true })
    expect((await oee.computeOeeFromMcp({ connection_id: 'OEE', asset: 'PRESS-77', from: '2026-12-18T06:00:00Z', to: '2026-12-18T14:00:00Z' }, ctx)).error).toMatch(/not approved/)
    const r = await gw.toolReview('OEE', ctx)
    await gw.setToolPolicy('OEE', Object.fromEntries(r.tools.filter(t => t.cls === 'read').map(t => [t.name, 'allow' as const])), ctx)
  }, 120_000)

  for (const m of maps) {
    it(`${m.name}: OEE, A/P/Q, parts, scrap and downtime Pareto equal the truth`, async () => {
      const truth = JSON.parse(readFileSync(TRUTH!, 'utf8')).machines[m.name]
      const out = await oee.computeOeeFromMcp({ connection_id: 'OEE', asset: m.name, from: '2026-12-18T06:00:00Z', to: '2026-12-18T14:00:00Z' }, ctx)
      expect(out.error).toBeUndefined()
      const r = out.result!
      console.log('OEE_RESULT', m.name, JSON.stringify({ oee: r.oee, a: r.availability, p: r.performance, q: r.quality, parts: r.parts, scrap: r.scrap, minutes: r.minutes, pareto: r.downtime_by_reason, notes: r.data_quality.notes, tool: out.provenance?.history_tool }))
      expect(r.parts).toBe(truth.parts)
      expect(r.scrap).toBe(truth.scrap)
      expect(r.good).toBe(truth.good)
      expect(r.minutes.running).toBe(truth.run_min)
      expect(r.minutes.down).toBe(truth.down_min)
      expect(r.minutes.idle).toBe(truth.idle_min)
      expect(r.availability).toBeCloseTo(truth.availability, 4)
      expect(r.performance).toBeCloseTo(truth.performance, 4)
      expect(r.quality).toBeCloseTo(truth.quality, 4)
      expect(r.oee).toBeCloseTo(truth.oee, 3)
      const pareto = Object.fromEntries(r.downtime_by_reason.map(d => [d.reason, d.minutes]))
      expect(pareto).toEqual(truth.down_by_reason)
    }, 120_000)
  }
})
