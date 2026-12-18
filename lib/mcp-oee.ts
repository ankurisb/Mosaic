// lib/mcp-oee.ts — OEE and downtime Pareto from raw MCP tags (OPC UA, Ignition, Litmus …), computed
// in code. The model only chooses the asset and the window; tag history is fetched through the MCP
// gateway (so every guardrail, rate limit and audit applies), and lib/oee.ts does the arithmetic.
//
// Asset maps (which tag is the counter, the state, the reason; which state values mean running/down;
// ideal cycle time) are saved per connection by an administrator, or passed inline for a one-off.

import { getDb } from './db'
import { callMcpTool, refreshTools, type McpCallCtx } from './mcp-gateway'
import { computeOee, extractSeries, type AssetMap, type OeeResult, type Sample } from './oee'

const LOOKBACK_MS = 12 * 3_600_000      // read back far enough to know the state/counter in force at the window start

const NODE_KEYS = ['node_id', 'nodeId', 'node', 'tag', 'tag_name', 'tagPath', 'path', 'item', 'variable']
const NODES_KEYS = ['node_ids', 'nodeIds', 'nodes', 'tags', 'tag_names', 'paths', 'items']
const START_KEYS = ['start_time', 'startTime', 'start', 'from', 'begin', 'start_date']
const END_KEYS = ['end_time', 'endTime', 'end', 'to', 'until', 'end_date']
const MAX_KEYS = ['num_values', 'max_values', 'maxValues', 'limit', 'max_points', 'count', 'returnSize']

export function validateAssetMap(m: unknown): { ok: true; map: AssetMap } | { ok: false; error: string } {
  const a = m as AssetMap
  if (!a || typeof a !== 'object') return { ok: false, error: 'Asset map must be an object.' }
  if (!a.name) return { ok: false, error: 'Asset map needs a name.' }
  if (!a.tags?.count || !a.tags?.state) return { ok: false, error: `Asset "${a.name}": tags.count and tags.state are required.` }
  if (!a.states?.running?.length) return { ok: false, error: `Asset "${a.name}": states.running must list the state value(s) that mean the machine is running.` }
  if (!(Number(a.ideal_cycle_s) > 0)) return { ok: false, error: `Asset "${a.name}": ideal_cycle_s must be a positive number (seconds per part).` }
  return { ok: true, map: { ...a, ideal_cycle_s: Number(a.ideal_cycle_s) } }
}

export async function getAssetMaps(connectionId: string): Promise<AssetMap[]> {
  const rows = await getDb()`SELECT asset_map FROM mcp_connections WHERE id=${connectionId}` as Array<{ asset_map: unknown }>
  const v = rows[0]?.asset_map
  if (!v) return []
  try { const a = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(a) ? a as AssetMap[] : [] } catch { return [] }
}

export async function saveAssetMaps(connectionId: string, maps: unknown[], ctx: McpCallCtx): Promise<{ ok: boolean; error?: string }> {
  const out: AssetMap[] = []
  for (const m of maps) { const v = validateAssetMap(m); if (v.ok === false) return { ok: false, error: v.error }; out.push(v.map) }
  await getDb()`UPDATE mcp_connections SET asset_map=${JSON.stringify(out)}, updated_at=${new Date().toISOString()} WHERE id=${connectionId}`
  try { const { audit } = await import('./audit'); await audit(null, { id: ctx.userId, email: ctx.userEmail, role: ctx.userRole }, 'MCP_POLICY_UPDATE', `mcp:${connectionId}`, 'success', { asset_map: out.map(a => a.name) }) } catch { /* best-effort */ }
  return { ok: true }
}

interface HistoryPlan { tool: string; nodeKey?: string; nodesKey?: string; startKey: string; endKey: string; maxKey?: string; maxValue?: number }

/** Find an approved history-reading tool and how to call it, from its input schema. */
export async function planHistory(connectionId: string): Promise<HistoryPlan | { error: string }> {
  const inv = await refreshTools(connectionId)
  const cands = inv.tools.filter(t => /hist|trend|timeseries|time_series|archive/i.test(t.name) && !/event|alarm/i.test(t.name))
  for (const t of cands) {
    const snap = inv.snapshot[t.name]
    if (snap?.cls !== 'read' || inv.policy[t.name] !== 'allow') continue
    const props = ((t.input_schema as { properties?: Record<string, { maximum?: number }> })?.properties) || {}
    const has = (ks: string[]) => ks.find(k => k in props)
    const startKey = has(START_KEYS), endKey = has(END_KEYS)
    const nodeKey = has(NODE_KEYS), nodesKey = has(NODES_KEYS)
    if (!startKey || !endKey || !(nodeKey || nodesKey)) continue
    const maxKey = has(MAX_KEYS)
    return { tool: t.name, nodeKey, nodesKey: nodeKey ? undefined : nodesKey, startKey, endKey, maxKey, maxValue: maxKey ? (props[maxKey].maximum ?? 100_000) : undefined }
  }
  const blocked = cands.filter(t => inv.policy[t.name] !== 'allow').map(t => t.name)
  return { error: blocked.length
    ? `This server's history tool (${blocked.join(', ')}) is not approved. An administrator can allow it under Settings → Data sources → MCP servers → Tool access.`
    : 'This MCP server has no history tool Mosaic can use (needs a node/tag and a start and end time).' }
}

async function readHistory(connectionId: string, plan: HistoryPlan, nodes: string[], fromMs: number, toMs: number, ctx?: McpCallCtx): Promise<Record<string, Sample[]> | { error: string }> {
  const base: Record<string, unknown> = { [plan.startKey]: new Date(fromMs).toISOString(), [plan.endKey]: new Date(toMs).toISOString() }
  if (plan.maxKey) base[plan.maxKey] = plan.maxValue
  const out: Record<string, Sample[]> = {}
  const call = async (args: Record<string, unknown>) => {
    const r = await callMcpTool(connectionId, plan.tool, args, ctx, { raw: true }) as Record<string, unknown>
    if (r.error) throw new Error(String(r.error))
    return r.result
  }
  try {
    if (plan.nodesKey) {
      const raw = await call({ ...base, [plan.nodesKey]: nodes })
      for (const n of nodes) out[n] = extractSeries(raw, n)
    } else {
      for (const n of nodes) out[n] = extractSeries(await call({ ...base, [plan.nodeKey!]: n }), n)
    }
  } catch (e) { return { error: (e as Error).message } }
  return out
}

export interface OeeToolResult { result?: OeeResult; provenance?: Record<string, unknown>; error?: string; available_assets?: string[] }

export async function computeOeeFromMcp(input: { connection_id: string; asset?: string; from: string; to: string; mapping?: unknown }, ctx?: McpCallCtx): Promise<OeeToolResult> {
  const fromMs = Date.parse(input.from), toMs = Date.parse(input.to)
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return { error: 'from and to must be ISO date-times with from before to.' }
  if (toMs - fromMs > 31 * 86_400_000) return { error: 'The window is longer than 31 days; split it into shorter periods.' }
  let map: AssetMap | undefined
  if (input.mapping) {
    const v = validateAssetMap(input.mapping)
    if (v.ok === false) return { error: v.error }
    map = v.map
  } else {
    const maps = await getAssetMaps(input.connection_id)
    map = maps.find(m => m.name.toLowerCase() === String(input.asset || '').toLowerCase())
    if (!map) return { error: maps.length ? `No asset map for "${input.asset}".` : 'No asset maps are saved for this connection. An administrator can add them (which tag is the part counter, the machine state, the downtime reason, and the ideal cycle time).', available_assets: maps.map(m => m.name) }
  }
  const plan = await planHistory(input.connection_id)
  if ('error' in plan) return { error: plan.error }
  const tagList = Object.entries(map.tags).filter(([, v]) => !!v) as Array<[string, string]>
  const series = await readHistory(input.connection_id, plan, tagList.map(([, v]) => v), fromMs - LOOKBACK_MS, toMs, ctx)
  if ('error' in series) return { error: `Reading tag history failed: ${series.error}` }
  const by = Object.fromEntries(tagList.map(([k, v]) => [k, series[v] || []])) as Record<string, Sample[]>
  if (!by.count.length || !by.state.length) return { error: `No history returned for ${!by.count.length ? `the part counter (${map.tags.count})` : `the state tag (${map.tags.state})`}. Check the tag IDs and that the server keeps history for them.` }
  const result = computeOee(map, { count: by.count, scrap: by.scrap, good: by.good, state: by.state, reason: by.reason }, input.from, input.to)
  return {
    result,
    provenance: { connection_id: input.connection_id, history_tool: plan.tool, tags: map.tags, state_mapping: map.states, ideal_cycle_s: map.ideal_cycle_s, read_window: { from: new Date(fromMs - LOOKBACK_MS).toISOString(), to: new Date(toMs).toISOString() }, mapping_source: input.mapping ? 'inline (not saved)' : 'saved asset map', computed_by: 'Mosaic OEE engine (code), not the language model' },
  }
}
