// lib/report-engine/index.ts
// Template reports: a report template (business terms) + a backend data mapping
// (endpoints and field positions, as data) + named options → report HTML.
// Nothing here knows any particular backend, tenant, line or machine.
import { collect, evaluateSection, resolveOptions, reportDate, downtimeRecon, dayStartSeconds, plantDayIncomplete, type ReportTemplate, type SectionModel, type Collected, type KpiModel, type DowntimeRecon } from './template'
import type { DataMapping, FetchJson } from './mapping'
import { addDays } from './template'
import { renderBarChart, fmtNum } from './svg-chart'
import { buildFacts, commentaryPrompt, untracedNumbers, type ReportFacts } from './commentary'
import dailyPerformance from '../report-templates/daily-performance-summary.json'
import factoryosV1Mapping from '../backend-profiles/factoryos-v1.mapping.json'

export const TEMPLATES: Record<string, ReportTemplate> = {
  [dailyPerformance.id]: dailyPerformance as unknown as ReportTemplate,
}
export const MAPPINGS: Record<string, DataMapping> = {
  [factoryosV1Mapping.profile]: factoryosV1Mapping as unknown as DataMapping,
}

export interface TemplateReportInput {
  template: string            // template id
  mapping: string             // backend profile id
  fetchJson: FetchJson        // GET a path on the tenant's API (read-only client)
  timeZone: string            // tenant time zone, for "yesterday"
  date?: string               // explicit YYYY-MM-DD (re-runs, golden checks)
  options?: Record<string, unknown>
  subtitle?: string           // e.g. the tenant / plant name
  now?: Date
  generate?: (prompt: string) => Promise<string>   // LLM call for the commentary; omitted = no commentary
}
export interface TemplateReportOutput {
  title: string
  date: string
  html: string
  models: { line: string; sections: SectionModel[] }[]
  recon: DowntimeRecon[]
  facts: ReportFacts
  commentary?: { text: string; untraced: string[] }
  calls: number
  partial: boolean
}

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function renderKpi(k: KpiModel): string {
  const v = k.value, p = k.previous
  const delta = v != null && p != null ? v - p : null
  const colour = delta == null ? '#6B7280' : delta >= 0 ? '#15803D' : '#B91C1C'
  const arrow = delta == null ? '' : delta >= 0 ? '▲' : '▼'
  return `<div class="tr-kpi"><div class="tr-kpi-label">${esc(k.title)}</div>
    <div class="tr-kpi-value">${v == null ? '—' : fmtNum(v, 0)}</div>
    <div class="tr-kpi-prev" style="color:${colour}">${arrow} ${p == null ? 'no data' : `${fmtNum(p, 0)} on ${esc(k.previousDate)}`}${delta != null ? ` (${delta >= 0 ? '+' : ''}${fmtNum(delta, 0)})` : ''}</div></div>`
}

function renderRecon(recon: DowntimeRecon[]): string {
  const rows = recon.map(r => {
    const omitted = r.reasons.map(x => ({ reason: x.reason, h: x.all_h - x.chart_h })).filter(x => x.h >= 0.05).sort((a, b) => b.h - a.h).slice(0, 4)
    return `<tr><td>${esc(r.line)}</td><td class="n">${fmtNum(r.total_h, 2)}</td><td class="n">${fmtNum(r.all_reasons_h, 2)}</td><td class="n">${fmtNum(r.chart_h, 2)}</td><td class="n"><b>${fmtNum(r.hidden_h, 2)}</b></td>
      <td>${omitted.map(o => `${esc(o.reason)} ${fmtNum(o.h, 2)} h`).join('; ') || '—'}</td></tr>`
  }).join('')
  const tot = (f: (r: DowntimeRecon) => number) => fmtNum(recon.reduce((a, r) => a + f(r), 0), 2)
  return `<table class="tr-table"><thead><tr><th>Line</th><th class="n">Downtime, 24 h split (h)</th><th class="n">All stop reasons (h)</th><th class="n">In the reason charts (h)</th><th class="n">Not shown (h)</th><th>Largest omissions</th></tr></thead>
    <tbody>${rows}<tr class="tot"><td>Total</td><td class="n">${tot(r => r.total_h)}</td><td class="n">${tot(r => r.all_reasons_h)}</td><td class="n">${tot(r => r.chart_h)}</td><td class="n"><b>${tot(r => r.hidden_h)}</b></td><td></td></tr></tbody></table>
    <div class="tr-note">The downtime-reason charts above follow the legacy rule of the existing report (only the last stop reason per machine per shift), so they can be compared with it. "All stop reasons" counts every stop and agrees with the 24-hour split.</div>`
}

const STYLE = `<style>
.tr-line{break-inside:auto;margin:0 0 18px}
.tr-line h2{font-size:17px;margin:18px 0 8px;padding:6px 10px;background:#17475E;color:#fff;border-radius:4px;break-after:avoid}
.tr-commentary{break-inside:avoid}
.tr-row{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-start;margin-bottom:12px;break-inside:avoid}
.tr-cell{box-sizing:border-box;border:1px solid #D1D5DB;border-radius:8px;padding:10px 12px;break-inside:avoid}
.tr-cell.full{flex:1 1 100%}.tr-cell.half{flex:1 1 calc(50% - 6px);max-width:calc(50% - 6px)}
.tr-cell h3{font-size:13px;margin:0 0 6px;color:#111827}
.tr-kpi-label{font-size:15px;font-weight:700;color:#111827}.tr-kpi-value{font-size:34px;font-weight:800;line-height:1.1;margin:2px 0}.tr-kpi-prev{font-size:12px;font-weight:600}
.tr-table{width:100%;border-collapse:collapse;font-size:11px}.tr-table th,.tr-table td{border-bottom:1px solid #E5E7EB;padding:5px 6px;text-align:left;vertical-align:top}.tr-table .n{text-align:right;white-space:nowrap}.tr-table tr.tot td{border-top:2px solid #9CA3AF;font-weight:700}
.tr-note{font-size:10.5px;color:#4B5563;margin-top:6px;line-height:1.5}
.tr-commentary p{margin:0 0 9px;line-height:1.6;font-size:12.5px}
.tr-flag{font-size:10.5px;color:#92400E;background:#FEF3C7;border-radius:4px;padding:6px 8px;margin-top:6px}
.chart-empty{font-size:11px;color:#6B7280;padding:24px 0;text-align:center}
.tr-pagebreak{break-before:page}
</style>`

/** Build a template report. Throws on a missing template/mapping or a failed data call. */
export async function renderTemplateReport(input: TemplateReportInput): Promise<TemplateReportOutput> {
  const template = TEMPLATES[input.template]
  if (!template) throw new Error(`Unknown report template "${input.template}"`)
  const mapping = MAPPINGS[input.mapping]
  if (!mapping) throw new Error(`No data mapping for backend "${input.mapping}"`)
  const options = resolveOptions(template, input.options)
  const date = input.date || reportDate(template, input.now || new Date(), input.timeZone)

  const c: Collected = await collect(template, mapping, input.fetchJson, date)
  const rule = options.downtime_rule
  const legacy = rule === 'legacy_last_per_period'

  const models = c.lines.map(ld => ({ line: ld.line, sections: template.sections.map(s => evaluateSection(s, ld, c, options)).filter((m): m is SectionModel => !!m) }))
  const recon = c.lines.map(ld => downtimeRecon(ld, c, rule))
  const kpis = new Map(models.map(m => {
    const k = m.sections.find(s => s.kind === 'kpi') as KpiModel | undefined
    return [m.line, { value: k?.value ?? null, previous: k?.previous ?? null }]
  }))
  const facts = buildFacts(c, kpis, recon, legacy)
  // A day whose plant day had not ended when the report was built is incomplete:
  // say so on the page and to the commentary, never present it as a full day.
  const ds = dayStartSeconds(c.shared.shift_periods || [])
  const hhmm = ds == null ? '' : `${String(Math.floor(ds / 3600)).padStart(2, '0')}:${String(Math.floor((ds % 3600) / 60)).padStart(2, '0')}`
  const partial = plantDayIncomplete(date, input.now || new Date(), input.timeZone, ds ?? 0)
  if (partial) facts.partial_day = { generated_before: `${hhmm || '00:00'} on ${addDays(date, 1)} (${input.timeZone})` }

  const parts: string[] = [STYLE]
  if (partial) parts.push(`<div class="tr-flag" style="font-size:12.5px;margin:0 0 10px"><b>Incomplete day.</b> This report was built before the plant day for ${esc(date)} ended (${esc(facts.partial_day!.generated_before)}), so its figures cover only part of the day. The scheduled report after the day ends is the one to use.</div>`)
  parts.push(`<div style="font-size:12px;color:#4B5563;margin:-6px 0 10px">${esc(input.subtitle || '')}${input.subtitle ? ' · ' : ''}Report date <b>${esc(date)}</b> · ${c.lines.length} lines · ${c.lines.reduce((a, l) => a + l.machines.length, 0)} machines</div>`)
  const lineParts: string[] = []
  models.forEach((m) => {
    // Rows: a full-width section is its own block; consecutive half-width sections
    // pair up in a flex row. Chromium will not split one flex row across pages, so
    // one big row per line pushed whole lines onto the next page.
    const cell = (s: SectionModel) => s.kind === 'kpi'
      ? `<div class="tr-cell ${s.width}">${renderKpi(s)}</div>`
      : `<div class="tr-cell ${s.width}"><h3>${esc(s.title)}</h3>${renderBarChart(s)}</div>`
    const rows: string[] = []
    for (let j = 0; j < m.sections.length; j++) {
      const s = m.sections[j], nx = m.sections[j + 1]
      if (s.width === 'half' && nx && nx.width === 'half') { rows.push(`<div class="tr-row">${cell(s)}${cell(nx)}</div>`); j++ }
      else rows.push(`<div class="tr-row">${cell(s)}</div>`)
    }
    lineParts.push(`<div class="tr-line tr-pagebreak"><h2>${esc(m.line)}</h2>${rows.join('')}</div>`)
  })
  // Order: header, commentary (an executive summary on the first page), one page
  // per line, then the reconciliation.
  const top: string[] = [], bottom: string[] = []

  let commentary: TemplateReportOutput['commentary']
  for (const s of template.after || []) {
    if (s.when_option && !options[s.when_option]) continue
    if (s.type === 'downtime_reconciliation') {
      if (!legacy) continue
      bottom.push(`<div class="tr-line tr-pagebreak"><h2>${esc(s.title || 'Downtime reconciliation')}</h2><div class="tr-cell full">${renderRecon(recon)}</div></div>`)
    }
    if (s.type === 'ai_commentary' && input.generate) {
      let text = ''
      try { text = (await input.generate(commentaryPrompt(facts))).trim() } catch (e) { text = '' ; commentary = { text: '', untraced: [`Commentary could not be generated: ${(e as Error).message}`] } }
      if (text) {
        const untraced = untracedNumbers(text, facts)
        commentary = { text, untraced }
        const paras = text.split(/\n{2,}|\n(?=[-•*]\s)/).map(p => p.trim()).filter(Boolean).map(p => `<p>${esc(p.replace(/^[-•*]\s+/, ''))}</p>`).join('')
        const flag = untraced.length ? `<div class="tr-flag">Figures in this commentary that could not be traced to the report data: ${esc(untraced.join(', '))}. Check them before relying on them.</div>` : ''
        top.push(`<div class="tr-line"><h2>${esc(s.title || 'AI commentary')}</h2><div class="tr-cell full tr-commentary">${paras}${flag}<div class="tr-note">Written by AI from this report's own figures; every number is checked against them.</div></div></div>`)
      } else if (!commentary) {
        commentary = { text: '', untraced: ['Commentary could not be generated: the model returned no text.'] }
        top.push(`<div class="tr-line"><h2>${esc(s.title || 'AI commentary')}</h2><div class="tr-cell full"><div class="tr-flag">${esc(commentary.untraced[0])}</div></div></div>`)
      } else if (commentary?.untraced.length) {
        top.push(`<div class="tr-line"><h2>${esc(s.title || 'AI commentary')}</h2><div class="tr-cell full"><div class="tr-flag">${esc(commentary.untraced[0])}</div></div></div>`)
      }
    }
  }
  parts.push(...top, ...lineParts, ...bottom)
  return { title: template.title, date, html: parts.join('\n'), models, recon, facts, commentary, calls: c.calls, partial }
}
