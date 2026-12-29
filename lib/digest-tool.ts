// lib/digest-tool.ts
// run_digest: chat and agents run a Digest template (e.g. the Daily Performance Summary) through the SAME
// engine a scheduled Digest uses (lib/report-engine), so a chat answer about that report has exactly the
// Digest's figures: fixed data collection from the backend mapping, numbers computed in code. The AI writes
// the words around the figures; it does not collect or compute them.
import { getDb } from './db'
import { jsonCol } from './json-col'

type Row = Record<string, unknown>
interface TemplateSection { type?: string; template_id?: string; service_id?: string; backend?: string; timezone?: string; options?: Record<string, unknown> }

export interface RunDigestCtx { allowedSources?: string[] }

const DATE = /^\d{4}-\d{2}-\d{2}$/

/** Digests (report templates) with a template section, for "which digests can I run?". */
async function templateDigests(): Promise<Array<{ id: string; name: string; section: TemplateSection }>> {
  const rows = await getDb()`SELECT id, name, sections FROM report_templates ORDER BY name` as unknown as Row[]
  const out: Array<{ id: string; name: string; section: TemplateSection }> = []
  for (const r of rows) {
    const secs = jsonCol<TemplateSection[]>(r.sections, [])
    const s = (Array.isArray(secs) ? secs : []).find(x => x?.type === 'template' && x.template_id && x.service_id)
    if (s) out.push({ id: String(r.id), name: String(r.name), section: s })
  }
  return out
}

async function inScope(serviceId: string, ctx: RunDigestCtx): Promise<boolean> {
  const allowed = ctx.allowedSources || []
  if (!allowed.length || allowed.includes(serviceId)) return true
  const conns = await getDb()`SELECT id FROM api_connections WHERE service_id = ${serviceId}` as unknown as Row[]
  return conns.some(c => allowed.includes(String(c.id)))
}

export async function runDigestTool(input: Record<string, unknown>, ctx: RunDigestCtx = {}): Promise<unknown> {
  const { TEMPLATES, renderTemplateReport } = await import('./report-engine')
  const digests = await templateDigests()
  const want = String(input.digest || '').trim()
  const svcWant = String(input.service_id || '').trim()
  const date = input.date ? String(input.date).trim() : undefined
  if (date && !DATE.test(date)) return { error: 'date must be YYYY-MM-DD.' }

  let section: TemplateSection | null = null, digestName = ''
  if (want) {
    const lc = want.toLowerCase()
    const hit = digests.find(d => d.id === want) || digests.find(d => d.name.toLowerCase() === lc)
      || (digests.filter(d => d.name.toLowerCase().includes(lc)).length === 1 ? digests.find(d => d.name.toLowerCase().includes(lc)) : undefined)
    if (!hit) {
      const close = digests.filter(d => d.name.toLowerCase().includes(lc))
      return { error: close.length > 1 ? `Several Digests match "${want}"; name one.` : `No Digest with a template section matches "${want}".`,
        digests: (close.length > 1 ? close : digests).map(d => ({ id: d.id, name: d.name, template: d.section.template_id })) }
    }
    section = hit.section; digestName = hit.name
  } else if (svcWant) {
    const t = String(input.template || 'daily-performance-summary')
    if (!TEMPLATES[t]) return { error: `Unknown Digest template "${t}". Available: ${Object.keys(TEMPLATES).join(', ')}.` }
    section = { type: 'template', template_id: t, service_id: svcWant, timezone: input.timezone ? String(input.timezone) : undefined }
  } else {
    return { note: 'Name a Digest (digest) or an API service (service_id). These Digests can be run:', digests: digests.map(d => ({ id: d.id, name: d.name, template: d.section.template_id })), templates: Object.keys(TEMPLATES) }
  }

  const serviceId = String(section.service_id)
  if (!(await inScope(serviceId, ctx))) return { error: 'That Digest reads a data source outside the sources you selected for this chat. Add it to the selected sources or clear the selection.', blocked: true, out_of_scope: true }
  const [svc] = await getDb()`SELECT label, operations_json FROM api_services WHERE id = ${serviceId} LIMIT 1` as unknown as Array<{ label: string; operations_json: unknown }>
  if (!svc) return { error: 'The API service for this Digest no longer exists.' }
  const backend = section.backend || jsonCol<{ profile?: string }>(svc.operations_json, {}).profile
  if (!backend) return { error: 'Mosaic has not recognised this API backend yet (open its API catalogue once with list_operations), so the Digest template cannot read it.' }

  const { callServiceApi } = await import('./tools')
  // Options from the Digest (e.g. the legacy downtime rule) unless the caller overrides them; never commentary here.
  const options: Record<string, unknown> = { ...(section.options || {}), ...((input.options && typeof input.options === 'object') ? input.options as Record<string, unknown> : {}), commentary: false }
  let out: Awaited<ReturnType<typeof renderTemplateReport>>
  try {
    out = await renderTemplateReport({
      template: String(section.template_id), mapping: backend,
      fetchJson: (p: string) => callServiceApi(serviceId, 'GET', p),
      timeZone: section.timezone || 'Asia/Kolkata', date, options, subtitle: svc.label,
    })
  } catch (e) {
    return { error: `The Digest could not be built: ${(e as Error).message}. Nothing is shown rather than a partial Digest; try again, or ask for a narrower question with call_api.` }
  }

  // Charts as tables: exactly the figures the Digest prints.
  const lines = out.models.map(m => ({
    line: m.line,
    sections: m.sections.map(s => s.kind === 'kpi'
      ? { title: s.title, kind: 'kpi', value: s.value, previous: s.previous, previous_date: s.previousDate, machine: s.machine }
      : { title: s.title, kind: 'chart', categories: s.categories, series: s.series.map(x => ({ name: x.name, values: x.values })), unit: s.axisLabel }),
  }))
  return {
    via: 'digest_engine',
    note: 'These figures come from the same engine and data mapping as the scheduled Digest: quote them as they are, do not recompute or estimate. Present them as tables or charts (render_chart). Say if partial is true.',
    digest: digestName || undefined, source: svc.label, template: section.template_id, date: out.date, partial: out.partial,
    rules: { downtime_rule: options.downtime_rule || 'all' },
    lines, per_machine_day: out.facts.lines.map(l => ({ line: l.line, output: l.output, output_previous_day: l.output_previous_day, downtime_h: l.downtime_h, downtime_by_reason_h: l.downtime_by_reason_h, machines: l.machines })),
    reconciliation: out.recon.length ? out.recon.map(r => ({ line: r.line, downtime_total_h: r.total_h, all_stop_reasons_h: r.all_reasons_h, in_reason_chart_h: r.chart_h, not_in_reason_chart_h: r.hidden_h })) : undefined,
    api_calls: out.calls,
    pdf: digestName ? (date ? `Digests → "${digestName}" → Run now builds the PDF for its default date (the previous plant day), not necessarily ${out.date}. Do not tell the user it can be set to another date there.` : `The PDF of this Digest is under Digests → "${digestName}" (Run now).`) : undefined,
  }
}
