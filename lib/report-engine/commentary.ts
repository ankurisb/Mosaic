// lib/report-engine/commentary.ts
// Grounded AI commentary for a template report. The model gets a compact FACTS
// object computed from the report's own data and must quote numbers only from
// it; every number in the answer is then checked against the facts, and any it
// cannot trace is listed under the commentary rather than silently trusted.
import type { Collected, DowntimeRecon } from './template'
import { applyWhere } from './template'

const r1 = (v: number) => Math.round(v * 10) / 10
const r2 = (v: number) => Math.round(v * 100) / 100

export interface LineFacts {
  line: string
  output: number | null
  output_previous_day: number | null
  output_change: number | null
  output_change_pct: number | null
  downtime_h: number
  downtime_by_reason_h: { reason: string; hours: number }[]
  downtime_not_in_legacy_chart_h?: number
  machines: { machine: string; good: number; downtime_h: number; cycle_h: number; setup_h: number; availability_pct: number; oee_pct: number }[]
}
export interface ReportFacts { date: string; previous_date: string; plant_output_note: string; lines: LineFacts[]; legacy_rule_in_use: boolean; partial_day?: { generated_before: string } }

export function buildFacts(c: Collected, kpis: Map<string, { value: number | null; previous: number | null }>, recon: DowntimeRecon[], legacy: boolean): ReportFacts {
  const lines: LineFacts[] = c.lines.map(ld => {
    const k = kpis.get(ld.line) || { value: null, previous: null }
    const change = k.value != null && k.previous != null ? k.value - k.previous : null
    const rc = recon.find(r => r.line === ld.line)
    const day = applyWhere(ld.rows.machine_periods || [], { period: '$whole_day_period' }, c.constants)
    return {
      line: ld.line,
      output: k.value,
      output_previous_day: k.previous,
      output_change: change,
      output_change_pct: change != null && k.previous ? r1((change / k.previous) * 100) : null,
      downtime_h: r2(rc ? rc.total_h : 0),
      downtime_by_reason_h: (rc?.reasons || []).filter(x => x.all_h >= 0.01).slice(0, 8).map(x => ({ reason: x.reason, hours: r2(x.all_h) })),
      ...(legacy && rc ? { downtime_not_in_legacy_chart_h: r2(rc.hidden_h) } : {}),
      machines: ld.machines.map(m => {
        const row = day.find(r => r.machine === m.machine) || {}
        const n = (f: string) => Number((row as Record<string, unknown>)[f]) || 0
        return { machine: m.machine, good: n('good'), downtime_h: r2(n('downtime_s') / 3600), cycle_h: r2(n('cycle_s') / 3600), setup_h: r2(n('setup_s') / 3600), availability_pct: r1(n('availability')), oee_pct: r1(n('oee')) }
      }),
    }
  })
  return { date: c.date, previous_date: c.previousDate, plant_output_note: 'Line output is the good count of the last machine on the line.', lines, legacy_rule_in_use: legacy }
}

export function commentaryPrompt(facts: ReportFacts): string {
  return [
    'You are writing the commentary section of a daily manufacturing performance report for plant managers.',
    'Use ONLY the numbers in FACTS below. Do not calculate new figures except simple differences already implied; prefer the provided change and percentage fields. Round hours to one decimal place.',
    'Cover, in this order: (1) overall picture for the day; (2) each line in one or two sentences: output against the previous day, the main downtime reasons, the machine holding the line back; (3) the two or three actions most worth taking today.',
    facts.legacy_rule_in_use
      ? 'The downtime-by-reason charts in this report follow the legacy rule (only the last reason per machine per shift), so they under-count. Where downtime_not_in_legacy_chart_h is large, say how many hours the charts do not show and which reasons they are, using downtime_by_reason_h (that list is complete).'
      : '',
    facts.partial_day
      ? `IMPORTANT: this report was generated before the plant day ended (it ends at ${facts.partial_day.generated_before}). Figures for the day are incomplete. Say so first, do not describe falls in output or high downtime as performance problems, and keep actions to checking the full-day report.`
      : '',
    'Plain text, short paragraphs, no markdown headers, no tables, at most 250 words. Name lines and machines exactly as in FACTS.',
    '',
    'FACTS:',
    JSON.stringify(facts),
  ].filter(Boolean).join('\n')
}

/** Every number present in the facts (and simple roundings of it). */
function factNumbers(facts: unknown, out: number[] = []): number[] {
  if (typeof facts === 'number' && Number.isFinite(facts)) out.push(facts)
  else if (Array.isArray(facts)) facts.forEach(f => factNumbers(f, out))
  else if (facts && typeof facts === 'object') Object.values(facts).forEach(f => factNumbers(f, out))
  return out
}

/**
 * Numbers in the text that do not match any fact (to the precision written, or
 * as an absolute value of a change). Dates, years, ordinal list markers and
 * numbers inside names that appear in the facts (machine names like "OP20-2")
 * are ignored.
 */
export function untracedNumbers(text: string, facts: ReportFacts): string[] {
  const nums = factNumbers(facts)
  const names = JSON.stringify(facts).match(/"(?:line|machine|reason)":"[^"]*"/g)?.map(s => s.split(':"')[1].slice(0, -1)) || []
  const MON = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\\.?'
  let scrub = text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MON}(?:\\s+\\d{4})?`, 'gi'), ' ')   // 26 December (2026)
    .replace(new RegExp(`\\b${MON}\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?`, 'gi'), ' ')  // December 26(, 2026)
  for (const n of names.sort((a, b) => b.length - a.length)) if (/\d/.test(n)) scrub = scrub.split(n).join(' ')
  const out: string[] = []
  const re = /(?<![\w.])-?\d[\d,]*(?:\.\d+)?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(scrub))) {
    const raw = m[0]
    const v = Number(raw.replace(/,/g, ''))
    if (!Number.isFinite(v)) continue
    if (/^(19|20)\d\d$/.test(raw)) continue
    if (v >= 1 && v <= 3 && !raw.includes('.') && /^\s*[).:]/.test(scrub.slice(m.index + raw.length, m.index + raw.length + 2))) continue
    const dec = (raw.split('.')[1] || '').length
    const tol = dec === 0 ? 0.5 : 0.5 * Math.pow(10, -dec) + 1e-9
    const ok = nums.some(f => Math.abs(Math.abs(f) - Math.abs(v)) <= tol)
    if (!ok) out.push(raw)
  }
  return [...new Set(out)]
}
