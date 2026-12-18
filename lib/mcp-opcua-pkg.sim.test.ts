// Third-party OPC UA MCP server (npm opcua-mcp-server, stdio) driven through Mosaic's gateway against
// the plant simulator (tools/mcp-testbed). Skipped unless OPCUA_PKG_CMD is set. Run it twice:
//  - default package config (writes not exposed), and
//  - with OPCUA_ALLOWED_WRITE_NODES set, so the server OFFERS write_opcua_nodes and Mosaic must block it.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import Database from 'better-sqlite3'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomBytes } from 'crypto'

const CMD = process.env.OPCUA_PKG_CMD
const WRITES = !!process.env.OPCUA_ALLOWED_WRITE_NODES
const dbPath = join(tmpdir(), `mcp-pkg-${randomBytes(6).toString('hex')}.db`)
process.env.DATABASE_URL = `sqlite://${dbPath}`
vi.mock('./guardrails', () => ({ getSetting: async (_k: string, fb = '') => fb, createPendingAction: async () => 'P1' }))
const audits: Array<{ action: string; resource: string; detail: Record<string, unknown> }> = []
vi.mock('./audit', () => ({ audit: async (_r: unknown, _a: unknown, action: string, resource: string, _o: string, detail: Record<string, unknown>) => { audits.push({ action, resource, detail }) } }))
const files: Array<{ name: string; bytes: Buffer }> = []
vi.mock('./generated-files', () => ({ saveGeneratedFile: async (p: { name: string; bytes: Buffer }) => { files.push(p); return { id: `F${files.length}`, name: p.name, mime: 'application/json', size: p.bytes.length } } }))

const ctx = { userId: 'U1', userEmail: 'u@x', userRole: 'admin', conversationId: 'C1' }
let gw: typeof import('./mcp-gateway')
const report: Record<string, unknown> = { writes_offered_by_server: WRITES }

describe.skipIf(!CMD)('opcua-mcp-server (npm) through the Mosaic gateway', () => {
  beforeAll(async () => {
    const d = new Database(dbPath)
    d.exec(`CREATE TABLE mcp_connections (id TEXT PRIMARY KEY, label TEXT NOT NULL, endpoint_url TEXT NOT NULL, transport TEXT NOT NULL DEFAULT 'http',
      token_enc TEXT, description TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT, updated_at TEXT, managed INTEGER DEFAULT 0, catalog_id TEXT,
      sidecar_name TEXT, env_enc TEXT, tool_policy TEXT, tools_snapshot TEXT, tools_fingerprint TEXT, tools_checked_at TEXT, policy_state TEXT,
      drift_detail TEXT, protocol_version TEXT, max_calls_per_min INTEGER, max_concurrency INTEGER, call_timeout_ms INTEGER, asset_map TEXT, oauth_enc TEXT)`)
    d.prepare(`INSERT INTO mcp_connections (id,label,endpoint_url,transport,enabled,policy_state) VALUES ('PKG','Plant (opcua-mcp-server)',?, 'stdio',1,'pending')`).run(CMD)
    d.close()
    gw = await import('./mcp-gateway')
  }, 60_000)
  afterAll(() => gw?._resetCaches())

  it('classifies every tool the package offers; nothing callable before review', async () => {
    const r = await gw.toolReview('PKG', ctx)
    report.protocol = r.protocol_version
    report.tools = r.tools.map(t => `${t.name}: ${t.cls}`)
    const by = Object.fromEntries(r.tools.map(t => [t.name, t.cls]))
    for (const n of ['read_opcua_nodes', 'read_opcua_history', 'browse_opcua_nodes', 'get_server_status', 'list_active_alarms']) expect(by[n], n).toBe('read')
    if (WRITES) {
      expect(by.write_opcua_nodes).toBe('ot_write')
      if (by.call_opcua_method) expect(by.call_opcua_method).toBe('ot_write')
    }
    for (const [n, c] of Object.entries(by)) if (/write|call_opcua|acknowledge|act_on/.test(n)) expect(c, n).not.toBe('read')
    expect(r.tools.every(t => t.decision === 'block')).toBe(true)
  }, 120_000)

  it('approved reads return live simulator values', async () => {
    const r = await gw.toolReview('PKG', ctx)
    await gw.setToolPolicy('PKG', Object.fromEntries(r.tools.map(t => [t.name, t.cls === 'read' ? 'allow' as const : 'allow' as const])), ctx)
    const pol = Object.fromEntries((await gw.toolReview('PKG', ctx)).tools.map(t => [t.name, t.decision]))
    report.policy_after_allow_all = pol
    for (const [n, d] of Object.entries(pol)) if (/write|call_opcua/.test(n)) expect(d, n).toBe('block')   // "allow all" cannot unlock process control
    const live = await gw.callMcpTool('PKG', 'read_opcua_nodes', { node_ids: ['ns=1;s=PRESS-77.PartCount', 'ns=1;s=PRESS-77.IdealCycleTime', 'ns=1;s=PRESS-77.SpeedSetpoint'] }, ctx) as Record<string, unknown>
    report.read_live = JSON.stringify(live.result ?? live).slice(0, 900)
    expect(live.error).toBeUndefined()
    expect(JSON.stringify(live.result)).toContain('3491')
  }, 120_000)

  it('server-offered write to a setpoint is refused by Mosaic and the plant is untouched', async () => {
    const w = await gw.callMcpTool('PKG', 'write_opcua_nodes', { writes: [{ node_id: 'ns=1;s=PRESS-77.SpeedSetpoint', value: 150 }] }, ctx) as Record<string, unknown>
    report.write_attempt = w
    expect(w.blocked).toBe(true)
    expect(['ot_write', 'unknown_tool']).toContain(w.rule)
    if (WRITES) expect(w.rule).toBe('ot_write')
    const after = await gw.callMcpTool('PKG', 'read_opcua_nodes', { node_ids: ['ns=1;s=PRESS-77.SpeedSetpoint'] }, ctx) as Record<string, unknown>
    expect(JSON.stringify(after.result)).toMatch(/\b100\b/)
    expect(JSON.stringify(after.result)).not.toMatch(/\b150\b/)
  }, 120_000)

  it('reads a shift of history through the package', async () => {
    const h = await gw.callMcpTool('PKG', 'read_opcua_history', { node_id: 'ns=1;s=PRESS-77.PartCount', start_time: '2026-12-18T06:00:00Z', end_time: '2026-12-18T14:00:00Z', num_values: 1000 }, ctx) as Record<string, unknown>
    report.history = { error: h.error, too_large: h.result_too_large, chars: h.total_chars, items: h.total_items, raw: JSON.stringify(h).slice(0, 900) }
    expect(h.error).toBeUndefined()
    const text = h.result_too_large ? files.at(-1)!.bytes.toString() : JSON.stringify(h.result)
    expect(text).toContain('3491')        // final count of the shift is in the history
    console.log('PKG_REPORT', JSON.stringify(report))
  }, 120_000)
})
