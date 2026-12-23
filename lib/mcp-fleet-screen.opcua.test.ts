// screen_fleet_tags on the official OPC Foundation OPC UA MCP server: machines found by browsing the
// address space (Browse + BrowseAll, display-name paths), history read one node per call with
// history_read_processed and a standard aggregate NodeId; Bad-quality buckets dropped.
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const TOOLS = JSON.parse(fs.readFileSync(path.join(__dirname, 'test-fixtures/opcua-official-mcp-tools.json'), 'utf8')) as Array<{ name: string; inputSchema?: unknown }>
const ALLOWED = new Set(['Browse', 'BrowseAll', 'ReadValues', 'history_read_processed', 'history_read_raw', 'HistoryRead', 'history_capabilities'])
const DAY = 86_400_000, T0 = Date.parse('2026-12-01T00:00:00Z')
const MACHINES = ['PRESS-77', 'VMC-89', 'LATHE-12', 'CNC-04', 'DRY-01']   // DRY-01 has no history
const calls: Array<{ tool: string; args: Record<string, unknown> }> = []

vi.mock('./db', () => ({ getDb: () => async () => [{ asset_map: null }] }))
vi.mock('./generated-files', () => ({ saveGeneratedFile: async () => ({ id: 'F1' }) }))
vi.mock('./mcp-gateway', () => ({
  refreshTools: async () => ({
    tools: TOOLS.map(t => ({ name: t.name, input_schema: t.inputSchema })),
    snapshot: Object.fromEntries(TOOLS.map(t => [t.name, { cls: ALLOWED.has(t.name) ? 'read' : 'write', input_schema: t.inputSchema }])),
    policy: Object.fromEntries(TOOLS.map(t => [t.name, ALLOWED.has(t.name) ? 'allow' : 'block'])),
  }),
  connectionLimits: async () => ({ max_calls_per_min: 600, max_concurrency: 4, call_timeout_ms: 60000 }),
  partialInfo: () => null,
  callMcpTool: async (_id: string, tool: string, args: Record<string, unknown>) => {
    calls.push({ tool, args })
    if (tool === 'Browse') return { result: { references: [
      { nodeId: 'i=2253', displayName: 'Server', nodeClass: 'Object' },
      { nodeId: 'ns=1;i=1000', displayName: 'Plant', nodeClass: 'Object' },
    ] } }
    if (tool === 'BrowseAll') {
      expect(args.nodeId).toBe('ns=1;i=1000')
      const refs: Array<Record<string, unknown>> = []
      for (const m of MACHINES) {
        refs.push({ nodeId: `ns=1;s=${m}`, displayName: m, nodeClass: 'Object', parentNodeId: 'ns=1;i=1000', depth: 1 })
        for (const t of ['SpindleTemp', 'State', 'PartCount']) refs.push({ nodeId: `ns=1;s=${m}.${t}`, displayName: t, nodeClass: 'Variable', parentNodeId: `ns=1;s=${m}`, depth: 2 })
      }
      return { result: { startingNode: args.nodeId, totalReferences: refs.length, references: refs } }
    }
    if (tool === 'history_read_raw') return { result: { items: [], hasMore: false, complete: true } }
    if (tool === 'history_read_processed' && String(args.nodeId).includes('DRY-01')) return { error: 'The MCP tool reported an error: {"error":true,"statusCode":"BadHistoryOperationInvalid"}' }
    if (tool === 'history_read_processed') {
      expect(typeof args.nodeId).toBe('string')                       // one node per call
      expect(args.aggregateId).toBe('i=2342')                         // Average
      expect(args.processingIntervalMilliseconds).toBe(DAY)
      expect(args.sessionName).toBeUndefined()                         // the gateway injects it, not the screen
      const node = String(args.nodeId)
      const items = []
      for (let d = 0; d < 10; d++) {
        const v = node.startsWith('ns=1;s=VMC-89.') ? 55 + 2.5 * d : 40 + (d % 2) * 0.2
        items.push({ UaType: 11, Value: v, Status: d === 4 && node.includes('CNC-04') ? { Code: 2150891520, Symbol: 'BadNoData' } : { Code: 1, Symbol: 'Good' }, SourceTimestamp: new Date(T0 + d * DAY).toISOString() })
      }
      return { result: { items, hasMore: false, complete: true, cursor: null } }
    }
    return { error: `unexpected ${tool}` }
  },
}))

describe('fleet screen over the official OPC UA MCP server', () => {
  it('finds machines by display-name pattern and screens one tag with history_read_processed', async () => {
    const sc = await import('./mcp-fleet-screen')
    const r = await sc.screenFleetTags({ connection_id: 'opc1', tag: 'SpindleTemp', tag_pattern: 'Plant/*/SpindleTemp', from: new Date(T0).toISOString(), to: new Date(T0 + 10 * DAY).toISOString(), interval: 'day', budget_s: 60 }) as Record<string, any>
    expect(r.error).toBeUndefined()
    const s = r.screen
    expect(s.machines_matched).toBe(5)
    expect(s.screened).toBe(4)
    expect(s.no_data).toBe(1)
    expect(s.complete).toBe(true)
    expect(s.rising.machines.map((m: { asset: string }) => m.asset)).toEqual(['VMC-89'])
    expect(calls.filter(c => c.tool === 'history_read_processed')).toHaveLength(5)
    expect(calls.filter(c => c.tool === 'BrowseAll')).toHaveLength(1)
  })
  it('a leading ** crawls every plant folder under Objects (not Server)', async () => {
    calls.length = 0
    const sc = await import('./mcp-fleet-screen')
    const r = await sc.screenFleetTags({ connection_id: 'opc1', tag: 'SpindleTemp', tag_pattern: '**/SpindleTemp', from: new Date(T0).toISOString(), to: new Date(T0 + 10 * DAY).toISOString(), interval: 'day', budget_s: 60 }) as Record<string, any>
    expect(r.error).toBeUndefined()
    expect(r.screen.machines_matched).toBe(5)
    expect(calls.filter(c => c.tool === 'BrowseAll').map(c => c.args.nodeId)).toEqual(['ns=1;i=1000'])
  })
  it('maps aggregate names to OPC UA standard aggregate NodeIds', async () => {
    const { opcuaAggregateId } = await import('./mcp-fleet-screen')
    expect(opcuaAggregateId('SimpleAverage')).toBe('i=2342')
    expect(opcuaAggregateId('Maximum')).toBe('i=2347')
    expect(opcuaAggregateId('Minimum')).toBe('i=2346')
    expect(opcuaAggregateId('Count')).toBe('i=2352')
    expect(opcuaAggregateId('LastValue')).toBe('i=2358')
    expect(opcuaAggregateId('Median')).toBeNull()
  })
})
