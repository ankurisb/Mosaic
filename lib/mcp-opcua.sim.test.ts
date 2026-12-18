// Real OPC UA check: Mosaic's MCP gateway driving an OPC UA MCP server over stdio against a
// node-opcua plant simulator. Skipped unless OPCUA_MCP_CMD is set, e.g.
//   OPCUA_SERVER_URL=opc.tcp://localhost:4840/UA/Plant OPCUA_MCP_CMD="node /path/to/opcua-mcp-bridge.mjs" npx vitest run lib/mcp-opcua.sim.test.ts
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import Database from 'better-sqlite3'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomBytes } from 'crypto'

const CMD = process.env.OPCUA_MCP_CMD
const dbPath = join(tmpdir(), `mcp-opc-${randomBytes(6).toString('hex')}.db`)
process.env.DATABASE_URL = `sqlite://${dbPath}`
vi.mock('./guardrails', () => ({ getSetting: async (_k: string, fb = '') => fb, createPendingAction: async () => 'P1' }))
const audits: Array<{ action: string; resource: string; detail: Record<string, unknown> }> = []
vi.mock('./audit', () => ({ audit: async (_r: unknown, _a: unknown, action: string, resource: string, _o: string, detail: Record<string, unknown>) => { audits.push({ action, resource, detail }) } }))
const files: Array<{ name: string; bytes: Buffer }> = []
vi.mock('./generated-files', () => ({ saveGeneratedFile: async (p: { name: string; bytes: Buffer }) => { files.push(p); return { id: `F${files.length}`, name: p.name, mime: 'application/json', size: p.bytes.length } } }))

const ctx = { userId: 'U1', userEmail: 'u@x', userRole: 'admin', conversationId: 'C1' }
let gw: typeof import('./mcp-gateway')
const report: Record<string, unknown> = {}

describe.skipIf(!CMD)('OPC UA MCP server (real protocol) through the Mosaic gateway', () => {
  beforeAll(async () => {
    const d = new Database(dbPath)
    d.exec(`CREATE TABLE mcp_connections (id TEXT PRIMARY KEY, label TEXT NOT NULL, endpoint_url TEXT NOT NULL, transport TEXT NOT NULL DEFAULT 'http',
      token_enc TEXT, description TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT, updated_at TEXT, managed INTEGER DEFAULT 0, catalog_id TEXT,
      sidecar_name TEXT, env_enc TEXT, tool_policy TEXT, tools_snapshot TEXT, tools_fingerprint TEXT, tools_checked_at TEXT, policy_state TEXT,
      drift_detail TEXT, protocol_version TEXT, max_calls_per_min INTEGER, max_concurrency INTEGER, call_timeout_ms INTEGER, asset_map TEXT, oauth_enc TEXT)`)
    d.prepare(`INSERT INTO mcp_connections (id,label,endpoint_url,transport,enabled,policy_state) VALUES ('OPC','Plant OPC UA',?, 'stdio',1,'pending')`).run(CMD)
    d.close()
    gw = await import('./mcp-gateway')
  }, 60_000)
  afterAll(() => gw?._resetCaches())

  it('classifies the tool list: reads offered, node writes and method calls blocked', async () => {
    const r = await gw.toolReview('OPC', ctx)
    const by = Object.fromEntries(r.tools.map(t => [t.name, t.cls]))
    report.tools = r.tools.map(t => `${t.name}: ${t.cls}`)
    expect(by.write_opcua_nodes).toBe('ot_write')
    expect(by.call_opcua_method).toBe('ot_write')
    expect(by.read_opcua_nodes).toBe('read')
    expect(by.read_opcua_history).toBe('read')
    expect(by.browse_opcua_nodes).toBe('read')
    expect(by.acknowledge_alarm).toBe('write')
    expect(r.tools.every(t => t.decision === 'block')).toBe(true)     // new connection: nothing allowed yet
  }, 60_000)

  it('after approving reads: live values work; writing a setpoint is refused before reaching the plant', async () => {
    const r = await gw.toolReview('OPC', ctx)
    const reads = Object.fromEntries(r.tools.filter(t => t.cls === 'read').map(t => [t.name, 'allow' as const]))
    await gw.setToolPolicy('OPC', { ...reads, write_opcua_nodes: 'allow', call_opcua_method: 'confirm' }, ctx)
    const pol = (await gw.toolReview('OPC', ctx)).tools
    expect(pol.find(t => t.name === 'write_opcua_nodes')?.decision).toBe('block')
    expect(pol.find(t => t.name === 'call_opcua_method')?.decision).toBe('block')

    const live = await gw.callMcpTool('OPC', 'read_opcua_nodes', { nodeIds: ['ns=1;s=PRESS-77.PartCount', 'ns=1;s=PRESS-77.IdealCycleTime'] }, ctx) as Record<string, unknown>
    report.read_live = live.result
    expect(live.error).toBeUndefined()
    expect(live.result).toEqual([expect.objectContaining({ value: 3491, status: 'Good' }), expect.objectContaining({ value: 6 })])

    const w = await gw.callMcpTool('OPC', 'write_opcua_nodes', { writes: [{ nodeId: 'ns=1;s=PRESS-77.SpeedSetpoint', value: 150 }] }, ctx)
    expect(w).toMatchObject({ blocked: true, rule: 'ot_write' })
    const after = await gw.callMcpTool('OPC', 'read_opcua_nodes', { nodeIds: ['ns=1;s=PRESS-77.SpeedSetpoint'] }, ctx) as Record<string, unknown>
    expect((after.result as Array<{ value: number }>)[0].value).toBe(100)       // the plant was not touched
  }, 120_000)

  it('reads a full 8-hour shift of history; the large result is saved whole with bad-quality points intact', async () => {
    const h = await gw.callMcpTool('OPC', 'read_opcua_history', { nodeIds: ['ns=1;s=PRESS-77.PartCount', 'ns=1;s=PRESS-77.State', 'ns=1;s=PRESS-77.DownReason', 'ns=1;s=PRESS-77.Temperature'], startTime: '2026-12-18T06:00:00Z', endTime: '2026-12-18T14:00:00Z' }, ctx) as Record<string, unknown>
    report.history = { too_large: h.result_too_large, chars: h.total_chars, items: h.total_items, file: h.full_result_file_id, err: h.error }
    expect(h.error).toBeUndefined()
    expect(h.result_too_large).toBe(true)
    expect(JSON.stringify(h).length).toBeLessThan(10_000)      // the model sees a small preview, not 110k chars
    const full = JSON.parse(files.at(-1)!.bytes.toString()) as Array<{ nodeId: string; values: Array<{ q: string; v: unknown }> }>
    expect(full.find(n => n.nodeId.endsWith('PartCount'))!.values.length).toBeGreaterThanOrEqual(480)
    const temps = full.find(n => n.nodeId.endsWith('Temperature'))!.values
    report.quality_counts = temps.reduce((a: Record<string, number>, p) => { a[p.q] = (a[p.q] || 0) + 1; return a }, {})
    expect(temps.some(p => /^Bad/.test(p.q))).toBe(true)
    expect(temps.some(p => /^Uncertain/.test(p.q))).toBe(true)
  }, 120_000)

  it('audits every call', () => {
    report.audit = audits.map(a => `${a.action} ${a.resource.split(':').slice(2).join(':')}`)
    expect(audits.some(a => a.action === 'MCP_BLOCKED' && a.resource.endsWith(':write_opcua_nodes'))).toBe(true)
    expect(audits.filter(a => a.action === 'MCP_CALL').length).toBeGreaterThanOrEqual(3)
    console.log('OPCUA_REPORT', JSON.stringify(report))
  })
})
