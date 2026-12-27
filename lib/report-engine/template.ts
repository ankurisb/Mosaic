// lib/report-engine/template.ts
// Evaluates a report template (lib/report-templates/*.json) against datasets
// served by a backend mapping. Templates are written in business terms (lines,
// machines, periods, reasons) and repeat over whatever the tenant has on the day;
// they never name endpoints, field positions, tenants or machines.
import { loadDataset, mappingConstants, type DataMapping, type FetchJson, type Row } from './mapping'

export interface OptionSpec { default: unknown; choices?: unknown[]; label?: string }
export interface SectionSpec {
  type: 'kpi_compare' | 'bar' | 'downtime_reconciliation' | 'ai_commentary'
  title?: string
  width?: 'full' | 'half'
  dataset?: string
  where?: Record<string, unknown>
  machine?: 'last'
  value?: string
  values?: { field: string; label: string }[]
  compare?: 'previous_day'
  orientation?: 'horizontal' | 'vertical'
  stacked?: boolean
  category?: string
  series?: string
  agg?: 'sum' | 'max'
  scale?: number
  decimals?: number
  axis_label?: string
  rule_option?: string
  when_option?: string
  /** Order series by another dataset, e.g. shift periods by start time in the plant's day. */
  series_order?: { dataset: string; key: string; by: string }
}
export interface ReportTemplate {
  id: string
  title: string
  notes?: string
  date: 'yesterday' | 'today'
  options: Record<string, OptionSpec>
  repeat: 'lines'
  sections: SectionSpec[]
  after?: SectionSpec[]
}

export interface ChartModel {
  kind: 'bar'; title: string; width: 'full' | 'half'; orientation: 'horizontal' | 'vertical'; stacked: boolean
  categories: string[]; series: { name: string; values: number[] }[]; axisLabel?: string; decimals: number
}
export interface KpiModel { kind: 'kpi'; title: string; width: 'full' | 'half'; value: number | null; previous: number | null; date: string; previousDate: string; machine?: string }
export type SectionModel = ChartModel | KpiModel

export interface LineData {
  line_id: string
  line: string
  machines: { machine_id: string; machine: string; order: number }[]
  /** rows per dataset name for the report date, with line + machine columns added */
  rows: Record<string, Row[]>
  /** rows for the previous day (only datasets a kpi_compare needs, only its machine) */
  previous: Record<string, Row[]>
}
export interface Collected { date: string; previousDate: string; lines: LineData[]; constants: Record<string, string>; calls: number; shared: Record<string, Row[]> }

// ── dates ────────────────────────────────────────────────────────────────────
/** YYYY-MM-DD of `now` in a time zone. */
export function localDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}
export function addDays(ymd: string, n: number): string {
  const [y, m, d] = ymd.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}
/** The report date a template asks for, in the tenant's time zone. */
export function reportDate(template: ReportTemplate, now: Date, timeZone: string): string {
  const today = localDate(now, timeZone)
  return template.date === 'today' ? today : addDays(today, -1)
}

/** Effective options: template defaults overridden by the report's own settings. */
export function resolveOptions(template: ReportTemplate, given: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, spec] of Object.entries(template.options || {})) {
    const v = given[k]
    out[k] = v === undefined ? spec.default : v
    if (spec.choices && !spec.choices.includes(out[k])) throw new Error(`Option ${k} must be one of ${spec.choices.join(', ')}`)
  }
  return out
}

async function mapLimit<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]) }
  }))
  return out
}

// ── collection ───────────────────────────────────────────────────────────────
/**
 * Fetch everything the template needs: the lines, each line's machines, and per
 * machine every machine-scoped dataset its sections use. The previous day is
 * fetched only for a kpi_compare's machine.
 */
export async function collect(template: ReportTemplate, mapping: DataMapping, fetchJson: FetchJson, date: string, concurrency = 4): Promise<Collected> {
  const cache = new Map<string, Promise<unknown>>()
  let calls = 0
  const counted: FetchJson = (p) => { calls++; return fetchJson(p) }
  const previousDate = addDays(date, -1)
  const sections = [...template.sections, ...(template.after || [])]
  const machineDatasets = [...new Set(sections.map(s => s.dataset).filter((d): d is string => !!d && (mapping.datasets[d]?.scope || []).includes('machine_id')))]
  const kpi = template.sections.filter(s => s.type === 'kpi_compare' && s.compare === 'previous_day' && s.dataset)

  // Reference datasets used for ordering (e.g. the shift calendar): loaded once.
  // A failure here only loses the ordering, never the report.
  const shared: Record<string, Row[]> = {}
  for (const s of sections) {
    const ds = s.series_order?.dataset
    if (!ds || shared[ds] || !mapping.datasets[ds]) continue
    shared[ds] = await loadDataset(mapping, ds, { date }, counted, cache).catch(() => [])
  }

  const lineRows = await loadDataset(mapping, 'lines', { date }, counted, cache)
  const lines: LineData[] = []
  for (const l of lineRows) {
    const line_id = String(l.line_id), line = String(l.line)
    const machines = (await loadDataset(mapping, 'machines', { date, line_id }, counted, cache))
      .map(m => ({ machine_id: String(m.machine_id), machine: String(m.machine), order: Number(m.order) || 0 }))
    const rows: Record<string, Row[]> = {}
    const previous: Record<string, Row[]> = {}
    for (const ds of machineDatasets) {
      const per = await mapLimit(machines, concurrency, m =>
        loadDataset(mapping, ds, { date, line_id, machine_id: m.machine_id }, counted, cache)
          .then(rs => rs.map(r => ({ ...r, line, machine: m.machine, machine_order: m.order }))))
      rows[ds] = per.flat()
    }
    const last = machines.length ? machines.reduce((a, b) => (b.order >= a.order ? b : a)) : null
    if (last) {
      for (const s of kpi) {
        const ds = s.dataset!
        if (previous[ds]) continue
        previous[ds] = (await loadDataset(mapping, ds, { date: previousDate, line_id, machine_id: last.machine_id }, counted, cache))
          .map(r => ({ ...r, line, machine: last.machine, machine_order: last.order }))
      }
    }
    lines.push({ line_id, line, machines, rows, previous })
  }
  return { date, previousDate, lines, constants: mappingConstants(mapping), calls, shared }
}

// ── evaluation ───────────────────────────────────────────────────────────────
function resolveRef(v: unknown, constants: Record<string, string>): unknown {
  return typeof v === 'string' && v.startsWith('$') ? constants[v.slice(1)] ?? v : v
}
export function applyWhere(rows: Row[], where: Record<string, unknown> | undefined, constants: Record<string, string>): Row[] {
  if (!where) return rows
  return rows.filter(r => Object.entries(where).every(([k, cond]) => {
    if (cond && typeof cond === 'object' && 'not' in (cond as object)) return String(r[k]) !== String(resolveRef((cond as { not: unknown }).not, constants))
    return String(r[k]) === String(resolveRef(cond, constants))
  }))
}

/**
 * Named counting rules for event datasets. 'all' counts every row.
 * 'legacy_last_per_period' keeps only the last row (in the backend's own order)
 * for each machine and period: it reproduces the legacy FactoryOS/Zoho downtime
 * chart, which overwrote one record per station and shift.
 */
export function applyRule(rows: Row[], rule: unknown): Row[] {
  if (!rule || rule === 'all') return rows
  if (rule === 'legacy_last_per_period') {
    const last = new Map<string, Row>()
    for (const r of rows) last.set(`${r.machine}\u0000${r.period}`, r)
    const keep = new Set(last.values())
    return rows.filter(r => keep.has(r))
  }
  throw new Error(`Unknown counting rule "${String(rule)}"`)
}

const secs = (hhmm: unknown) => {
  const m = String(hhmm ?? '').match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/)
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0) : null
}
/**
 * Order names by a clock time from a reference dataset (e.g. shift periods by
 * start), counted from the start of the plant's day: the earliest start among
 * rows flagged is_shift (else the earliest start), wrapping past midnight, so a
 * 07:00 day reads Shift 1, Lunch, Shift 2 (19:00), Dinner (21:00), and a 07:00
 * shift-change after them. Names with no time keep their order, at the end.
 */
/** Start of the plant's day in seconds after midnight: the earliest is_shift start (else the earliest start). */
export function dayStartSeconds(ref: Row[], by = 'start'): number | null {
  const shifts = ref.filter(r => r.is_shift === true).map(r => secs(r[by])).filter((x): x is number => x != null)
  const all = ref.map(r => secs(r[by])).filter((x): x is number => x != null)
  const pick = shifts.length ? shifts : all
  return pick.length ? Math.min(...pick) : null
}

/** Seconds after local midnight of `now` in a time zone. */
export function localSeconds(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(now)
  const g = (t: string) => Number(parts.find(p => p.type === t)?.value || 0)
  return g('hour') * 3600 + g('minute') * 60 + g('second')
}

/**
 * Whether the plant day for `date` was still running at `now`: the day ends at
 * the next calendar day's day-start (e.g. 07:00), in the tenant's time zone.
 */
export function plantDayIncomplete(date: string, now: Date, timeZone: string, dayStart: number): boolean {
  const today = localDate(now, timeZone)
  if (today <= date) return true
  if (today === addDays(date, 1) && localSeconds(now, timeZone) < dayStart) return true
  return false
}

export function orderByClock(names: string[], ref: Row[], key: string, by: string): string[] {
  const when = new Map<string, number>()
  for (const r of ref) { const t = secs(r[by]); const k = String(r[key]); if (t != null && !when.has(k)) when.set(k, t) }
  if (!when.size) return names
  const shiftStarts = ref.filter(r => r.is_shift === true).map(r => secs(r[by])).filter((x): x is number => x != null)
  const dayStart = Math.min(...(shiftStarts.length ? shiftStarts : [...when.values()]))
  const rel = (n: string) => { const t = when.get(n); return t == null ? Infinity : (t - dayStart + 86400) % 86400 }
  const isShift = new Set(ref.filter(r => r.is_shift === true).map(r => String(r[key])))
  return names.map((n, i) => ({ n, i })).sort((a, b) =>
    rel(a.n) - rel(b.n) || Number(isShift.has(b.n)) - Number(isShift.has(a.n)) || a.i - b.i).map(x => x.n)
}

function title(t: string | undefined, line: string): string {
  return (t || '').replace(/\{line\}/g, line)
}

function aggregate(vals: number[], agg: 'sum' | 'max' | undefined): number {
  if (!vals.length) return 0
  return agg === 'max' ? Math.max(...vals) : vals.reduce((a, b) => a + b, 0)
}

/** Evaluate one data section for one line into a chart or KPI model. */
export function evaluateSection(s: SectionSpec, ld: LineData, c: Collected, options: Record<string, unknown>): SectionModel | null {
  const width = s.width || 'full'
  if (s.type === 'kpi_compare') {
    const machines = ld.machines
    if (!machines.length || !s.dataset || !s.value) return { kind: 'kpi', title: title(s.title, ld.line), width, value: null, previous: null, date: c.date, previousDate: c.previousDate }
    const last = machines.reduce((a, b) => (b.order >= a.order ? b : a))
    const pick = (rows: Row[] | undefined) => {
      const r = applyWhere((rows || []).filter(x => x.machine === last.machine), s.where, c.constants)
      return r.length ? Number(r[0][s.value!]) : null
    }
    return { kind: 'kpi', title: title(s.title, ld.line), width, value: pick(ld.rows[s.dataset]), previous: pick(ld.previous[s.dataset]), date: c.date, previousDate: c.previousDate, machine: last.machine }
  }
  if (s.type === 'bar') {
    let rows = applyWhere(ld.rows[s.dataset || ''] || [], s.where, c.constants)
    if (s.rule_option) rows = applyRule(rows, options[s.rule_option])
    const scale = s.scale ?? 1
    const cat = s.category || 'machine'
    // Machines keep line order; anything else keeps first-seen order.
    const categories: string[] = cat === 'machine' ? ld.machines.map(m => m.machine) : [...new Set(rows.map(r => String(r[cat])))]
    let series: { name: string; values: number[] }[]
    if (s.values?.length) {
      series = s.values.map(v => ({ name: v.label, values: categories.map(k => aggregate(rows.filter(r => String(r[cat]) === k).map(r => Number(r[v.field]) || 0), s.agg) * scale) }))
    } else {
      const sk = s.series || ''
      let names = sk === 'machine' ? ld.machines.map(m => m.machine).filter(n => rows.some(r => r.machine === n)) : [...new Set(rows.map(r => String(r[sk])))]
      if (s.series_order) names = orderByClock(names, c.shared[s.series_order.dataset] || [], s.series_order.key, s.series_order.by)
      series = names.map(n => ({ name: n, values: categories.map(k => aggregate(rows.filter(r => String(r[cat]) === k && String(r[sk]) === n).map(r => Number(r[s.value!]) || 0), s.agg) * scale) }))
    }
    return { kind: 'bar', title: title(s.title, ld.line), width, orientation: s.orientation || 'vertical', stacked: !!s.stacked, categories, series, axisLabel: s.axis_label, decimals: s.decimals ?? 0 }
  }
  return null
}

// ── downtime reconciliation (facts shared by the table and the commentary) ───
export interface DowntimeRecon {
  line: string
  total_h: number          // whole-day downtime from the period summary
  all_reasons_h: number    // every stop reason, summed
  chart_h: number          // what the chart shows under the chosen rule
  hidden_h: number         // all_reasons_h - chart_h
  reasons: { reason: string; all_h: number; chart_h: number }[]
}
const H = 1 / 3600
export function downtimeRecon(ld: LineData, c: Collected, rule: unknown): DowntimeRecon {
  const periods = applyWhere(ld.rows.machine_periods || [], { period: '$whole_day_period' }, c.constants)
  const events = ld.rows.downtime_events || []
  const chartRows = applyRule(events, rule)
  const sumBy = (rs: Row[]) => {
    const m = new Map<string, number>()
    for (const r of rs) m.set(String(r.reason), (m.get(String(r.reason)) || 0) + (Number(r.seconds) || 0) * H)
    return m
  }
  const all = sumBy(events), shown = sumBy(chartRows)
  const reasons = [...all.entries()].map(([reason, all_h]) => ({ reason, all_h, chart_h: shown.get(reason) || 0 })).sort((a, b) => b.all_h - a.all_h)
  const total = periods.reduce((a, r) => a + (Number(r.downtime_s) || 0) * H, 0)
  const allH = reasons.reduce((a, r) => a + r.all_h, 0)
  const chartH = reasons.reduce((a, r) => a + r.chart_h, 0)
  return { line: ld.line, total_h: total, all_reasons_h: allH, chart_h: chartH, hidden_h: allH - chartH, reasons }
}
