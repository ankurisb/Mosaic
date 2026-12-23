// lib/mcp-fleet-screen.ts — screen ONE tag across a whole fleet of machines on an MCP historian
// ("which machines show rising vibration / spindle temperature / current?"), in code.
//
// Without this the model loops an aggregated-history tool 20 tags at a time and runs out of turn
// budget around 200 machines (seen at 1,000 machines). Here the job reads bucketed averages through
// the server's own aggregated-history tool, packed by the tool's declared maxItems, paced under the
// connection's rate/concurrency caps (never bypassed), with a time budget, a 30-minute per-machine
// cache and an explicit continuation, and fits a least-squares trend per machine.
//
// Which tag: a sibling of the machine's mapped state tag (same folder), e.g. "Vibration" for
// "[default]Fleet/Pune/Line01/CNC-001/State" → "[default]Fleet/Pune/Line01/CNC-001/Vibration".

import { getAssetMaps, matchAssets, rollupKey, planHistory, readHistory } from './mcp-oee'
import { callMcpTool, refreshTools, type McpCallCtx } from './mcp-gateway'
import { extractSeries, type AssetMap } from './oee'

const NODES_KEYS = ['paths', 'tags', 'node_ids', 'nodeIds', 'nodes', 'tag_names', 'items']
const START_KEYS = ['start', 'start_time', 'startTime', 'from', 'begin']
const END_KEYS = ['end', 'end_time', 'endTime', 'to', 'until']
/** Engineering unit a history answer gives for one tag ({tag, unit|engUnit|eng_unit}), if any. */
export function unitOf(raw: unknown, path: string, depth = 0): string | undefined {
  if (depth > 5 || raw == null || typeof raw !== 'object') return undefined
  if (Array.isArray(raw)) {
    for (const e of raw) {
      if (e && typeof e === 'object') {
        const o = e as Record<string, unknown>
        if (String(o.tag ?? o.nodeId ?? o.node_id ?? o.path ?? '') === path) {
          const u = o.unit ?? o.engUnit ?? o.eng_unit
          if (typeof u === 'string' && u.trim()) return u.trim()
        }
      }
    }
    for (const e of raw) { const u = unitOf(e, path, depth + 1); if (u) return u }
    return undefined
  }
  for (const v of Object.values(raw as Record<string, unknown>)) if (v && typeof v === 'object') { const u = unitOf(v, path, depth + 1); if (u) return u }
  return undefined
}

/** interval argument → its unit in ms */
const INTERVAL_KEYS: Array<[string, number]> = [['interval_minutes', 60_000], ['interval_min', 60_000], ['interval_s', 1000], ['interval_seconds', 1000], ['interval_ms', 1], ['bucket_minutes', 60_000]]
const AGG_KEYS = ['aggregation', 'agg', 'aggregate', 'function']
const MAXB_KEYS = ['max_buckets', 'max_points', 'limit']
// Ignition's time-weighted Average is wrong on large windows (zero buckets): prefer SimpleAverage.
const AVG_PREF = [/^simpleaverage$/i, /^average$/i, /^avg$/i, /^mean$/i]

interface AggPlan { tool: string; nodesKey: string; startKey: string; endKey: string; intervalKey: string; intervalUnitMs: number; aggKey: string; aggValue: string; maxBucketsKey?: string; maxNodes?: number; /** the tool takes ONE node (string), not a list */ single?: boolean }

/** OPC UA standard aggregate functions (OPC 10000-13) → their NodeIds in namespace 0. */
export function opcuaAggregateId(name?: string): string | null {
  const n = String(name || 'Average').toLowerCase().replace(/[^a-z]/g, '')
  const map: Record<string, string> = {
    average: 'i=2342', simpleaverage: 'i=2342', avg: 'i=2342', mean: 'i=2342', timeaverage: 'i=2343', total: 'i=2344',
    minimum: 'i=2346', min: 'i=2346', maximum: 'i=2347', max: 'i=2347', range: 'i=2350', count: 'i=2352',
    interpolative: 'i=2341', start: 'i=2357', first: 'i=2357', end: 'i=2358', last: 'i=2358', lastvalue: 'i=2358', delta: 'i=2359',
  }
  return map[n] || null
}

export async function planAggregated(connectionId: string, aggregation?: string): Promise<AggPlan | { error: string }> {
  const inv = await refreshTools(connectionId)
  // OPC UA (official OPC Foundation server): history_read_processed reads ONE node per call with a
  // standard aggregate NodeId and a processing interval in milliseconds.
  const hrp = inv.tools.find(t => t.name === 'history_read_processed')
  if (hrp && inv.snapshot[hrp.name]?.cls === 'read' && inv.policy[hrp.name] === 'allow') {
    const props = ((hrp.input_schema as { properties?: Record<string, unknown> })?.properties) || {}
    if ('nodeId' in props && 'aggregateId' in props && 'processingIntervalMilliseconds' in props) {
      const agg = opcuaAggregateId(aggregation)
      if (!agg) return { error: `OPC UA has no standard aggregate called "${aggregation}". Use Average, Minimum, Maximum, Count, Total, Start, End or Delta.` }
      return { tool: hrp.name, nodesKey: 'nodeId', startKey: 'startTime', endKey: 'endTime', intervalKey: 'processingIntervalMilliseconds', intervalUnitMs: 1, aggKey: 'aggregateId', aggValue: agg, maxBucketsKey: 'maxResults' in props ? 'maxResults' : undefined, maxNodes: 1, single: true }
    }
  }
  for (const t of inv.tools) {
    const snap = inv.snapshot[t.name]
    if (snap?.cls !== 'read' || inv.policy[t.name] !== 'allow') continue
    const props = ((t.input_schema as { properties?: Record<string, { enum?: unknown[]; maxItems?: number }> })?.properties) || {}
    const has = (ks: string[]) => ks.find(k => k in props)
    const nodesKey = has(NODES_KEYS), startKey = has(START_KEYS), endKey = has(END_KEYS), aggKey = has(AGG_KEYS)
    const iv = INTERVAL_KEYS.find(([k]) => k in props)
    if (!nodesKey || !startKey || !endKey || !aggKey || !iv) continue
    const en = Array.isArray(props[aggKey].enum) ? props[aggKey].enum!.map(String) : []
    let aggValue = aggregation && (!en.length || en.includes(aggregation)) ? aggregation : ''
    if (!aggValue) for (const re of AVG_PREF) { const hit = en.find(e => re.test(e)); if (hit) { aggValue = hit; break } }
    if (!aggValue) continue
    const mi = props[nodesKey].maxItems
    return { tool: t.name, nodesKey, startKey, endKey, intervalKey: iv[0], intervalUnitMs: iv[1], aggKey, aggValue, maxBucketsKey: has(MAXB_KEYS), maxNodes: Number.isInteger(mi) && mi! > 0 ? mi : undefined }
  }
  return { error: 'This MCP server has no approved aggregated-history tool Mosaic can use (needs a tag list, start/end, an interval and an average aggregation).' }
}

/** The sibling tag of the machine's state tag: same folder, other name. "{folder}"/"{name}" templates also work. */
export function siblingTag(m: AssetMap, tag: string): string | null {
  const st = String(m.tags.state || '')
  const cut = Math.max(st.lastIndexOf('/'), st.lastIndexOf('.'))
  if (cut < 0) return null
  const folder = st.slice(0, cut), sep = st[cut]
  if (tag.includes('{')) return tag.replace(/\{folder\}/g, folder).replace(/\{name\}/g, m.name)
  return `${folder}${sep}${tag}`
}

/** Least-squares slope (per day), r², first/last bucket and mean of a bucketed series. */
export function trendOf(pts: Array<{ t: number; v: number }>): { n: number; slope_per_day: number; r2: number; first: number; last: number; mean: number; first_bucket: number; last_bucket: number; change: number } | null {
  const xs = pts.filter(p => Number.isFinite(p.v))
  if (xs.length < 3) return null
  const n = xs.length, t0 = xs[0].t
  const X = xs.map(p => (p.t - t0) / 86_400_000), Y = xs.map(p => p.v)
  const mx = X.reduce((a, b) => a + b, 0) / n, my = Y.reduce((a, b) => a + b, 0) / n
  let sxy = 0, sxx = 0, syy = 0
  for (let i = 0; i < n; i++) { sxy += (X[i] - mx) * (Y[i] - my); sxx += (X[i] - mx) ** 2; syy += (Y[i] - my) ** 2 }
  const slope = sxx > 0 ? sxy / sxx : 0
  const r2 = sxx > 0 && syy > 0 ? (sxy * sxy) / (sxx * syy) : 0
  // first/last as the mean of the first and last 3 buckets: robust to one noisy bucket
  const k = Math.min(3, Math.floor(n / 2) || 1)
  const avg = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length
  const r = (x: number) => Math.round(x * 10000) / 10000
  // first/last above are smoothed LEVELS (good for trends). For a cumulative counter (energy meter, part
  // count) the amount used in the window is the raw last bucket minus the raw first: `change`.
  return { n, slope_per_day: r(slope), r2: r(r2), first: r(avg(Y.slice(0, k))), last: r(avg(Y.slice(-k))), mean: r(my),
    first_bucket: r(Y[0]), last_bucket: r(Y[n - 1]), change: r(Y[n - 1] - Y[0]) }
}

const TTL = 30 * 60_000
const cache = new Map<string, { at: number; v: ReturnType<typeof trendOf> | 'nodata' }>()
/** Test hook. */
export function _resetScreenCache() { cache.clear() }

type Row = { asset: string; tag: string; group?: string } & NonNullable<ReturnType<typeof trendOf>> & { rise_pct: number | null; z: number }

/** Glob over tag paths: ** spans folders, * stays within one path segment. */
export function tagGlobRe(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') { re += '.*'; i++ }
    else if (c === '*') re += '[^/]*'
    else re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + re + '$', 'i')
}

/** OPC UA reference as returned by Browse / BrowseAll (official OPC Foundation server). */
interface UaRef { nodeId: string; displayName?: string; browseName?: string; nodeClass?: string; parentNodeId?: string }
const uaRefs = (r: Record<string, unknown>): UaRef[] => {
  const body = (r.result ?? r) as Record<string, unknown>
  const refs = (body && typeof body === 'object' ? (body as { references?: unknown }).references : null)
  return Array.isArray(refs) ? refs as UaRef[] : []
}
/**
 * OPC UA address spaces are browsed by node, not by path: find the pattern's first folder under Objects
 * (i=85), crawl below it with BrowseAll, rebuild display-name paths ("Plant/VMC-89/SpindleTemp") and match
 * the glob. The machine is the matched variable's parent; the tag is its NodeId.
 */
export async function opcuaMachinesFromPattern(connectionId: string, pattern: string, ctx?: McpCallCtx): Promise<{ maps: AssetMap[]; complete: boolean } | { error: string }> {
  const segs = pattern.replace(/^\[[^\]]*\]/, '').split('/').filter(Boolean)
  const first = segs[0] || ''
  if (!first) return { error: 'Give a tag pattern such as "Plant/**/SpindleTemp" or "**/SpindleTemp".' }
  const top = await callMcpTool(connectionId, 'Browse', { nodeId: 'i=85' }, ctx, { raw: true }) as Record<string, unknown>
  if (top.error) return { error: `Browsing the Objects folder failed: ${String(top.error)}` }
  const STD = /^(Server|Aliases|Locations|DeviceSet|DeviceTopology|NetworkSet)$/   // standard OPC UA folders, never plant data
  const tops = uaRefs(top).filter(x => !STD.test(String(x.displayName || '')))
  // A wildcard first segment ("**/SpindleTemp") crawls every plant folder under Objects; otherwise just the named one.
  const roots = /[*]/.test(first) ? tops : tops.filter(x => String(x.displayName || '').toLowerCase() === first.toLowerCase())
  if (!roots.length) return { error: `No folder "${first}" under Objects. Top-level folders: ${tops.map(x => x.displayName).filter(Boolean).join(', ') || 'none'}.` }
  const depth = segs.some(x => x.includes('**')) ? 8 : Math.max(1, segs.length - 1)
  const cap = 50_000
  const re = tagGlobRe(segs.join('/'))
  const maps: AssetMap[] = []
  let complete = true
  for (const root of roots.slice(0, 20)) {
    const rootName = String(root.displayName || root.browseName || root.nodeId)
    const all = await callMcpTool(connectionId, 'BrowseAll', { nodeId: root.nodeId, maxDepth: depth, maxResults: cap }, ctx, { raw: true }) as Record<string, unknown>
    if (all.error) return { error: `Browsing "${rootName}" failed: ${String(all.error)}` }
    const refs = uaRefs(all)
    if (refs.length >= cap) complete = false
    const byId = new Map<string, UaRef>(refs.map(x => [x.nodeId, x]))
    const pathOf = (x: UaRef): string => {
      const names: string[] = []
      let cur: UaRef | undefined = x
      for (let i = 0; cur && i < 12; i++) { names.unshift(String(cur.displayName || cur.browseName || cur.nodeId)); cur = cur.parentNodeId && cur.parentNodeId !== root.nodeId ? byId.get(cur.parentNodeId) : undefined }
      return `${rootName}/${names.join('/')}`
    }
    for (const x of refs) {
      if (x.nodeClass && x.nodeClass !== 'Variable') continue
      const p = pathOf(x)
      if (!re.test(p)) continue
      const parent = x.parentNodeId ? byId.get(x.parentNodeId) : undefined
      maps.push({ name: String(parent?.displayName || p.split('/').slice(-2, -1)[0] || x.nodeId), tags: { state: x.nodeId, count: x.nodeId }, states: { running: [1] }, ideal_cycle_s: 1, group: p.split('/').slice(1, -2).join('/') || undefined } as AssetMap)
    }
  }
  if (roots.length > 20) complete = false
  if (!maps.length) return { error: `No variable under ${/[*]/.test(first) ? 'Objects' : `"${first}"`} matches "${pattern}".` }
  return { maps, complete }
}

/**
 * No asset maps (a plain SCADA connection): find the machines by browsing the server for the tag paths
 * that match a pattern such as "[default]Fleet/**\/Vibration". The machine is the tag's parent folder.
 */
async function machinesFromPattern(connectionId: string, pattern: string, ctx?: McpCallCtx): Promise<{ maps: AssetMap[]; complete: boolean } | { error: string }> {
  const inv = await refreshTools(connectionId)
  const allowed = (n: string) => inv.snapshot[n]?.cls === 'read' && inv.policy[n] === 'allow'
  if (allowed('Browse') && allowed('BrowseAll') && inv.tools.some(t => t.name === 'BrowseAll')) return opcuaMachinesFromPattern(connectionId, pattern, ctx)
  const browse = inv.tools.find(t => inv.snapshot[t.name]?.cls === 'read' && inv.policy[t.name] === 'allow' && /^(list|browse)/i.test(t.name) && /tag|node|item|browse/i.test(t.name))
  if (!browse) return { error: 'This MCP server has no approved browse tool (e.g. list_tags) to find the machines by pattern.' }
  const props = ((browse.input_schema as { properties?: Record<string, unknown> })?.properties) || {}
  const pathKey = ['path', 'folder', 'root', 'node', 'nodeId'].find(k => k in props) || 'path'
  const firstWild = pattern.search(/[*]/)
  const fixed = firstWild < 0 ? pattern : pattern.slice(0, firstWild)
  const prefix = fixed.includes('/') ? fixed.slice(0, fixed.lastIndexOf('/')) : fixed
  const args: Record<string, unknown> = { [pathKey]: prefix }
  if ('limit' in props) args.limit = 20000
  const r = await callMcpTool(connectionId, browse.name, args, ctx, { raw: true }) as Record<string, unknown>
  if (r.error) return { error: `Browsing ${prefix} failed: ${String(r.error)}` }
  const body = (r.result ?? r) as Record<string, unknown>
  const list = (Array.isArray(body) ? body : (Array.isArray(body.tags) ? body.tags : Array.isArray(body.items) ? body.items : Array.isArray(body.nodes) ? body.nodes : [])) as unknown[]
  const re = tagGlobRe(pattern)
  const maps: AssetMap[] = []
  for (const x of list) {
    const path = typeof x === 'string' ? x : String((x as Record<string, unknown>)?.path ?? (x as Record<string, unknown>)?.fullPath ?? (x as Record<string, unknown>)?.nodeId ?? '')
    if (!path || !re.test(path)) continue
    const segs = path.replace(/^\[[^\]]*\]/, '').split(/[/.]/)
    const name = segs.length >= 2 ? segs[segs.length - 2] : path
    maps.push({ name, tags: { count: path, state: path } } as unknown as AssetMap)
  }
  return { maps, complete: body.complete !== false }
}

export async function screenFleetTags(input: { connection_id: string; tag: string; tag_pattern?: string; measure?: string; assets?: string[]; from: string; to: string; interval?: string; aggregation?: string; sort_by?: string; top?: number; rollup_by?: string; budget_s?: number; when?: { tag: string; min?: number; max?: number } }, ctx?: McpCallCtx): Promise<Record<string, unknown>> {
  const fromMs = Date.parse(input.from), toMs = Date.parse(input.to)
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return { error: 'from and to must be ISO date-times with from before to.' }
  // Window limit by bucket count, not calendar length: a year of daily (or weekly) buckets is one cheap call
  // (real Ignition: a 6-month question needed two 92-day calls under the old fixed limit).
  if (toMs - fromMs > 400 * 86_400_000) return { error: 'The window is longer than 400 days; split it (e.g. one call per year).' }
  const tag = String(input.tag || '').trim() || (input.tag_pattern ? String(input.tag_pattern).split(/[/.]/).pop() || '' : '')
  if (!tag) return { error: 'tag is required: the tag name next to each machine\'s state tag, e.g. "Vibration" (or pass tag_pattern).' }
  // Bucket size: day (default), hour, or minutes like "5m" / "15m" / "minute" for windows of an hour or two.
  const iv = String(input.interval || 'day').toLowerCase().trim()
  const mm = /^(\d+)\s*m(?:in(?:ute)?s?)?$/.exec(iv)
  const intervalMs = iv === 'hour' || iv === '1h' ? 3_600_000 : iv === 'minute' ? 60_000 : iv === 'week' ? 7 * 86_400_000 : mm ? Math.max(1, Number(mm[1])) * 60_000 : 86_400_000
  if ((toMs - fromMs) / intervalMs > 3000) return { error: `The window holds more than 3000 buckets of ${iv}; use a larger interval ("hour", "day", "week") or a shorter window.` }
  if (input.measure !== 'quality' && (toMs - fromMs) / intervalMs < 3) return { error: `The window holds fewer than 3 buckets of ${iv}; use a smaller interval ("hour", "15m", "5m") or a longer window.` }
  const pattern = input.tag_pattern ? String(input.tag_pattern).trim() : ''
  let all: AssetMap[] = pattern ? [] : await getAssetMaps(input.connection_id)
  let browseIncomplete = false
  if (pattern) {
    const found = await machinesFromPattern(input.connection_id, pattern, ctx)
    if ('error' in found) return { error: found.error }
    if (!found.maps.length) return { error: `No tag on this server matches ${pattern}. Browse the server (list_tags) to see the folder layout, then retry with a pattern like "[default]Plant/**/Vibration".` }
    all = found.maps; browseIncomplete = !found.complete
  } else if (!all.length) {
    return { error: 'No asset maps are saved for this connection. Pass tag_pattern instead — the tag paths to screen, e.g. "[default]Plant/**/Vibration" (** = any folders, * = one folder) — and Mosaic finds the machines by browsing the server.' }
  }
  const picked = matchAssets(all, input.assets?.length ? input.assets : ['*'])
  if (!picked.length) return { error: `No machine matches ${JSON.stringify(input.assets)}.`, examples: all.slice(0, 10).map(m => m.name) }
  const plan = input.measure === 'quality' ? { tool: '', nodesKey: '', startKey: '', endKey: '', intervalKey: '', intervalUnitMs: 1, aggKey: '', aggValue: '' } as AggPlan : await planAggregated(input.connection_id, input.aggregation)
  if ('error' in plan) return { error: plan.error }
  const { connectionLimits } = await import('./mcp-gateway')
  const lim = await connectionLimits(input.connection_id)
  const rateWaitMs = Math.max(90_000, Math.ceil(60_000 / lim.max_calls_per_min) * 4)
  const budgetMs = Math.max(30, Math.min(900, Number(input.budget_s) || 240)) * 1000
  const buckets = Math.ceil((toMs - fromMs) / intervalMs)

  const items = picked.map(m => ({ m, path: pattern ? String(m.tags.state) : siblingTag(m, tag) })).filter((x): x is { m: AssetMap; path: string } => !!x.path)
  const unmapped = picked.length - items.length
  if (input.measure === 'quality') return screenQuality(input, items, unmapped, fromMs, toMs, lim, budgetMs, rateWaitMs, ctx)
  // Condition ("running only"): keep a bucket only when a sibling tag (e.g. the machine's State) stayed
  // within [min, max] for the WHOLE bucket — its Minimum and Maximum over the bucket are both in range.
  // Without it, a machine that starts and stops mixes idle and running readings, and a restart's step
  // hides (or fakes) a slow drift.
  const when = input.when && String(input.when.tag || '').trim() ? { tag: String(input.when.tag).trim(), min: Number.isFinite(Number(input.when.min)) ? Number(input.when.min) : -Infinity, max: Number.isFinite(Number(input.when.max)) ? Number(input.when.max) : Infinity } : null
  if (when && !Number.isFinite(when.min) && !Number.isFinite(when.max)) return { error: 'when needs min and/or max, e.g. {"tag":"State","min":1,"max":1} for buckets where State stayed 1.' }
  const condOf = (p: string) => { const cut = Math.max(p.lastIndexOf('/'), p.lastIndexOf('.')); return cut < 0 ? null : `${p.slice(0, cut + 1)}${when!.tag}` }
  let condPlans: { lo: AggPlan; hi: AggPlan } | null = null
  if (when) {
    const lo = await planAggregated(input.connection_id, 'Minimum'), hi = await planAggregated(input.connection_id, 'Maximum')
    if ('error' in lo || 'error' in hi || lo.aggValue !== 'Minimum' || hi.aggValue !== 'Maximum') return { error: 'when (condition) needs an aggregated-history tool that offers Minimum and Maximum; this server does not.' }
    condPlans = { lo, hi }
  }
  const keyOf = (p: string) => [input.connection_id, p, fromMs, toMs, intervalMs, plan.aggValue, when ? `${when.tag}:${when.min}:${when.max}` : ''].join('|')
  let condDropped = 0
  const now0 = Date.now()
  for (const [k, v] of cache) if (now0 - v.at > TTL) cache.delete(k)
  const got = new Map<string, ReturnType<typeof trendOf> | 'nodata'>()
  const units = new Set<string>()
  let fromCache = 0
  const todo = items.filter(x => { const c = cache.get(keyOf(x.path)); if (c) { got.set(x.path, c.v); fromCache++; return false } return true })
  // One call carries maxItems tags (or one tag when the tool declares no limit), and at most as
  // many buckets as the tool allows per call.
  const per = Math.max(1, Math.min(plan.maxNodes || 1, 100))
  const batches: string[][] = []
  for (let i = 0; i < todo.length; i += per) batches.push(todo.slice(i, i + per).map(x => x.path))
  const started = Date.now()
  let next = 0, ok = 0, bad = 0
  const errors: string[] = []
  // OPC UA "no data" comes back as a status code. BadNoData/BadNoDataAvailable/GoodNoData are explicit;
  // BadHistoryOperationInvalid is what some servers (node-opcua aggregates) return for an empty node, but it
  // can also mean "this aggregate is not supported", so it counts as no data only if a raw read is empty too.
  const opcNoData = async (err: string, node: string): Promise<boolean> => {
    if (/\b(BadNoData(Available)?|GoodNoData)\b/.test(err)) return true
    if (!/\bBadHistoryOperationInvalid\b/.test(err)) return false
    const inv = await refreshTools(input.connection_id)
    if (!(inv.snapshot.history_read_raw?.cls === 'read' && inv.policy.history_read_raw === 'allow')) return false
    const raw = await callMcpTool(input.connection_id, 'history_read_raw', { nodeId: node, startTime: new Date(fromMs).toISOString(), endTime: new Date(toMs).toISOString(), maxResults: 1 }, ctx, { raw: true, rateWaitMs }) as Record<string, unknown>
    const items = (raw.result as { items?: unknown[] } | undefined)?.items
    return !raw.error && Array.isArray(items) && items.length === 0
  }
  const worker = async () => {
    for (;;) {
      if (Date.now() - started > budgetMs) return
      const b = batches[next++]; if (!b) return
      const args: Record<string, unknown> = { [plan.nodesKey]: plan.single ? b[0] : b, [plan.startKey]: new Date(fromMs).toISOString(), [plan.endKey]: new Date(toMs).toISOString(), [plan.intervalKey]: intervalMs / plan.intervalUnitMs, [plan.aggKey]: plan.aggValue }
      if (plan.maxBucketsKey) args[plan.maxBucketsKey] = Math.min(100_000, buckets * 2)
      const r = await callMcpTool(input.connection_id, plan.tool, args, ctx, { raw: true, rateWaitMs }) as Record<string, unknown>
      if (r.error && plan.single && await opcNoData(String(r.error), b[0])) {
        // An OPC UA server says a node has no history in the window with a status code, not an empty list.
        ok++; got.set(b[0], 'nodata'); cache.set(keyOf(b[0]), { at: Date.now(), v: 'nodata' }); continue
      }
      if (r.error) { bad++; if (errors.length < 5) errors.push(String(r.error)); if (!ok && bad >= 4) return; continue }
      // Buckets in which the condition held throughout, per value path.
      let keep: Map<string, Set<number>> | null = null
      if (when && condPlans) {
        const cps = b.map(condOf)
        if (cps.some(c => !c)) { bad++; if (errors.length < 5) errors.push('cannot derive the condition tag path'); continue }
        const cargs = (pl: AggPlan) => { const a: Record<string, unknown> = { ...args, [pl.nodesKey]: pl.single ? cps[0] : cps, [pl.aggKey]: pl.aggValue }; return a }
        const [rl, rh] = await Promise.all([condPlans.lo, condPlans.hi].map(pl => callMcpTool(input.connection_id, pl.tool, cargs(pl), ctx, { raw: true, rateWaitMs }) as Promise<Record<string, unknown>>))
        if (rl.error || rh.error) { bad++; if (errors.length < 5) errors.push(`condition tag: ${String(rl.error || rh.error)}`); continue }
        keep = new Map()
        b.forEach((p, i) => {
          const bk = (t: number) => Math.round((t - fromMs) / intervalMs)
          const lo = new Map(extractSeries(rl.result, cps[i]!).map(x => [bk(x.t), Number(x.v)]))
          const hi = new Map(extractSeries(rh.result, cps[i]!).map(x => [bk(x.t), Number(x.v)]))
          const inR = (v: number | undefined) => v != null && Number.isFinite(v) && v >= when.min && v <= when.max
          // A bucket's Minimum/Maximum cover only samples INSIDE it; a change-only state tag that switched
          // 3→1 mid-bucket shows min = max = 1. So the state at the bucket's start (carried from the
          // previous bucket) must be in range too; after a mixed bucket the start state is unknown → drop.
          const ok2 = new Set<number>()
          let carried: number | undefined
          const n = Math.ceil((toMs - fromMs) / intervalMs)
          for (let k = 0; k < n; k++) {
            const l = lo.get(k), h = hi.get(k), has = l != null && h != null && Number.isFinite(l) && Number.isFinite(h)
            if (has) {
              if (inR(l) && inR(h) && (carried === undefined || inR(carried))) ok2.add(k)
              carried = l === h ? l : NaN
            } else if (carried !== undefined && inR(carried)) ok2.add(k)
          }
          keep!.set(p, ok2)
        })
      }
      ok++
      for (const p of b) {
        let s = extractSeries(r.result, p).map(x => ({ t: x.t, v: typeof x.v === 'number' ? x.v : Number(x.v) })).filter(x => x.v != null && Number.isFinite(x.v))
        if (keep) { const k = keep.get(p)!, n0 = s.length; s = s.filter(x => k.has(Math.round((x.t - fromMs) / intervalMs))); condDropped += n0 - s.length }
        const u = unitOf(r.result, p); if (u) units.add(u)
        const tr = s.length ? trendOf(s) : null
        const v = tr || 'nodata'
        got.set(p, v); cache.set(keyOf(p), { at: Date.now(), v })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(lim.max_concurrency, batches.length || 1) }, worker))
  if (!ok && !fromCache && errors.length) return { error: `Reading aggregated history failed: ${errors[0]}`, tool: plan.tool }

  const rows: Row[] = []
  const noData: string[] = []
  for (const { m, path } of items) {
    const v = got.get(path)
    if (v === undefined) continue
    if (v === 'nodata' || !v) { noData.push(m.name); continue }
    rows.push({ asset: m.name, tag: path, ...(input.rollup_by ? { group: rollupKey(m, String(input.rollup_by)) } : {}), ...v, rise_pct: v.first ? Math.round(1000 * (v.last - v.first) / Math.abs(v.first)) / 10 : null, z: 0 })
  }
  // Robust outlier score of each machine's slope against the fleet (median / MAD): a fleet that drifts
  // together (ambient temperature) is not flagged, a machine that leaves the pack is.
  const med = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0 }
  const slopes = rows.map(r => r.slope_per_day), mSlope = med(slopes)
  const mad = med(slopes.map(s => Math.abs(s - mSlope))) || 1e-9
  for (const r of rows) r.z = Math.round(10 * (r.slope_per_day - mSlope) / (1.4826 * mad)) / 10
  const sortBy = ['slope', 'rise_pct', 'last', 'mean', 'z'].includes(String(input.sort_by)) ? String(input.sort_by) : 'z'
  const key = (r: Row) => sortBy === 'slope' ? r.slope_per_day : (r[sortBy as 'z'] ?? -Infinity) as number
  const ranked = [...rows].sort((a, b) => key(b) - key(a))
  const top = Math.max(1, Math.min(100, Number(input.top) || 15))
  const rising = ranked.filter(r => r.z >= 5 && r.r2 >= 0.6 && r.slope_per_day > 0)
  const falling = [...rows].filter(r => r.z <= -5 && r.r2 >= 0.6 && r.slope_per_day < 0).sort((a, b) => a.z - b.z)
  const remaining = items.length - rows.length - noData.length
  let data_file_id: string | undefined
  if (ctx?.userId && rows.length) {
    try {
      const { saveGeneratedFile } = await import('./generated-files')
      data_file_id = (await saveGeneratedFile({ conversationId: ctx.conversationId || null, userId: ctx.userId, name: `fleet-screen-${tag.replace(/[^\w-]/g, '_')}-${Date.now()}.json`, mime: 'application/json', bytes: Buffer.from(JSON.stringify(ranked)) })).id
    } catch { /* the summary below still stands */ }
  }
  return {
    screen: {
      connection_id: input.connection_id, tag, window: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() }, interval: intervalMs === 86_400_000 ? 'day' : intervalMs === 7 * 86_400_000 ? 'week' : intervalMs === 3_600_000 ? 'hour' : `${intervalMs / 60_000}m`, aggregation: plan.aggValue, history_tool: plan.tool,
      ...(pattern ? { machines_from: `browsing the server for ${pattern}`, ...(browseIncomplete ? { browse_incomplete: 'The server returned only part of the tag list; screen a narrower pattern (one plant or line at a time) to be sure every machine is covered.' } : {}) } : {}),
      machines_matched: picked.length, screened: rows.length, no_data: noData.length, remaining, from_cache: fromCache, elapsed_s: Math.round((Date.now() - started) / 100) / 10, complete: remaining === 0,
      ...(remaining ? { continuation: `NOT COMPLETE: ${remaining} of ${items.length} machines not screened yet (time budget under this connection's limits: ${lim.max_calls_per_min} calls/min, ${lim.max_concurrency} at a time). Call screen_fleet_tags again with exactly the same arguments; screened machines are cached for 30 minutes. Do not present the result as covering the fleet until complete is true.` } : {}),
      ...(units.size === 1 ? { unit: [...units][0], unit_note: `Values are in ${[...units][0]} (the tag's engineering unit); state it with every number.` } : units.size > 1 ? { units: [...units], unit_note: 'Machines report this tag in different units; check each machine before comparing.' } : {}),
      fleet_baseline: { median_slope_per_day: Math.round(mSlope * 10000) / 10000, median_mean: Math.round(med(rows.map(r => r.mean)) * 10000) / 10000 },
      rising: { count: rising.length, rule: 'slope ≥ 5 robust SDs above the fleet median slope, r² ≥ 0.6', machines: rising.slice(0, 50) },
      ...(falling.length ? { falling: { count: falling.length, machines: falling.slice(0, 20) } } : {}),
      ranking: { sort_by: sortBy, rows: ranked.slice(0, top) },
      ...(noData.length ? { no_data_in_window: { count: noData.length, machines: noData.slice(0, 50), note: 'No values for this tag in the window (tag missing, not historised, or the machine is not reporting).' } } : {}),
      ...(unmapped ? { not_resolvable: unmapped } : {}),
      ...(errors.length ? { errors } : {}),
      ...(data_file_id ? { data_file_id, data_file_note: `Every screened machine is in file ${data_file_id}; use run_code with input_file_ids: ["${data_file_id}"] for charts or other cuts.` } : {}),
      ...(when ? { condition: { tag: when.tag, ...(Number.isFinite(when.min) ? { min: when.min } : {}), ...(Number.isFinite(when.max) ? { max: when.max } : {}), buckets_dropped: condDropped, note: `Only buckets in which ${when.tag} stayed within the range for the whole bucket were used. Machines with fewer than 3 such buckets are listed under no_data_in_window.` } } : {}),
      fields_note: 'Per machine: first/last = smoothed level (mean of the first/last 3 buckets), for trends only. first_bucket/last_bucket = the raw first and last bucket values; change = last_bucket − first_bucket. For a CUMULATIVE COUNTER (energy meter kWh, part or good-part count) the amount in the window is change, read with aggregation Maximum (or LastValue) and the window starting one bucket before the period; never last − first.',
      computed_by: 'Mosaic (code): historian bucket averages → least-squares trend per machine; not the language model',
    },
  }
}

// ── Quality mode: communication / signal-quality screen across the fleet ───────────────────────────
// "Which machines lost communication, for how long, and are they back?" Historians record a Bad-quality
// sample when a device drops and a Good one when it returns (Ignition: measured to the poll), so the
// Bad periods in each machine's raw history are the comm losses. Gaps are NOT used: on-change tags are
// legitimately silent for long stretches.
const isGoodQ = (q?: string) => q == null || q === '' || /^good/i.test(q) || q === '192'
type QRow = { asset: string; tag: string; group?: string; bad_periods: Array<{ from: string; to: string | null; minutes: number; quality: string }>; bad_minutes: number; currently_bad: boolean; last_sample_at: string | null; samples: number }

async function screenQuality(input: { connection_id: string; rollup_by?: string; top?: number }, items: Array<{ m: AssetMap; path: string }>, unmapped: number, fromMs: number, toMs: number,
  lim: { max_calls_per_min: number; max_concurrency: number }, budgetMs: number, rateWaitMs: number, ctx?: McpCallCtx): Promise<Record<string, unknown>> {
  const plan = await planHistory(input.connection_id)
  if ('error' in plan) return { error: plan.error }
  const LOOK = 3_600_000   // one hour before the window: the state the window starts in
  const per = plan.nodesKey ? Math.max(1, Math.min(plan.maxNodes || 1, 100)) : 1
  const batches: Array<Array<{ m: AssetMap; path: string }>> = []
  for (let i = 0; i < items.length; i += per) batches.push(items.slice(i, i + per))
  const rows: QRow[] = []; const noData: string[] = []; const errors: string[] = []
  const started = Date.now(); let next = 0
  const iso = (t: number) => new Date(t).toISOString()
  const worker = async () => {
    for (;;) {
      if (Date.now() - started > budgetMs) return
      const b = batches[next++]; if (!b) return
      const got = await readHistory(input.connection_id, plan, b.map(x => x.path), fromMs - LOOK, toMs, ctx, { rateWaitMs })
      if (typeof (got as { error?: unknown }).error === 'string') { if (errors.length < 5) errors.push(String((got as { error: string }).error)); continue }
      const series = got as Record<string, Array<{ t: number; v: unknown; q?: string }>>
      for (const { m, path } of b) {
        const xs = (series[path] || []).slice().sort((a, c) => a.t - c.t)
        if (!xs.length) { noData.push(m.name); continue }
        const periods: QRow['bad_periods'] = []
        let open: { t: number; q: string } | null = null
        for (const x of xs) {
          const good = isGoodQ(x.q)
          if (!good && !open) open = { t: x.t, q: String(x.q) }
          else if (good && open) { if (x.t > fromMs) periods.push({ from: iso(Math.max(open.t, fromMs)), to: iso(x.t), minutes: Math.round((x.t - Math.max(open.t, fromMs)) / 6000) / 10, quality: open.q }); open = null }
        }
        if (open) periods.push({ from: iso(Math.max(open.t, fromMs)), to: null, minutes: Math.round((toMs - Math.max(open.t, fromMs)) / 6000) / 10, quality: open.q })
        rows.push({ asset: m.name, tag: path, ...(input.rollup_by ? { group: rollupKey(m, String(input.rollup_by)) } : {}), bad_periods: periods,
          bad_minutes: Math.round(periods.reduce((a, p) => a + p.minutes, 0) * 10) / 10, currently_bad: !!open, last_sample_at: iso(xs[xs.length - 1].t), samples: xs.length })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(lim.max_concurrency, batches.length || 1) }, worker))
  const remaining = items.length - rows.length - noData.length
  const lost = rows.filter(r => r.bad_periods.length).sort((a, c) => Number(c.currently_bad) - Number(a.currently_bad) || c.bad_minutes - a.bad_minutes)
  const top = Math.max(1, Math.min(200, Number(input.top) || 50))
  return {
    screen: {
      measure: 'quality', connection_id: input.connection_id, window: { from: iso(fromMs), to: iso(toMs) }, history_tool: plan.tool,
      machines_matched: items.length + unmapped, screened: rows.length, no_data: noData.length, remaining, complete: remaining === 0, elapsed_s: Math.round((Date.now() - started) / 100) / 10,
      ...(remaining ? { continuation: `NOT COMPLETE: ${remaining} of ${items.length} machines not screened yet (time budget under this connection's limits). Call screen_fleet_tags again with the same arguments. Do not conclude for the whole fleet until complete is true.` } : {}),
      rule: 'A loss of communication or signal = a period of non-Good quality in the recorded history (the historian stores a Bad sample when the device drops and a Good one when it returns). Times are UTC; convert to the gateway\'s time zone for plant time.',
      machines_with_bad_quality: lost.length,
      still_bad_now: lost.filter(r => r.currently_bad).map(r => ({ asset: r.asset, since: r.bad_periods[r.bad_periods.length - 1].from })),
      rows: lost.slice(0, top),
      ...(noData.length ? { no_data_in_window: { count: noData.length, machines: noData.slice(0, 50) } } : {}),
      ...(errors.length ? { errors } : {}),
      computed_by: 'Mosaic (code) from each machine\'s raw history quality flags; not the language model',
    },
  }
}
