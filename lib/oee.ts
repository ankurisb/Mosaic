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
  tags: { count: string; scrap?: string; good?: string; state: string; reason?: string; energy?: string }
  /** Downtime reasons that are breakdowns, for MTBF/MTTR (e.g. ["Hydraulic fault", "Die crack"]).
   *  If unset, every unplanned down event counts as a failure (and the result says so). */
  failure_reasons?: string[]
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
  downtime_by_reason: Array<{ reason: string; minutes: number; share_pct: number; events: number }>
  /** Reliability: failures = down events whose reason is in failure_reasons (or all down events). */
  reliability: { failures: number; failure_minutes: number; mtbf_min: number | null; mttr_min: number | null; basis: string }
  /** From a cumulative energy meter tag (kWh), when mapped. */
  energy: { kwh: number; kwh_per_good_part: number | null; resets: number } | null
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
  const qKeys = ['status', 'q', 'quality', 'statusCode', 'status_code', 'StatusCode', 'Status']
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
      return { t: parseTime(pick(o, tKeys)), v: pick(o, vKeys), q: q == null ? undefined : (typeof q === 'object' ? String((q as { name?: string; Symbol?: string; symbol?: string }).name ?? (q as { Symbol?: string }).Symbol ?? (q as { symbol?: string }).symbol ?? JSON.stringify(q)) : String(q)) }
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
      for (const k of ['values', 'rows', 'records', 'result', 'results', 'data', 'history', 'points', 'samples', 'items', 'dataValues']) if (k in o) { const r = walk(o[k], depth + 1); if (r) return r }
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

export function computeOee(m: AssetMap, series: { count: Sample[]; scrap?: Sample[]; good?: Sample[]; state: Sample[]; reason?: Sample[]; energy?: Sample[] }, fromIso: string | number, toIso: string | number, opts: { failureReasons?: string[] } = {}): OeeResult {
  const from = parseTime(fromIso), to = parseTime(toIso)
  const notes: string[] = []
  const excluded: Record<string, number> = {}, samples: Record<string, number> = {}, resets: Record<string, number> = {}
  for (const [k, s] of Object.entries(series)) if (s) { samples[k] = s.length; excluded[k] = s.filter(x => !isGood(x.q)).length }

  // States as a step function over the window; the value in force at `from` is the last sample before it.
  const st = series.state.filter(x => isGood(x.q))
  const rs = (series.reason || []).filter(x => isGood(x.q))
  const minutes: Record<StateClass, number> = { running: 0, down: 0, idle: 0, planned_stop: 0, unknown: 0 }
  const byReason = new Map<string, number>()
  const eventsByReason = new Map<string, number>()
  const addEvent = (r: string) => eventsByReason.set(r || 'Unspecified', (eventsByReason.get(r || 'Unspecified') || 0) + 1)
  let prevCls: StateClass | null = null, prevReason = ''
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
      // a reason change inside a down segment splits it between reasons; each new reason is an event
      let s0 = a, r0 = reasonAt(a)
      // an event that was already in progress at the window start is still counted (it is in the window)
      if (prevCls !== 'down' || r0 !== prevReason) addEvent(r0)
      for (const x of rs) if (x.t > a && x.t < b) { byReason.set(r0 || 'Unspecified', (byReason.get(r0 || 'Unspecified') || 0) + (x.t - s0) / 60000); s0 = x.t; r0 = String(x.v ?? ''); addEvent(r0) }
      byReason.set(r0 || 'Unspecified', (byReason.get(r0 || 'Unspecified') || 0) + (b - s0) / 60000)
      prevReason = r0
    }
    prevCls = cls
  }
  if (lens.length > 3) {
    const sorted = [...lens].sort((x, y) => x - y), med = sorted[Math.floor(sorted.length / 2)]
    // A long stretch without a state change is normal for report-by-exception tags (a 9-hour clean run).
    // It is only suspicious when the part counter disagrees with the state over that stretch.
    segs.forEach((x, i) => {
      const nx = i + 1 < segs.length ? segs[i + 1].t : to
      if (nx - x.t <= Math.max(med * 20, 4 * 3_600_000)) return
      const mins = Math.round((nx - x.t) / 60000), at = new Date(x.t).toISOString(), cls = classify(x.v, m)
      const d = counterDelta(series.count, x.t, nx)
      if (!d) { gaps.push(`No state change recorded for ${mins} min from ${at}, and no part counter to cross-check — check the state tag is still updating.`); return }
      const expected = (nx - x.t) / 1000 / m.ideal_cycle_s
      if (cls === 'running' && d.delta < 0.05 * expected) gaps.push(`State says running for ${mins} min from ${at}, but only ${d.delta} parts were counted — the state tag may be stale.`)
      else if (cls !== 'running' && d.delta > 0.05 * expected) gaps.push(`State says ${cls.replace('_', ' ')} for ${mins} min from ${at}, but ${d.delta} parts were counted — the state tag may be stale.`)
    })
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

  let energy: OeeResult['energy'] = null
  if (series.energy?.length) {
    const e = counterDelta(series.energy, from, to)
    if (e) energy = { kwh: +e.delta.toFixed(3), kwh_per_good_part: good > 0 ? +(e.delta / good).toFixed(4) : null, resets: e.resets }
    if (e?.resets) notes.push(`Energy meter reset ${e.resets} time(s); resets were added back.`)
  }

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
    downtime_by_reason: [...byReason.entries()].map(([reason, mins]) => ({ reason, minutes: +mins.toFixed(2), share_pct: downTotal ? +(100 * mins / downTotal).toFixed(1) : 0, events: eventsByReason.get(reason) || 0 })).sort((a, b) => b.minutes - a.minutes),
    reliability: (() => {
      const fr = (opts.failureReasons?.length ? opts.failureReasons : m.failure_reasons || []).map(x => x.toLowerCase())
      const isF = (r: string) => !fr.length || fr.includes(r.toLowerCase())
      let failures = 0, fmin = 0
      for (const [r, n] of eventsByReason) if (isF(r)) failures += n
      for (const [r, mins] of byReason) if (isF(r)) fmin += mins
      return { failures, failure_minutes: +fmin.toFixed(2), mtbf_min: failures ? +(run / failures).toFixed(1) : null, mttr_min: failures ? +(fmin / failures).toFixed(1) : null,
        basis: fr.length ? `Failures = down events with reason ${fr.map(x => `"${x}"`).join(', ')}; MTBF = running minutes / failures; MTTR = failure downtime / failures.` : 'No failure reasons configured: every down event (including changeovers and waits) counts as a failure, so MTBF is understated. Pass failure_reasons to count only breakdowns.' }
    })(),
    energy,
    data_quality: { samples, excluded_bad_or_uncertain: excluded, counter_resets: resets, gaps, notes },
  }
}

// ---------------------------------------------------------------------------------------------
// Grouped OEE: one history read, many windows (per day / week / shift). Trend and shift questions
// ("daily OEE for the month", "which shift is worst") become one deterministic call instead of
// dozens of tool calls or the model re-deriving OEE from raw samples.

export interface ShiftDef { name: string; start: string; end: string }
export type GroupBy = 'day' | 'week' | 'shift'

export interface OeeGroupRow {
  key: string; from: string; to: string; partial: boolean
  oee: number | null; availability: number | null; performance: number | null; quality: number | null
  run_min: number; down_min: number; idle_min: number; planned_stop_min: number; planned_min: number
  parts: number; scrap: number | null; good: number
  kwh?: number; kwh_per_good_part?: number | null
  failures: number; failure_min: number
  top_downtime: Array<{ reason: string; minutes: number; events: number }>
}

const hm = (s: string) => { const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim()); if (!m || +m[1] > 24 || +m[2] > 59) throw new Error(`Shift time "${s}" must be HH:MM`); return (+m[1] * 60 + +m[2]) * 60000 }

/** Bucket boundaries in plant-local time (utcOffsetMin east of UTC), clipped to [from, to). */
export function buckets(from: number, to: number, by: GroupBy, opts: { shifts?: ShiftDef[]; utcOffsetMin?: number } = {}): Array<{ key: string; from: number; to: number; partial: boolean }> {
  const off = (opts.utcOffsetMin || 0) * 60000, DAY = 86_400_000
  const out: Array<{ key: string; from: number; to: number; partial: boolean }> = []
  const push = (key: string, a: number, b: number) => { const ca = Math.max(a, from), cb = Math.min(b, to); if (cb > ca) out.push({ key, from: ca, to: cb, partial: ca !== a || cb !== b }) }
  const localDay0 = Math.floor((from + off) / DAY) * DAY - off   // local midnight at/before from
  const dkey = (t: number) => new Date(t + off).toISOString().slice(0, 10)
  if (by === 'day') for (let d = localDay0; d < to; d += DAY) push(dkey(d), d, d + DAY)
  else if (by === 'week') {
    const dow = (new Date(localDay0 + off).getUTCDay() + 6) % 7   // Monday = 0
    for (let w = localDay0 - dow * DAY; w < to; w += 7 * DAY) push(`week of ${dkey(w)}`, w, w + 7 * DAY)
  } else {
    const shifts = opts.shifts || []
    if (!shifts.length) throw new Error('group_by "shift" needs shifts, e.g. [{"name":"A","start":"06:00","end":"14:00"}, …] in plant local time')
    for (let d = localDay0 - DAY; d < to; d += DAY) for (const s of shifts) {
      const a = d + hm(s.start); let b = d + hm(s.end); if (b <= a) b += DAY
      push(`${s.name} ${dkey(d)}`, a, b)
    }
    out.sort((x, y) => x.from - y.from)
  }
  return out
}

export function computeOeeGrouped(m: AssetMap, series: Parameters<typeof computeOee>[1], fromIso: string, toIso: string,
  g: { group_by: GroupBy; shifts?: ShiftDef[]; utc_offset_min?: number; failure_reasons?: string[] }) {
  const from = parseTime(fromIso), to = parseTime(toIso)
  const bs = buckets(from, to, g.group_by, { shifts: g.shifts, utcOffsetMin: g.utc_offset_min })
  if (bs.length > 400) throw new Error(`That is ${bs.length} groups; use a coarser grouping or a shorter window.`)
  const total = computeOee(m, series, from, to, { failureReasons: g.failure_reasons })
  const results = bs.map(b => ({ b, r: computeOee(m, series, b.from, b.to, { failureReasons: g.failure_reasons }) }))
  const row = (key: string, a: number, z: number, partial: boolean, rs: OeeResult[]): OeeGroupRow => {
    const sum = (f: (r: OeeResult) => number) => rs.reduce((s, r) => s + f(r), 0)
    const run = sum(r => r.minutes.running), planned = sum(r => r.planned_production_min), parts = sum(r => r.parts), good = sum(r => r.good)
    const scrap = rs.every(r => r.scrap == null) ? null : sum(r => r.scrap || 0)
    const A = planned > 0 ? run / planned : null, P = run > 0 ? parts * m.ideal_cycle_s / 60 / run : null, Q = parts > 0 ? good / parts : null
    const reasons = new Map<string, { minutes: number; events: number }>()
    for (const r of rs) for (const d of r.downtime_by_reason) { const x = reasons.get(d.reason) || { minutes: 0, events: 0 }; x.minutes += d.minutes; x.events += d.events; reasons.set(d.reason, x) }
    const kwh = rs.some(r => r.energy) ? sum(r => r.energy?.kwh || 0) : undefined
    const r4 = (x: number | null) => x == null ? null : Math.round(x * 10000) / 10000, r1 = (x: number) => +x.toFixed(1)
    return {
      key, from: new Date(a).toISOString(), to: new Date(z).toISOString(), partial,
      oee: A != null && P != null && Q != null ? r4(A * P * Q) : null, availability: r4(A), performance: r4(P), quality: r4(Q),
      run_min: r1(run), down_min: r1(sum(r => r.minutes.down)), idle_min: r1(sum(r => r.minutes.idle)), planned_stop_min: r1(sum(r => r.minutes.planned_stop)), planned_min: r1(planned),
      parts, scrap, good,
      ...(kwh != null ? { kwh: +kwh.toFixed(2), kwh_per_good_part: good > 0 ? +(kwh / good).toFixed(4) : null } : {}),
      failures: sum(r => r.reliability.failures), failure_min: r1(sum(r => r.reliability.failure_minutes)),
      top_downtime: [...reasons.entries()].map(([reason, x]) => ({ reason, minutes: r1(x.minutes), events: x.events })).sort((p, q) => q.minutes - p.minutes).slice(0, 5),
    }
  }
  // Per-instance rows stay compact (90 shift instances a month): reasons live in the totals and by_shift.
  const groups = results.map(({ b, r }) => {
    const x = row(b.key, b.from, b.to, b.partial, [r])
    const { top_downtime, idle_min, planned_stop_min, failure_min, to: _to, ...rest } = x
    return g.group_by === 'shift' ? { ...rest, ...(b.partial ? { to: x.to } : {}), ...(top_downtime[0] ? { top_reason: `${top_downtime[0].reason} (${top_downtime[0].minutes} min)` } : {}) }
      : { ...rest, to: x.to, idle_min, planned_stop_min, failure_min, top_downtime: top_downtime.slice(0, 3) }
  })
  let by_shift: OeeGroupRow[] | undefined
  if (g.group_by === 'shift') {
    by_shift = (g.shifts || []).map(s => {
      const rs = results.filter(x => x.b.key.startsWith(`${s.name} `))
      const row0 = row(s.name, from, to, rs.some(x => x.b.partial), rs.map(x => x.r))
      return { ...row0, shift: `${s.start}-${s.end}`, instances: rs.length, top_downtime: row0.top_downtime }
    })
  }
  const issues: string[] = []
  for (const { b, r } of results) for (const x of [...r.data_quality.gaps, ...r.data_quality.notes.filter(n => !/^No scrap or good-part counter/.test(n))]) issues.push(`${b.key}: ${x}`)
  return {
    asset: m.name, window: total.window, group_by: g.group_by, utc_offset_min: g.utc_offset_min || 0,
    ...(g.shifts ? { shifts: g.shifts } : {}),
    total: { ...row('total', from, to, false, [total]), downtime_by_reason: total.downtime_by_reason, reliability: total.reliability, energy: total.energy },
    ...(by_shift ? { by_shift } : {}),
    groups,
    data_quality: { notes: total.data_quality.notes, gaps: total.data_quality.gaps, per_group: issues.slice(0, 40), ...(issues.length > 40 ? { more_per_group_issues: issues.length - 40 } : {}) },
  }
}
