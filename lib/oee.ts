// lib/oee.ts — deterministic OEE and downtime from raw machine tag history (pure, no I/O).
//
// Inputs are time series as returned by historians / OPC UA servers: a cumulative part counter,
// optionally a cumulative scrap counter, a machine-state tag (string or number) and optionally a
// downtime-reason tag. States are step functions (a value holds until the next sample); counters
// are differenced (with reset handling). Samples with Bad/Uncertain quality are excluded and
// reported. Every figure carries the inputs it came from, so an answer can be audited.

export interface Sample { t: number; v: unknown; q?: string }
export type StateClass = 'running' | 'down' | 'idle' | 'planned_stop' | 'unknown'

export interface AssetMap {
  name: string
  tags: { count: string; scrap?: string; good?: string; state: string; reason?: string }
  /** Raw state values per class, e.g. { running: ['RUNNING', 1], down: ['DOWN', 2], idle: ['IDLE'] } */
  states: Partial<Record<Exclude<StateClass, 'unknown'>, Array<string | number>>>
  ideal_cycle_s: number
  /** For SQL historians (InfluxDB 3, TimescaleDB …) served through a query tool instead of a
   *  node/tag history tool. {table}, {tag}, {from}, {to} are filled in by Mosaic (validated). */
  history?: { kind: 'sql'; database?: string; query: string; tables?: Partial<Record<'count' | 'scrap' | 'good' | 'state' | 'reason', string>>; tool?: string }
}

export interface OeeResult {
  asset: string
  window: { from: string; to: string; minutes: number }
  minutes: Record<StateClass, number>
  planned_production_min: number
  parts: number
  scrap: number | null
  good: number
  ideal_cycle_s: number
  availability: number | null
  performance: number | null
  quality: number | null
  oee: number | null
  downtime_by_reason: Array<{ reason: string; minutes: number; share_pct: number }>
  data_quality: { samples: Record<string, number>; excluded_bad_or_uncertain: Record<string, number>; counter_resets: Record<string, number>; gaps: string[]; notes: string[] }
}

const isGood = (q?: string) => !q || /^good/i.test(q)

export function parseTime(t: unknown): number {
  if (typeof t === 'number') return t < 1e12 ? t * 1000 : t
  // ISO date-times without a zone (InfluxDB 3 returns "2026-12-18T06:00:00") are UTC — never the
  // server's local zone, which would shift every sample by the plant's UTC offset.
  let str = String(t).trim()
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(str)) str = str.replace(' ', 'T') + 'Z'
  const n = Date.parse(str)
  return Number.isFinite(n) ? n : NaN
}

/** Pull a time series out of whatever shape an MCP history tool returned. Handles flat arrays of
 *  {value,timestamp,status} (any common key names), wrappers ({result:[…]}, {values:[…]}, {data:[…]}),
 *  and per-node lists ([{nodeId, values:[…]}]) — pass nodeId to pick one. */
export function extractSeries(raw: unknown, nodeId?: string): Sample[] {
  const vKeys = ['value', 'v', 'val', 'Value']
  const tKeys = ['timestamp', 't', 'time', 'ts', 'source_timestamp', 'sourceTimestamp', 'SourceTimestamp', 'server_timestamp']
  const qKeys = ['status', 'q', 'quality', 'statusCode', 'status_code', 'StatusCode']
  const pick = (o: Record<string, unknown>, ks: string[]) => { for (const k of ks) if (k in o) return o[k]; return undefined }
  const asSamples = (arr: unknown[]): Sample[] | null => {
    if (!arr.length) return []
    const first = arr[0]
    if (!first || typeof first !== 'object') return null
    const f = first as Record<string, unknown>
    if (pick(f, vKeys) === undefined || pick(f, tKeys) === undefined) return null
    return arr.map(x => {
      const o = x as Record<string, unknown>
      const q = pick(o, qKeys)
      return { t: parseTime(pick(o, tKeys)), v: pick(o, vKeys), q: q == null ? undefined : (typeof q === 'object' ? String((q as { name?: string }).name ?? JSON.stringify(q)) : String(q)) }
    }).filter(s => Number.isFinite(s.t))
  }
  const walk = (x: unknown, depth: number): Sample[] | null => {
    if (depth > 5 || x == null) return null
    if (Array.isArray(x)) {
      const direct = asSamples(x)
      if (direct) return direct
      // per-node list
      const nodes = x.filter(e => e && typeof e === 'object') as Record<string, unknown>[]
      const idOf = (o: Record<string, unknown>) => String(o.nodeId ?? o.node_id ?? o.node ?? o.tag ?? o.name ?? '')
      const chosen = nodeId ? nodes.find(o => idOf(o) === nodeId) : nodes.length === 1 ? nodes[0] : undefined
      if (chosen) return walk(chosen, depth + 1)
      return null
    }
    if (typeof x === 'object') {
      const o = x as Record<string, unknown>
      for (const k of ['values', 'rows', 'records', 'result', 'data', 'history', 'points', 'samples', 'items', 'dataValues']) if (k in o) { const r = walk(o[k], depth + 1); if (r) return r }
    }
    return null
  }
  return (walk(raw, 0) || []).sort((a, b) => a.t - b.t)
}

function classify(v: unknown, m: AssetMap): StateClass {
  for (const [cls, vals] of Object.entries(m.states) as Array<[StateClass, Array<string | number>]>) {
    if (vals?.some(x => String(x).toLowerCase() === String(v).toLowerCase())) return cls
  }
  return 'unknown'
}

/** Counter increase across [from, to]: value at/just before `to` minus value at/just before `from`,
 *  adding back any resets (a drop means the counter restarted from zero). */
export function counterDelta(s: Sample[], from: number, to: number): { delta: number; resets: number; used: number } | null {
  const good = s.filter(x => isGood(x.q) && typeof x.v !== 'boolean' && Number.isFinite(Number(x.v)))
  const before = good.filter(x => x.t <= from)
  const start = before.length ? before[before.length - 1] : good.find(x => x.t >= from)
  const inWin = good.filter(x => x.t > (start?.t ?? from) && x.t <= to)
  if (!start) return null
  let total = 0, resets = 0, prev = Number(start.v)
  for (const x of inWin) {
    const v = Number(x.v)
    if (v >= prev) total += v - prev
    else { total += v; resets++ }
    prev = v
  }
  return { delta: total, resets, used: inWin.length + 1 }
}

export function computeOee(m: AssetMap, series: { count: Sample[]; scrap?: Sample[]; good?: Sample[]; state: Sample[]; reason?: Sample[] }, fromIso: string, toIso: string): OeeResult {
  const from = parseTime(fromIso), to = parseTime(toIso)
  const notes: string[] = []
  const excluded: Record<string, number> = {}, samples: Record<string, number> = {}, resets: Record<string, number> = {}
  for (const [k, s] of Object.entries(series)) if (s) { samples[k] = s.length; excluded[k] = s.filter(x => !isGood(x.q)).length }

  // States as a step function over the window; the value in force at `from` is the last sample before it.
  const st = series.state.filter(x => isGood(x.q))
  const rs = (series.reason || []).filter(x => isGood(x.q))
  const minutes: Record<StateClass, number> = { running: 0, down: 0, idle: 0, planned_stop: 0, unknown: 0 }
  const byReason = new Map<string, number>()
  const reasonAt = (t: number) => { let r = ''; for (const x of rs) { if (x.t <= t) r = String(x.v ?? ''); else break } return r }
  // Segments: the state in force at `from` (last sample at/before it), then every change inside.
  const atFrom = [...st].reverse().find(x => x.t <= from)
  const segs: Sample[] = []
  if (atFrom) segs.push({ ...atFrom, t: from })
  else notes.push('No machine state is known at the start of the window; the time before the first state sample is counted as unknown.')
  for (const x of st) if (x.t > from && x.t < to) segs.push(x)
  if (!atFrom) minutes.unknown += ((segs[0]?.t ?? to) - from) / 60000
  const gaps: string[] = []
  const lens: number[] = []
  for (let i = 0; i < segs.length; i++) {
    const a = segs[i].t, b = i + 1 < segs.length ? segs[i + 1].t : to
    if (b <= a) continue
    lens.push(b - a)
    const cls = classify(segs[i].v, m)
    minutes[cls] += (b - a) / 60000
    if (cls === 'down') {
      // a reason change inside a down segment splits it between reasons
      let s0 = a, r0 = reasonAt(a)
      for (const x of rs) if (x.t > a && x.t < b) { byReason.set(r0 || 'Unspecified', (byReason.get(r0 || 'Unspecified') || 0) + (x.t - s0) / 60000); s0 = x.t; r0 = String(x.v ?? '') }
      byReason.set(r0 || 'Unspecified', (byReason.get(r0 || 'Unspecified') || 0) + (b - s0) / 60000)
    }
  }
  if (lens.length > 3) {
    const sorted = [...lens].sort((x, y) => x - y), med = sorted[Math.floor(sorted.length / 2)]
    segs.forEach((x, i) => { const nx = i + 1 < segs.length ? segs[i + 1].t : to; if (nx - x.t > Math.max(med * 20, 4 * 3_600_000)) gaps.push(`No state change recorded for ${Math.round((nx - x.t) / 60000)} min from ${new Date(x.t).toISOString()} — check the tag is still updating.`) })
  }
  if (minutes.unknown > 0.5) notes.push(`${Math.round(minutes.unknown)} min had a state value not in the mapping (counted as unknown, excluded from availability).`)

  const c = counterDelta(series.count, from, to)
  if (!c) notes.push('No usable part-count samples in the window.')
  resets.count = c?.resets || 0
  const parts = c?.delta ?? 0
  let scrap: number | null = null
  if (series.scrap) { const sd = counterDelta(series.scrap, from, to); scrap = sd?.delta ?? null; resets.scrap = sd?.resets || 0 }
  let good = scrap != null ? parts - scrap : parts
  if (series.good) { const gd = counterDelta(series.good, from, to); if (gd) good = gd.delta }
  if (scrap == null && !series.good) notes.push('No scrap or good-part counter mapped: quality assumed 100%.')
  if (resets.count) notes.push(`Part counter reset ${resets.count} time(s) in the window; resets were added back.`)
  for (const [k, n] of Object.entries(excluded)) if (n > 0) notes.push(`${n} ${k} sample(s) had Bad/Uncertain quality (e.g. a comms outage) and were skipped; for counters, output across the gap comes from the counter difference.`)

  const windowMin = (to - from) / 60000
  const planned = windowMin - minutes.planned_stop - minutes.unknown
  const run = minutes.running
  const A = planned > 0 ? run / planned : null
  const P = run > 0 ? (parts * m.ideal_cycle_s / 60) / run : null
  const Q = parts > 0 ? good / parts : null
  if (P != null && P > 1.05) notes.push(`Performance above 100% (${(P * 100).toFixed(1)}%) — the ideal cycle time (${m.ideal_cycle_s} s) is probably too long.`)
  const r4 = (x: number | null) => x == null ? null : Math.round(x * 10000) / 10000
  const downTotal = [...byReason.values()].reduce((a, b) => a + b, 0)
  return {
    asset: m.name,
    window: { from: new Date(from).toISOString(), to: new Date(to).toISOString(), minutes: +windowMin.toFixed(2) },
    minutes: Object.fromEntries(Object.entries(minutes).map(([k, v]) => [k, +v.toFixed(2)])) as Record<StateClass, number>,
    planned_production_min: +planned.toFixed(2),
    parts, scrap, good, ideal_cycle_s: m.ideal_cycle_s,
    availability: r4(A), performance: r4(P), quality: r4(Q), oee: A != null && P != null && Q != null ? r4(A * P * Q) : null,
    downtime_by_reason: [...byReason.entries()].map(([reason, mins]) => ({ reason, minutes: +mins.toFixed(2), share_pct: downTotal ? +(100 * mins / downTotal).toFixed(1) : 0 })).sort((a, b) => b.minutes - a.minutes),
    data_quality: { samples, excluded_bad_or_uncertain: excluded, counter_resets: resets, gaps, notes },
  }
}
