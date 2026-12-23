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

export interface HistoryPlan { tool: string; nodeKey?: string; nodesKey?: string; startKey: string; endKey: string; maxKey?: string; maxValue?: number; /** the list argument's declared maxItems: how many tags one call may carry (fleet batching) */ maxNodes?: number
  /** read the range in windows of this many ms (OPC UA HistoryRead: one call cannot follow a server continuation point) */ chunkMs?: number
  /** single-node raw tool used to check a window was not cut short: anything after the last value read means it was */ verifyTool?: string }

/** Find an approved history-reading tool and how to call it, from its input schema. */
export async function planHistory(connectionId: string): Promise<HistoryPlan | { error: string }> {
  const inv = await refreshTools(connectionId)
  // Raw history only: an aggregated tool (buckets) also takes tags + start/end, so rank those last —
  // otherwise tool order alone could make OEE or the quality screen read averages instead of samples.
  const aggregated = (t: { name: string; input_schema?: unknown }) => /agg|summar|bucket/i.test(t.name) ||
    Object.keys(((t.input_schema as { properties?: Record<string, unknown> })?.properties) || {}).some(k => /^(interval|aggregation|agg|bucket)/i.test(k))
  const cands = inv.tools.filter(t => /hist|trend|timeseries|time_series|archive/i.test(t.name) && !/event|alarm/i.test(t.name))
    .sort((a, b) => Number(aggregated(a)) - Number(aggregated(b)))
  for (const t of cands) {
    const snap = inv.snapshot[t.name]
    if (snap?.cls !== 'read' || inv.policy[t.name] !== 'allow') continue
    const props = ((t.input_schema as { properties?: Record<string, { maximum?: number; maxItems?: number }> })?.properties) || {}
    const has = (ks: string[]) => ks.find(k => k in props)
    const startKey = has(START_KEYS), endKey = has(END_KEYS)
    const nodeKey = has(NODE_KEYS), nodesKey = has(NODES_KEYS)
    if (!startKey || !endKey || !(nodeKey || nodesKey)) continue
    const maxKey = has(MAX_KEYS)
    const listKey = nodeKey ? undefined : nodesKey
    const maxNodes = listKey && Number.isInteger(props[listKey].maxItems) && props[listKey].maxItems! > 0 ? props[listKey].maxItems : undefined
    // The official OPC UA MCP server's HistoryRead reads a day at a time but DROPS the server's continuation
    // point from its reply (verified against the OPC Foundation's Historical Access reference server): a
    // historian that caps values per call would return a short series with no sign of it. So each window is
    // checked with history_read_raw for anything after the last value read; if there is, it is split and re-read.
    const uaHistoryRead = t.name === 'HistoryRead' && listKey === 'nodeIds' && maxKey === 'maxValues'
    const rawT = uaHistoryRead ? inv.tools.find(x => x.name === 'history_read_raw') : undefined
    const verify = rawT && inv.snapshot[rawT.name]?.cls === 'read' && inv.policy[rawT.name] === 'allow' ? rawT.name : undefined
    return { tool: t.name, nodeKey, nodesKey: listKey, startKey, endKey, maxKey, maxValue: maxKey ? (props[maxKey].maximum ?? 100_000) : undefined, maxNodes, ...(uaHistoryRead ? { chunkMs: 86_400_000, ...(verify ? { verifyTool: verify } : {}) } : {}) }
  }
  const blocked = cands.filter(t => inv.policy[t.name] !== 'allow').map(t => t.name)
  return { error: blocked.length
    ? `This server's history tool (${blocked.join(', ')}) is not approved. An administrator can allow it under Settings → Data sources → MCP servers → Tool access.`
    : 'This MCP server has no history tool Mosaic can use (needs a node/tag and a start and end time).' }
}

/** Batch callers (fleet OEE) pace themselves under the connection's rate cap instead of failing on it. */
export interface ReadOpts { rateWaitMs?: number; /** fleet mode passes the saved map it already resolved */ map?: AssetMap
  /** fleet mode read this machine's tags in a batch with other machines: compute from these */ series?: Record<string, Sample[]>; plan?: HistoryPlan }

/** Append the samples of a new page that are not already in acc (pages may overlap at the boundary). */
function appendNew(acc: Sample[], got: Sample[]) {
  const last = acc.length ? acc[acc.length - 1].t : -Infinity
  for (const x of got) if (x.t > last || (x.t === last && !acc.some(y => y.t === x.t && y.v === x.v))) acc.push(x)
}

// Raw-history windows already read (OPC UA HistoryRead day windows), shared across tool calls in a process.
const chunkCache = new Map<string, { at: number; ttl: number; v: Record<string, Sample[]> }>()
function chunkCacheGet(k: string) { const e = chunkCache.get(k); if (!e) return null; if (Date.now() - e.at > e.ttl) { chunkCache.delete(k); return null } return e.v }
function chunkCachePut(k: string, v: Record<string, Sample[]>, ttl: number) {
  chunkCache.set(k, { at: Date.now(), ttl, v })
  if (chunkCache.size > 1500) for (const key of [...chunkCache.keys()].slice(0, 300)) chunkCache.delete(key)
}
export function _resetChunkCache() { chunkCache.clear() }

export async function readHistory(connectionId: string, plan: HistoryPlan, nodes: string[], fromMs: number, toMs: number, ctx?: McpCallCtx, io: ReadOpts = {}): Promise<Record<string, Sample[]> | { error: string }> {
  const base: Record<string, unknown> = { [plan.startKey]: new Date(fromMs).toISOString(), [plan.endKey]: new Date(toMs).toISOString() }
  if (plan.maxKey) base[plan.maxKey] = plan.maxValue === 100_000 ? 0 : plan.maxValue   // 0 = 'as many as allowed' on servers that cap
  const out: Record<string, Sample[]> = {}
  const call = async (args: Record<string, unknown>) => {
    const r = await callMcpTool(connectionId, plan.tool, args, ctx, { raw: true, rateWaitMs: io.rateWaitMs }) as Record<string, unknown>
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
        appendNew(acc, extractSeries(raw, nodeId))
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
    if (plan.chunkMs && plan.nodesKey) {
      const capped = (raw: unknown) => {
        const res = (raw as { results?: Array<{ continuationPoint?: unknown }> })?.results
        return Array.isArray(res) && res.some(r => r?.continuationPoint != null && String(r.continuationPoint) !== '')
      }
      const chunk = plan.chunkMs
      for (const n of nodes) out[n] = []
      // A month is 30 calls per machine: wait for the connection's rate cap instead of failing on it.
      const waitMs = io.rateWaitMs ?? 65_000
      const callW = async (args: Record<string, unknown>, tool = plan.tool) => {
        const r = await callMcpTool(connectionId, tool, args, ctx, { raw: true, rateWaitMs: waitMs }) as Record<string, unknown>
        if (r.error) throw new Error(String(r.error))
        return r.result
      }
      const readWin = async (s: number, e: number, depth: number, into: Record<string, Sample[]>): Promise<void> => {
        const raw = await callW({ ...base, [plan.startKey]: new Date(s).toISOString(), [plan.endKey]: new Date(e).toISOString(), [plan.nodesKey!]: nodes })
        if (capped(raw)) {
          if (depth >= 8 || e - s <= 60_000) throw new Error('the OPC UA server caps how many history values one call returns and the tool cannot continue; ask for a shorter window')
          const mid = s + Math.floor((e - s) / 2)
          await readWin(s, mid, depth + 1, into); await readWin(mid, e, depth + 1, into); return
        }
        const got = Object.fromEntries(nodes.map(n => [n, extractSeries(raw, n).filter(x => x.t >= s && x.t <= e)]))
        if (plan.verifyTool && await cutShort(got, e)) {
          if (depth >= 8 || e - s <= 60_000) throw new Error('the OPC UA server returns fewer history values per call than the window holds and the tool cannot continue; ask for a shorter window')
          const mid = s + Math.floor((e - s) / 2)
          await readWin(s, mid, depth + 1, into); await readWin(mid, e, depth + 1, into); return
        }
        for (const n of nodes) appendNew(into[n], got[n])   // both ends: the sample at a day boundary is the next window's first too (deduped)
      }
      // Was the window cut short? A per-tag cap hits the densest tag first; a per-reply cap hits the last tag
      // with data. Ask for ONE raw value after each of those tags' last value: any value back means more exist.
      const cutShort = async (got: Record<string, Sample[]>, e: number): Promise<boolean> => {
        const withData = nodes.filter(n => got[n].length)
        if (!withData.length) return false
        const densest = withData.reduce((a, b) => (got[b].length > got[a].length ? b : a))
        for (const n of [...new Set([densest, withData[withData.length - 1]])]) {
          const last = got[n][got[n].length - 1].t
          if (last >= e) continue
          const r = await callW({ nodeId: n, startTime: new Date(last + 1).toISOString(), endTime: new Date(e).toISOString(), maxResults: 1 }, plan.verifyTool!)
          const after = extractSeries(r, n).filter(x => x.t > last && x.t <= e)
          if (after.length) return true
        }
        return false
      }
      // Windows sit on fixed (UTC-day) boundaries and are cached, so follow-up questions on the same
      // machine and period (by shift, by hour, Pareto …) reuse what was read instead of re-reading it.
      const first = Math.floor(fromMs / chunk) * chunk
      let n = 0
      for (let s = first; s < toMs; s += chunk) {
        if (++n > 400) throw new Error('history too long to read (over 400 windows); use a shorter window')
        const e = s + chunk
        const key = `${connectionId}|${plan.tool}|${[...nodes].sort().join(',')}|${s}`
        let win = chunkCacheGet(key)
        if (!win) {
          win = Object.fromEntries(nodes.map(x => [x, [] as Sample[]]))
          await readWin(s, e, 0, win)
          chunkCachePut(key, win, e < Date.now() - 3_600_000 ? 15 * 60_000 : 60_000)
        }
        for (const x of nodes) appendNew(out[x], (win[x] || []).filter(v => v.t >= fromMs && v.t <= toMs))
      }
    } else if (plan.nodesKey) {
      // Page the multi-tag call along its shared continuation: one machine's five tags take about two
      // calls instead of one plus one per tag. That matters when a fleet is ranked under the
      // connection's calls-per-minute cap. A server that caps without a continuation gets per-tag reads.
      const { partialInfo } = await import('./mcp-gateway')
      for (const n of nodes) out[n] = []
      let a: Record<string, unknown> = { ...base, [plan.nodesKey]: nodes }
      for (let page = 0; ; page++) {
        if (page >= 500) throw new Error('history too long to page through (over 500 pages); use a shorter window')
        const raw = await call(a)
        for (const n of nodes) appendNew(out[n], extractSeries(raw, n))
        const p = partialInfo(raw)
        if (!p) break
        if (!p.continuation || typeof p.continuation !== 'object') {
          for (const n of nodes) out[n] = await readAll({ ...base, [plan.nodesKey]: [n] }, n)
          break
        }
        const next = { ...a, ...(p.continuation as Record<string, unknown>) }
        if (JSON.stringify(next) === JSON.stringify(a)) throw new Error('the history tool kept returning the same page')
        a = next
      }
    } else {
      for (const n of nodes) out[n] = await readAll({ ...base, [plan.nodeKey!]: n }, n)
    }
  } catch (e) { return { error: (e as Error).message } }
  return out
}

const DB_KEYS = ['database', 'db', 'bucket', 'schema']
const SQL_KEYS = ['query', 'q', 'sql', 'statement']

/** SQL historians: run the admin-defined SELECT per tag through an approved read-only query tool. */
async function readHistorySql(connectionId: string, m: AssetMap, fromMs: number, toMs: number, ctx?: McpCallCtx, io: ReadOpts = {}): Promise<Record<string, Sample[]> | { error: string; tool?: string }> {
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
      const r = await callMcpTool(connectionId, tool.name, args, ctx, { raw: true, rateWaitMs: io.rateWaitMs }) as Record<string, unknown>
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

export async function computeOeeFromMcp(input: { connection_id: string; asset?: string; from: string; to: string; mapping?: unknown; group_by?: string; shifts?: unknown; utc_offset_min?: unknown; failure_reasons?: unknown }, ctx?: McpCallCtx, io: ReadOpts = {}): Promise<OeeToolResult> {
  const fromMs = Date.parse(input.from), toMs = Date.parse(input.to)
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return { error: 'from and to must be ISO date-times with from before to.' }
  if (toMs - fromMs > 31 * 86_400_000) return { error: 'The window is longer than 31 days; split it into shorter periods.' }
  let map: AssetMap | undefined = io.map
  if (map) { /* resolved by the caller (fleet mode) */ }
  else if (input.mapping) {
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
  if (io.series) {
    series = io.series; plan = io.plan || null
  } else if (map.history?.kind === 'sql') {
    series = await readHistorySql(input.connection_id, map, fromMs - LOOKBACK_MS, toMs, ctx, io)
  } else {
    plan = await planHistory(input.connection_id)
    if ('error' in plan) return { error: plan.error }
    series = await readHistory(input.connection_id, plan, tagList.map(([, v]) => v), fromMs - LOOKBACK_MS, toMs, ctx, io)
  }
  if ('error' in series) return { error: `Reading tag history failed: ${series.error}` }
  const by = Object.fromEntries(tagList.map(([k, v]) => [k, series[v] || []])) as Record<string, Sample[]>
  if (!by.count.length || !by.state.length) return { error: `No history returned for ${!by.count.length ? `the part counter (${map.tags.count})` : `the state tag (${map.tags.state})`}. Check the tag IDs and that the server keeps history for them.` }
  const sers = { count: by.count, scrap: by.scrap, good: by.good, state: by.state, reason: by.reason, energy: by.energy }
  // Last VALID sample: historians write value-less or bad-quality points when a tag is created, a
  // gateway restarts or a device drops (Ignition stores a null with Good quality on tag creation).
  // Those must not count as the machine still reporting.
  const lastAt = (xs?: Sample[]) => {
    if (!xs) return null
    for (let i = xs.length - 1; i >= 0; i--) { const x = xs[i]; if (x.v != null && x.v !== '' && (!x.q || /^good/i.test(x.q))) return new Date(x.t).toISOString() }
    return null
  }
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
    provenance: { connection_id: input.connection_id, history_tool: plan && !('error' in plan) ? plan.tool : `${map.history?.tool || 'SQL query tool'} (SQL: ${map.history?.query})`, tags: map.tags, state_mapping: map.states, ideal_cycle_s: map.ideal_cycle_s, read_window: { from: new Date(fromMs - LOOKBACK_MS).toISOString(), to: new Date(toMs).toISOString() }, mapping_source: input.mapping ? 'inline (not saved)' : 'saved asset map', last_sample_at: { count: lastAt(by.count), state: lastAt(by.state) }, computed_by: 'Mosaic OEE engine (code), not the language model' },
  }
}

// ── Fleet mode ───────────────────────────────────────────────────────────────
// "Worst 10 machines by OEE", "compare plants": one compute_oee call over many machines. Each machine
// is still computed from its full raw history by the same engine. The job paces itself under the
// connection's calls-per-minute and concurrency limits (an admin's protective caps are never
// bypassed). It stops at a time budget and says how many machines remain. Results are cached
// per machine and window for 30 minutes, so calling again with the same arguments carries on
// where it stopped and ends with the full ranking.

const FLEET_TTL_MS = 30 * 60_000
const FLEET_CACHE_MAX = 5000
const fleetCache = new Map<string, { at: number; r: OeeToolResult }>()
/** Test hook. */
export function _resetFleetCache() { fleetCache.clear() }

function globRe(p: string): RegExp {
  return new RegExp('^' + p.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i')
}
/** A pattern matches the machine name, or (with a * or /) the machine's state-tag path. */
export function matchAssets(maps: AssetMap[], patterns: string[]): AssetMap[] {
  const pats = patterns.map(p => String(p).trim()).filter(Boolean)
  if (!pats.length) return []
  return maps.filter(m => pats.some(p => {
    if (p === '*') return true
    if (!/[*/]/.test(p)) return m.name.toLowerCase() === p.toLowerCase()
    const re = globRe(p)
    const path = String(m.tags.state || '').replace(/^\[[^\]]*\]/, '')
    return re.test(m.name) || re.test(path) || re.test(m.tags.state || '')
  }))
}

/** Rollup key: "name_prefix" = text before the first - or _ of the name; "path:N" = Nth segment of the state tag path. */
export function rollupKey(m: AssetMap, by: string): string {
  if (by === 'name_prefix') return m.name.split(/[-_]/)[0] || m.name
  const n = /^path:(\d+)$/.exec(by)
  if (n) { const segs = String(m.tags.state || '').replace(/^\[[^\]]*\]/, '').split('/').filter(Boolean); return segs[Number(n[1]) - 1] || '(none)' }
  return '(all)'
}

type FleetRow = { asset: string; group?: string; oee: number | null; availability: number | null; performance: number | null; quality: number | null
  run_min: number; down_min: number; idle_min: number; planned_min: number; parts: number; good: number; ideal_cycle_s: number
  top_downtime_reason: string | null; downtime_by_reason: Array<{ reason: string; minutes: number; events: number }>; last_sample_at: string | null; data_notes: string[] }

function totalsOf(rows: FleetRow[]) {
  const sum = (f: (r: FleetRow) => number) => rows.reduce((a, r) => a + f(r), 0)
  const run = sum(r => r.run_min), planned = sum(r => r.planned_min), parts = sum(r => r.parts), good = sum(r => r.good)
  const A = planned > 0 ? run / planned : null, P = run > 0 ? sum(r => r.parts * r.ideal_cycle_s) / 60 / run : null, Q = parts > 0 ? good / parts : null
  const r4 = (x: number | null) => x == null ? null : Math.round(x * 10000) / 10000, r1 = (x: number) => +x.toFixed(1)
  // Downtime minutes per reason summed over the machines (not just each machine's top reason), so
  // "why is this plant lower?" can be answered with minutes and shares, not a count of top reasons.
  const reasons = new Map<string, { minutes: number; events: number; machines: number }>()
  for (const r of rows) for (const d of r.downtime_by_reason) { const x = reasons.get(d.reason) || { minutes: 0, events: 0, machines: 0 }; x.minutes += d.minutes; x.events += d.events; x.machines++; reasons.set(d.reason, x) }
  const downAll = [...reasons.values()].reduce((a, x) => a + x.minutes, 0)
  const downtime_by_reason = [...reasons.entries()].sort((a, b) => b[1].minutes - a[1].minutes).slice(0, 8)
    .map(([reason, x]) => ({ reason, minutes: r1(x.minutes), events: x.events, share_pct: downAll > 0 ? r1(100 * x.minutes / downAll) : 0, min_per_machine: rows.length ? r1(x.minutes / rows.length) : 0 }))
  return { machines: rows.length, oee: A != null && P != null && Q != null ? r4(A * P * Q) : null, availability: r4(A), performance: r4(P), quality: r4(Q),
    run_min: r1(run), down_min: r1(sum(r => r.down_min)), idle_min: r1(sum(r => r.idle_min)), parts, good, downtime_by_reason }
}

export async function computeOeeFleet(input: { connection_id: string; assets: string[]; from: string; to: string; sort_by?: string; order?: string; top?: number; rollup_by?: string; failure_reasons?: unknown; budget_s?: number; list_only?: boolean }, ctx?: McpCallCtx): Promise<Record<string, unknown>> {
  if (input.list_only) {
    // Counting / listing machines needs no history: answer from the saved asset maps.
    const all = await getAssetMaps(input.connection_id)
    const picked = matchAssets(all, input.assets?.length ? input.assets : ['*'])
    const by = input.rollup_by ? String(input.rollup_by) : ''
    const counts = by ? Object.entries(picked.reduce((a, m) => { const k = rollupKey(m, by); a[k] = (a[k] || 0) + 1; return a }, {} as Record<string, number>)).sort().map(([group, machines]) => ({ group, machines })) : undefined
    return { fleet: { connection_id: input.connection_id, list_only: true, machines_on_connection: all.length, machines_matched: picked.length, ...(counts ? { by_group: counts } : {}),
      machines: picked.slice(0, 500).map(m => ({ name: m.name, state_tag: m.tags.state })), ...(picked.length > 500 ? { note: `First 500 of ${picked.length} listed.` } : {}),
      basis: 'Saved asset maps (machines Mosaic can compute OEE for). Tags without an asset map are not counted; browse the server for those.' } }
  }
  const fromMs = Date.parse(input.from), toMs = Date.parse(input.to)
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return { error: 'from and to must be ISO date-times with from before to.' }
  if (toMs - fromMs > 31 * 86_400_000) return { error: 'The window is longer than 31 days; split it into shorter periods.' }
  const sortBy = ['oee', 'availability', 'performance', 'quality'].includes(String(input.sort_by)) ? String(input.sort_by) : 'oee'
  const asc = String(input.order || 'asc') !== 'desc'
  const top = Math.max(1, Math.min(100, Number(input.top) || 10))
  const rollupBy = input.rollup_by ? String(input.rollup_by) : ''
  if (rollupBy && rollupBy !== 'name_prefix' && !/^path:\d+$/.test(rollupBy)) return { error: 'rollup_by must be "name_prefix" or "path:N" (N = segment of the tag path, e.g. path:2 for Fleet/<plant>/…).' }
  const all = await getAssetMaps(input.connection_id)
  if (!all.length) return { error: 'No asset maps are saved for this connection, so there is no fleet to rank. An administrator can add them.' }
  const picked = matchAssets(all, input.assets)
  if (!picked.length) return { error: `No saved machine matches ${JSON.stringify(input.assets)}. Use "*" for every machine, a name, or a pattern such as "CHE-*" or "*/Chennai/*".`, machines_on_connection: all.length, examples: all.slice(0, 10).map(m => m.name) }

  const { connectionLimits } = await import('./mcp-gateway')
  const lim = await connectionLimits(input.connection_id)
  const budgetMs = Math.max(30, Math.min(900, Number(input.budget_s) || 240)) * 1000
  const fr = Array.isArray(input.failure_reasons) ? input.failure_reasons.map(String) : undefined
  const keyOf = (m: AssetMap) => [input.connection_id, m.name, new Date(fromMs).toISOString(), new Date(toMs).toISOString(), JSON.stringify(fr || m.failure_reasons || null), JSON.stringify(m)].join('|')
  const now0 = Date.now()
  for (const [k, v] of fleetCache) if (now0 - v.at > FLEET_TTL_MS) fleetCache.delete(k)

  const results = new Map<string, OeeToolResult>()
  let fromCache = 0
  const todo: AssetMap[] = []
  for (const m of picked) { const c = fleetCache.get(keyOf(m)); if (c) { results.set(m.name, c.r); fromCache++ } else todo.push(m) }
  const started = Date.now()
  let next = 0, ok = 0, bad = 0, aborted: string | null = null
  const failKind = (e: unknown) => String(e || '').replace(/"[^"]*"|\([^)]*\)|\d+/g, '').slice(0, 80)
  const firstKinds = new Set<string>()
  const rateWaitMs = Math.max(90_000, Math.ceil(60_000 / lim.max_calls_per_min) * 4)
  // Batch machines into one history call when the tool declares how many tags a call may carry
  // (maxItems on its list argument). Short windows then cost a fraction of a call per machine; long
  // windows still page on the shared continuation. Without a declared limit: one machine per call.
  const plan0 = await planHistory(input.connection_id)
  const tagsOf = (m: AssetMap) => [...new Set(Object.values(m.tags).filter(Boolean) as string[])]
  const batches: AssetMap[][] = []
  for (const m of todo) {
    const cap = 'error' in plan0 || !plan0.maxNodes || m.history?.kind === 'sql' ? 0 : plan0.maxNodes
    const last = batches[batches.length - 1]
    if (cap && last && last[0].history?.kind !== 'sql' && tagsOf(m).length + last.reduce((a, x) => a + tagsOf(x).length, 0) <= cap) last.push(m)
    else batches.push([m])
  }
  const one = (m: AssetMap, io: ReadOpts) => computeOeeFromMcp({ connection_id: input.connection_id, asset: m.name, from: input.from, to: input.to, failure_reasons: fr || m.failure_reasons }, ctx, { map: m, rateWaitMs, ...io })
  const runBatch = async (b: AssetMap[]): Promise<Array<[AssetMap, OeeToolResult]>> => {
    if (b.length === 1 || 'error' in plan0) return [[b[0], await one(b[0], {})]]
    const nodes = [...new Set(b.flatMap(tagsOf))]
    const series = await readHistory(input.connection_id, plan0, nodes, fromMs - LOOKBACK_MS, toMs, ctx, { rateWaitMs })
    // A batch read that fails falls back to one machine per call, so one bad tag cannot sink the rest.
    if ('error' in series) return Promise.all(b.map(async m => [m, await one(m, {})] as [AssetMap, OeeToolResult]))
    return Promise.all(b.map(async m => [m, await one(m, { series, plan: plan0 })] as [AssetMap, OeeToolResult]))
  }
  const worker = async () => {
    for (;;) {
      if (aborted || Date.now() - started > budgetMs) return
      const b = batches[next++]; if (!b) return
      for (const [m, r] of await runBatch(b)) record(m, r)
    }
  }
  const record = (m: AssetMap, r: OeeToolResult) => {
    {
      results.set(m.name, r)
      // Stop early when the first machines all fail the same way (an empty window, a blocked tool, an
      // unreachable server): grinding through hundreds of identical failures only burns the budget.
      if (r.result) ok++
      else { bad++; firstKinds.add(failKind(r.error)); if (!ok && bad >= 8 && firstKinds.size === 1) aborted = String(r.error) }
      if (r.result) { fleetCache.set(keyOf(m), { at: Date.now(), r }); if (fleetCache.size > FLEET_CACHE_MAX) fleetCache.delete(fleetCache.keys().next().value as string) }
    }
  }
  await Promise.all(Array.from({ length: Math.min(lim.max_concurrency, batches.length || 1) }, worker))

  const rows: FleetRow[] = []
  const failed: Array<{ asset: string; error: string }> = []
  const noData: string[] = []
  for (const m of picked) {
    const r = results.get(m.name)
    if (!r) continue
    if (!r.result) {
      // No samples at all in the window is a reporting fact about the machine, not a tool failure.
      if (/^No history returned/.test(String(r.error || ''))) noData.push(m.name)
      else failed.push({ asset: m.name, error: String(r.error || 'no result') })
      continue
    }
    const x = r.result
    const last = (r.provenance as { last_sample_at?: { count?: string | null; state?: string | null } } | undefined)?.last_sample_at
    rows.push({ asset: m.name, group: rollupBy ? rollupKey(m, rollupBy) : undefined, oee: x.oee, availability: x.availability, performance: x.performance, quality: x.quality,
      run_min: x.minutes.running, down_min: x.minutes.down, idle_min: x.minutes.idle, planned_min: x.planned_production_min, parts: x.parts, good: x.good, ideal_cycle_s: x.ideal_cycle_s,
      top_downtime_reason: x.downtime_by_reason[0]?.reason || null, downtime_by_reason: x.downtime_by_reason.map(d => ({ reason: d.reason, minutes: d.minutes, events: d.events })), last_sample_at: last?.count || last?.state || null,
      data_notes: [...x.data_quality.gaps, ...x.data_quality.notes].slice(0, 3) })
  }
  const remaining = picked.length - rows.length - failed.length - noData.length
  if (aborted && !rows.length) {
    const empty = noData.length && !failed.length
    return { error: empty
      ? `No machine returned any history between ${new Date(fromMs).toISOString()} and ${new Date(toMs).toISOString()} (stopped after the first ${noData.length}). The window is probably outside the recorded data; check the latest data time and retry with a window that ends there.`
      : `Stopped after the first ${failed.length} machines all failed the same way: ${aborted}`, machines_matched: picked.length, stopped_early: true }
  }
  const complete = remaining === 0
  // Machines whose data stops well before the window end: their tail is not real running/down time.
  // They are left out of the ranking: their last state carries on unmeasured, so a silent machine
  // would rank as the worst performer (or look fine) for the wrong reason.
  const isStale = (r: FleetRow) => !!r.last_sample_at && toMs - Date.parse(r.last_sample_at) > 2 * 3_600_000
  const pct0 = (x: number | null) => x == null ? null : Math.round(x * 1000) / 10
  const stale = rows.filter(isStale).sort((a, b) => String(a.last_sample_at).localeCompare(String(b.last_sample_at)))
    .map(r => ({ asset: r.asset, ...(r.group ? { group: r.group } : {}), last_sample_at: r.last_sample_at, oee_pct_until_then_unreliable: pct0(r.oee) }))
  const metric = (r: FleetRow) => r[sortBy as 'oee'] as number | null
  const ranked = rows.filter(r => !isStale(r)).sort((a, b) => { const x = metric(a), y = metric(b); if (x == null) return 1; if (y == null) return -1; return asc ? x - y : y - x })
  const live = rows.filter(r => !isStale(r))
  const rollups = rollupBy ? [...new Set(rows.map(r => r.group!))].sort().map(g => ({ group: g, ...totalsOf(live.filter(r => r.group === g)), not_reporting: rows.filter(r => r.group === g && isStale(r)).length })) : undefined

  let data_file_id: string | undefined
  if (ctx?.userId && rows.length) {
    try {
      const { saveGeneratedFile } = await import('./generated-files')
      const meta = await saveGeneratedFile({ conversationId: ctx.conversationId || null, userId: ctx.userId, name: `fleet-oee-${Date.now()}.json`, mime: 'application/json', bytes: Buffer.from(JSON.stringify(rows.map(r => ({ ...r, data_stopped: isStale(r) })))) })
      data_file_id = meta.id
    } catch { /* the ranking below still stands */ }
  }
  const pct = (x: number | null) => x == null ? null : Math.round(x * 1000) / 10
  return {
    fleet: {
      connection_id: input.connection_id, window: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() },
      machines_matched: picked.length, computed: rows.length, no_data: noData.length, failed: failed.length, remaining, from_cache: fromCache, elapsed_s: Math.round((Date.now() - started) / 100) / 10,
      complete,
      ...(complete ? {} : { continuation: `NOT COMPLETE: ${remaining} of ${picked.length} machines are not computed yet (time budget reached under this connection's limits: ${lim.max_calls_per_min} calls/min, ${lim.max_concurrency} at a time). Call compute_oee again with exactly the same arguments: machines already computed are cached for 30 minutes, so the next call carries on with the rest. Do not present this ranking as final until complete is true.` }),
      limits: lim,
      totals: { ...totalsOf(live), not_reporting: rows.length - live.length },
      ...(rollups ? { rollups } : {}),
      ranking: { machines_ranked: ranked.length, sort_by: sortBy, order: asc ? 'asc (worst first)' : 'desc (best first)', rows: ranked.slice(0, top).map(r => ({ ...r, downtime_by_reason: r.downtime_by_reason.slice(0, 3), oee_pct: pct(r.oee), availability_pct: pct(r.availability), performance_pct: pct(r.performance), quality_pct: pct(r.quality) })) },
      ...(noData.length ? { no_data_in_window: { count: noData.length, note: 'These machines have NO samples in the window at all: not reporting for the whole period (or not yet started). They are not in the ranking.', machines: noData.slice(0, 50) } } : {}),
      ...(stale.length ? { data_stopped: { count: stale.length, note: 'These machines have no samples in the last 2+ hours of the window: they are offline or not reporting. They are NOT in the ranking (their figures after the last sample are not measured). Report them separately.', machines: stale.slice(0, 50) } } : {}),
      ...(failed.length ? { failures: failed.slice(0, 20) } : {}),
      ...(data_file_id ? { data_file_id, data_file_note: `Every computed machine (${rows.length} rows) is in file ${data_file_id}. Use run_code with input_file_ids: ["${data_file_id}"] for charts or other cuts; never retype values.` } : {}),
      computed_by: 'Mosaic OEE engine (code) per machine from full raw history, not the language model',
    },
  }
}
