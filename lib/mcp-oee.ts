// lib/mcp-oee.ts — OEE and downtime Pareto from raw MCP tags (OPC UA, Ignition, Litmus …), computed
// in code. The model only chooses the asset and the window; tag history is fetched through the MCP
// gateway (so every guardrail, rate limit and audit applies), and lib/oee.ts does the arithmetic.
//
// Asset maps (which tag is the counter, the state, the reason; which state values mean running/down;
// ideal cycle time) are saved per connection by an administrator, or passed inline for a one-off.

import { getDb } from './db'
import { callMcpTool, refreshTools, type McpCallCtx } from './mcp-gateway'
import { computeOee, computeOeeGrouped, extractSeries, type AssetMap, type GroupBy, type OeeResult, type Sample } from './oee'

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
  if (a.history) {
    const h = a.history
    if (h.kind !== 'sql' || !h.query) return { ok: false, error: `Asset "${a.name}": history must be { kind: "sql", query: "SELECT … {table} … {tag} … {from} … {to}" }.` }
    if (!/^\s*select\b/i.test(h.query) || /;\s*\S/.test(h.query) || /\b(insert|update|delete|drop|alter|create|grant|truncate)\b/i.test(h.query)) return { ok: false, error: `Asset "${a.name}": the history query must be a single SELECT.` }
    if (/\blimit\b|\boffset\b/i.test(h.query)) return { ok: false, error: `Asset "${a.name}": leave LIMIT/OFFSET out of the history query — Mosaic pages through results itself.` }
    if (!/order\s+by/i.test(h.query)) return { ok: false, error: `Asset "${a.name}": the history query must ORDER BY time.` }
    for (const k of ['{tag}', '{from}', '{to}']) if (!h.query.includes(k)) return { ok: false, error: `Asset "${a.name}": the history query must contain ${k}.` }
    const ident = /^[A-Za-z0-9_.\-]+$/
    for (const v of [h.database, ...Object.values(h.tables || {})]) if (v && !ident.test(v)) return { ok: false, error: `Asset "${a.name}": "${v}" is not a valid database/table name.` }
  }
  // Tag ids go into SQL only for SQL historians; there, quotes/semicolons/backslashes are refused.
  // OPC UA node ids legitimately contain ';' (ns=2;s=…), so the check applies only to SQL maps.
  if (a.history?.kind === 'sql') for (const v of Object.values(a.tags)) if (v && /['"\\;]/.test(String(v))) return { ok: false, error: `Asset "${a.name}": tag "${v}" contains characters not allowed in a SQL historian query (quotes, semicolons, backslashes).` }
  if (a.failure_reasons != null && (!Array.isArray(a.failure_reasons) || a.failure_reasons.some(x => typeof x !== 'string'))) return { ok: false, error: `Asset "${a.name}": failure_reasons must be a list of downtime reason names.` }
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
  if (plan.maxKey) base[plan.maxKey] = plan.maxValue === 100_000 ? 0 : plan.maxValue   // 0 = 'as many as allowed' on servers that cap
  const out: Record<string, Sample[]> = {}
  const call = async (args: Record<string, unknown>) => {
    const r = await callMcpTool(connectionId, plan.tool, args, ctx, { raw: true }) as Record<string, unknown>
    if (r.error) throw new Error(String(r.error))
    return r.result
  }
  try {
    // History tools cap how much one call returns (opcua-mcp-server: 5,000 values) and say so in a
    // `completeness` object with a `continuation` to merge into the next call. Follow it until the
    // range is complete — computing on the first page would silently understate the period.
    const readAll = async (args: Record<string, unknown>, nodeId?: string): Promise<Sample[]> => {
      const acc: Sample[] = []
      let a = { ...args }
      for (let page = 0; page < 500; page++) {
        const raw = await call(a)
        const got = extractSeries(raw, nodeId)
        const last = acc.length ? acc[acc.length - 1].t : -Infinity
        for (const x of got) if (x.t > last || (x.t === last && !acc.some(y => y.t === x.t && y.v === x.v))) acc.push(x)
        const { partialInfo } = await import('./mcp-gateway')
        const p = partialInfo(raw)
        if (!p) return acc
        if (!p.continuation || typeof p.continuation !== 'object') throw new Error(`the history tool returned a partial result (${p.reason || 'capped'}) with no way to continue; use a shorter window`)
        const next = { ...a, ...(p.continuation as Record<string, unknown>) }
        if (JSON.stringify(next) === JSON.stringify(a)) throw new Error('the history tool kept returning the same page')
        a = next
      }
      throw new Error('history too long to page through (over 500 pages); use a shorter window')
    }
    if (plan.nodesKey) {
      const raw = await call({ ...base, [plan.nodesKey]: nodes })
      const { partialInfo } = await import('./mcp-gateway')
      if (partialInfo(raw)) { for (const n of nodes) out[n] = await readAll({ ...base, [plan.nodesKey]: [n] }, n) }
      else for (const n of nodes) out[n] = extractSeries(raw, n)
    } else {
      for (const n of nodes) out[n] = await readAll({ ...base, [plan.nodeKey!]: n }, n)
    }
  } catch (e) { return { error: (e as Error).message } }
  return out
}

const DB_KEYS = ['database', 'db', 'bucket', 'schema']
const SQL_KEYS = ['query', 'q', 'sql', 'statement']

/** SQL historians: run the admin-defined SELECT per tag through an approved read-only query tool. */
async function readHistorySql(connectionId: string, m: AssetMap, fromMs: number, toMs: number, ctx?: McpCallCtx): Promise<Record<string, Sample[]> | { error: string; tool?: string }> {
  const h = m.history!
  const inv = await refreshTools(connectionId)
  const pick = (name: string) => {
    const snap = inv.snapshot[name]; if (!snap || snap.cls !== 'read' || inv.policy[name] !== 'allow') return null
    const props = ((snap.input_schema as { properties?: Record<string, unknown> })?.properties) || {}
    const sqlKey = SQL_KEYS.find(k => k in props); if (!sqlKey) return null
    return { name, sqlKey, dbKey: DB_KEYS.find(k => k in props) }
  }
  const tool = h.tool ? pick(h.tool) : inv.tools.map(t => pick(t.name)).find(x => x && /sql|query/i.test(x.name)) || null
  if (!tool) return { error: h.tool ? `The query tool "${h.tool}" is not approved as a read on this connection.` : 'No approved read-only SQL query tool on this connection.' }
  const out: Record<string, Sample[]> = {}
  for (const [role, tag] of Object.entries(m.tags) as Array<[string, string]>) {
    if (!tag) continue
    const table = h.tables?.[role as keyof NonNullable<typeof h.tables>] || ''
    const q = h.query.replace(/\{table\}/g, table).replace(/\{tag\}/g, tag)
      .replace(/\{from\}/g, new Date(fromMs).toISOString()).replace(/\{to\}/g, new Date(toMs).toISOString())
    // Query tools cap their rows (InfluxDB's MCP server marks a capped result "truncated"). Never
    // compute on a partial series: page with LIMIT/OFFSET until a page comes back complete.
    const series: Sample[] = []
    let pageSize = 0
    for (let page = 0; page < 200; page++) {
      const paged = pageSize ? `${q} LIMIT ${pageSize} OFFSET ${page * pageSize}` : q
      const args: Record<string, unknown> = { [tool.sqlKey]: paged }
      if (tool.dbKey && h.database) args[tool.dbKey] = h.database
      const r = await callMcpTool(connectionId, tool.name, args, ctx, { raw: true }) as Record<string, unknown>
      if (r.error) return { error: String(r.error), tool: tool.name }
      const rows = extractSeries(r.result, tag)
      const meta = ((r.result as { metadata?: Record<string, unknown> } | null)?.metadata) || {}
      const capped = meta.truncated === true || meta.completeness === 'capped'
      if (!pageSize) {
        if (!capped) { series.push(...rows); break }
        pageSize = Number(meta.cap) || rows.length            // first answer was capped: restart in pages of that size
        if (!pageSize) return { error: 'The query tool returned a capped result without saying how many rows it allows.', tool: tool.name }
        page = -1; continue
      }
      series.push(...rows)
      if (rows.length < pageSize) break
      if (page === 199) return { error: 'History too long to page through (over 200 pages); use a shorter window.', tool: tool.name }
    }
    out[tag] = series
  }
  return out
}

export interface OeeToolResult { result?: OeeResult; grouped?: ReturnType<typeof computeOeeGrouped>; provenance?: Record<string, unknown>; error?: string; available_assets?: string[] }

export async function computeOeeFromMcp(input: { connection_id: string; asset?: string; from: string; to: string; mapping?: unknown; group_by?: string; shifts?: unknown; utc_offset_min?: unknown; failure_reasons?: unknown }, ctx?: McpCallCtx): Promise<OeeToolResult> {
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
  const tagList = Object.entries(map.tags).filter(([, v]) => !!v) as Array<[string, string]>
  let plan: HistoryPlan | { error: string } | null = null
  let series: Record<string, Sample[]> | { error: string; tool?: string }
  if (map.history?.kind === 'sql') {
    series = await readHistorySql(input.connection_id, map, fromMs - LOOKBACK_MS, toMs, ctx)
  } else {
    plan = await planHistory(input.connection_id)
    if ('error' in plan) return { error: plan.error }
    series = await readHistory(input.connection_id, plan, tagList.map(([, v]) => v), fromMs - LOOKBACK_MS, toMs, ctx)
  }
  if ('error' in series) return { error: `Reading tag history failed: ${series.error}` }
  const by = Object.fromEntries(tagList.map(([k, v]) => [k, series[v] || []])) as Record<string, Sample[]>
  if (!by.count.length || !by.state.length) return { error: `No history returned for ${!by.count.length ? `the part counter (${map.tags.count})` : `the state tag (${map.tags.state})`}. Check the tag IDs and that the server keeps history for them.` }
  const sers = { count: by.count, scrap: by.scrap, good: by.good, state: by.state, reason: by.reason, energy: by.energy }
  const failureReasons = Array.isArray(input.failure_reasons) ? input.failure_reasons.map(String) : undefined
  let result: OeeToolResult['result'], grouped: OeeToolResult['grouped']
  if (input.group_by) {
    if (!['day', 'week', 'shift'].includes(input.group_by)) return { error: 'group_by must be "day", "week" or "shift".' }
    const off = input.utc_offset_min == null ? 0 : Number(input.utc_offset_min)
    if (!Number.isFinite(off) || Math.abs(off) > 14 * 60) return { error: 'utc_offset_min must be minutes east of UTC, e.g. 330 for IST.' }
    const shifts = Array.isArray(input.shifts) ? (input.shifts as Array<Record<string, unknown>>).map(x => ({ name: String(x.name || ''), start: String(x.start || ''), end: String(x.end || '') })) : undefined
    try { grouped = computeOeeGrouped(map, sers, input.from, input.to, { group_by: input.group_by as GroupBy, shifts, utc_offset_min: off, failure_reasons: failureReasons }) }
    catch (e) { return { error: e instanceof Error ? e.message : String(e) } }
  } else result = computeOee(map, sers, input.from, input.to, { failureReasons })
  return {
    ...(result ? { result } : { grouped }),
    provenance: { connection_id: input.connection_id, history_tool: plan && !('error' in plan) ? plan.tool : `${map.history?.tool || 'SQL query tool'} (SQL: ${map.history?.query})`, tags: map.tags, state_mapping: map.states, ideal_cycle_s: map.ideal_cycle_s, read_window: { from: new Date(fromMs - LOOKBACK_MS).toISOString(), to: new Date(toMs).toISOString() }, mapping_source: input.mapping ? 'inline (not saved)' : 'saved asset map', computed_by: 'Mosaic OEE engine (code), not the language model' },
  }
}
