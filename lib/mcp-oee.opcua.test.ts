// Raw history on the official OPC UA MCP server: HistoryRead is picked with a day window per call;
// a continuation point in the reply (server capped the call) splits the window, never a short series.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const TOOLS = JSON.parse(fs.readFileSync(path.join(__dirname, 'test-fixtures/opcua-official-mcp-tools.json'), 'utf8')) as Array<{ name: string; inputSchema?: unknown }>
const READ = new Set(['Browse', 'BrowseAll', 'ReadValues', 'HistoryRead', 'history_read_raw', 'history_read_processed', 'history_capabilities', 'history_next'])
const calls: Array<{ start: string; end: string; nodes: string[] }> = []
let capAbove = Infinity   // the fake server returns a continuation point when a call would exceed this many values per node

vi.mock('./db', () => ({ getDb: () => async () => [] }))
vi.mock('./mcp-gateway', () => ({
  refreshTools: async () => ({
    tools: TOOLS.map(t => ({ name: t.name, input_schema: t.inputSchema })),
    snapshot: Object.fromEntries(TOOLS.map(t => [t.name, { cls: READ.has(t.name) ? 'read' : 'write', input_schema: t.inputSchema }])),
    policy: Object.fromEntries(TOOLS.map(t => [t.name, READ.has(t.name) ? 'allow' : 'block'])),
  }),
  partialInfo: () => null,
  callMcpTool: async (_id: string, tool: string, a: { nodeIds: string[]; startTime: string; endTime: string; maxValues: number }) => {
    expect(tool).toBe('HistoryRead')
    expect(a.maxValues).toBe(0)
    calls.push({ start: a.startTime, end: a.endTime, nodes: a.nodeIds })
    const s = Date.parse(a.startTime), e = Date.parse(a.endTime)
    const n = Math.floor((e - s) / 60_000) + 1
    const results = a.nodeIds.map(nodeId => {
      const dv = []
      for (let t = s; t <= e && dv.length < Math.min(n, capAbove); t += 60_000) dv.push({ value: nodeId.endsWith('State') ? 'RUNNING' : (t - Date.parse('2026-11-01T00:00:00Z')) / 60_000, statusCode: 'Good', sourceTimestamp: new Date(t).toISOString().replace('Z', '0000Z') })
      return { nodeId, statusCode: 'Good', dataValues: dv, continuationPoint: n > capAbove ? 'AAEC' : null }
    })
    return { result: { responseHeader: { serviceResult: 'Good' }, results } }
  },
}))

describe('raw OPC UA history via HistoryRead', () => {
  beforeEach(async () => { calls.length = 0; capAbove = Infinity; (await import('./mcp-oee'))._resetChunkCache() })
  it('plans HistoryRead with a one-day window', async () => {
    const { planHistory } = await import('./mcp-oee')
    const p = await planHistory('c') as Record<string, unknown>
    expect(p.tool).toBe('HistoryRead')
    expect(p.nodesKey).toBe('nodeIds')
    expect(p.chunkMs).toBe(86_400_000)
  })
  it('reads three days in three calls, every minute once, all tags per call', async () => {
    const { planHistory, readHistory } = await import('./mcp-oee')
    const p = await planHistory('c') as never
    const from = Date.parse('2026-11-01T00:00:00Z'), to = from + 3 * 86_400_000
    const r = await readHistory('c', p, ['ns=1;s=M.PartCount', 'ns=1;s=M.State'], from, to) as Record<string, Array<{ t: number; v: unknown }>>
    expect(calls).toHaveLength(3)
    expect(calls[0].nodes).toHaveLength(2)
    const pc = r['ns=1;s=M.PartCount']
    expect(pc).toHaveLength(3 * 1440 + 1)
    expect(new Set(pc.map(x => x.t)).size).toBe(pc.length)
    expect(pc[pc.length - 1].v).toBe(3 * 1440)
    expect(r['ns=1;s=M.State'][0].v).toBe('RUNNING')
  })
  it('a capped reply (continuation point) splits the window instead of returning a short series', async () => {
    capAbove = 400
    const { planHistory, readHistory } = await import('./mcp-oee')
    const p = await planHistory('c') as never
    const from = Date.parse('2026-11-01T00:00:00Z'), to = from + 86_400_000
    const r = await readHistory('c', p, ['ns=1;s=M.PartCount'], from, to) as Record<string, Array<{ t: number }>>
    expect(r['ns=1;s=M.PartCount']).toHaveLength(1441)
    expect(calls.length).toBeGreaterThan(4)
  })
  it('a second read of the same period is served from the day cache; a sub-window reuses it too', async () => {
    const { planHistory, readHistory } = await import('./mcp-oee')
    const p = await planHistory('c') as never
    const from = Date.parse('2026-11-01T00:00:00Z'), to = from + 3 * 86_400_000
    await readHistory('c', p, ['ns=1;s=M.PartCount', 'ns=1;s=M.State'], from, to)
    expect(calls).toHaveLength(3)
    const r = await readHistory('c', p, ['ns=1;s=M.PartCount', 'ns=1;s=M.State'], from + 3_600_000, from + 30 * 3_600_000) as Record<string, Array<{ t: number }>>
    expect(calls).toHaveLength(3)
    expect(r['ns=1;s=M.PartCount']).toHaveLength(29 * 60 + 1)
  })
})
