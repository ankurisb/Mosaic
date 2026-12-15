// lib/api-date-range.ts
// Pure helpers for call_api's `dates` fan-out: many plant APIs (FactoryOS daily
// summary, OEE-by-day…) answer ONE day per call, so a 30-day trend cost 30 tool
// calls and agents sampled 2 random days instead. call_api can now take
// { dates: { param, from, to } } and fetch every day server-side in one tool call.

export const MAX_RANGE_DAYS = 31

export interface DateRange { param: string; from: string; to: string }

const ISO = /^\d{4}-\d{2}-\d{2}$/

/** Inclusive list of ISO dates, or an error string. Capped at MAX_RANGE_DAYS. */
export function expandDates(r: DateRange): string[] | string {
  if (!r || !r.param || !ISO.test(String(r.from)) || !ISO.test(String(r.to))) return 'dates needs { param, from: "YYYY-MM-DD", to: "YYYY-MM-DD" }'
  const a = new Date(r.from + 'T00:00:00Z'), b = new Date(r.to + 'T00:00:00Z')
  if (isNaN(+a) || isNaN(+b) || a > b) return 'dates.from must be on or before dates.to'
  const out: string[] = []
  for (let d = a; d <= b && out.length < MAX_RANGE_DAYS; d = new Date(+d + 86_400_000)) out.push(d.toISOString().slice(0, 10))
  return out
}

/** Set/replace one query parameter on a relative path (keeps the rest). */
export function withQueryParam(path: string, key: string, value: string): string {
  const [base, qs = ''] = String(path || '').split('?')
  const params = new URLSearchParams(qs)
  params.set(key, value)
  return `${base}?${params.toString()}`
}

/**
 * Keep only the parts of a response that mention `match` (case-insensitive) —
 * e.g. one machine's row out of a plant-wide daily summary. Arrays are filtered
 * element-wise (recursing into common record envelopes); scalars pass through.
 */
export function filterByMatch(data: unknown, match: string): unknown {
  const m = match.trim().toLowerCase()
  if (!m) return data
  const hit = (v: unknown) => JSON.stringify(v ?? '').toLowerCase().includes(m)
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 4) return v
    if (Array.isArray(v)) return v.filter(hit).map(x => walk(x, depth + 1))
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const [k, val] of Object.entries(o)) out[k] = Array.isArray(val) || (val && typeof val === 'object') ? walk(val, depth + 1) : val
      return out
    }
    return v
  }
  return walk(data, 0)
}

/** Drop explicit paging params so the fan-out's per-day calls auto-page through ALL rows
 *  (a model-supplied page=1 disables auto-pagination and hid VMC-89 on page 2). */
export function withoutPaging(path: string): string {
  const [base, qs = ''] = String(path || '').split('?')
  if (!qs) return base
  const params = new URLSearchParams(qs)
  params.delete('page')
  const q = params.toString()
  return q ? `${base}?${q}` : base
}
