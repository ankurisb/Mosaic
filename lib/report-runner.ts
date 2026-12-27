// lib/report-runner.ts
// Shared report generation logic — used by the API route (manual run)
// and the scheduler (scheduled run). Keeps both paths in sync.

import { getDb }            from './db'
import { nowExpr } from '@/lib/db'
import { renderHtmlToPdf, htmlShell } from './pdf-renderer'
import Anthropic            from '@anthropic-ai/sdk'
import { runMessageBatch }  from './anthropic-batch'
import type { BatchCapableClient } from './anthropic-batch'
import { getDefaultModelId, getAiClient } from './models'
import { localeSystemDirectives, getLocaleSettings } from './locale'
import { fmtDate, fmtDateTime } from './format'
import { getKey } from './keys'
import { writeFile, mkdir } from 'fs/promises'
import { join }             from 'path'

export interface ReportSection {
  id: string
  type: 'kpi' | 'table' | 'chart' | 'ai_narrative' | 'text' | 'template'
  title: string
  source_type: 'database' | 'api' | 'none'
  source_id: string            // db_connection id, or api_connection id (aligned with rules)
  saved_query_id?: string      // DB sections reference a saved query instead of inline SQL
  query: string                // legacy inline SQL / API path (kept for back-compat)
  match_mode?: string
  width?: 'full' | 'half' | 'third'   // layout: how wide the section is in its row
  ai_prompt: string
  content: string
  chart_type?: string
  // type 'template': a whole report built from a report template + the backend's
  // data mapping (lib/report-engine). service_id is the tenant's API service.
  template_id?: string
  service_id?: string
  backend?: string                    // backend profile id; default: the one discovery recognised
  options?: Record<string, unknown>   // template options (e.g. downtime_rule)
  timezone?: string                   // tenant time zone for "yesterday" (default Asia/Kolkata)
  report_date?: string                // fixed YYYY-MM-DD (re-runs); default from the template
}

type Row = Record<string, unknown>

const REPORTS_DIR = join(process.cwd(), 'data', 'reports')

// ── Query executor ────────────────────────────────────────────────────────────

async function executeSection(section: ReportSection): Promise<{ rows: Row[]; error?: string }> {
  if (section.source_type === 'none' || !section.source_id) {
    return { rows: [] }
  }
  try {
    const { runTool } = await import('./tools')
    const { extractRows } = await import('./condition-eval')
    const sql = getDb()

    if (section.source_type === 'database') {
      // Resolve the section's saved query to SQL (aligned with rules); fall back to
      // legacy inline SQL so pre-migration templates still run.
      let querySql = section.query
      if (section.saved_query_id) {
        const sq = await sql`SELECT query FROM saved_queries WHERE id = ${section.saved_query_id} LIMIT 1` as unknown as { query: string }[]
        if (sq.length) querySql = sq[0].query
      }
      if (!querySql) return { rows: [] }
      const result = await runTool('query_database', {
        connection_id: section.source_id,
        sql: querySql,
      }) as { rows?: Row[]; error?: string }
      return { rows: result.rows || [], error: result.error }
    }

    if (section.source_type === 'api') {
      // Aligned with rules: source_id is an api_connection id (carries its endpoint).
      // Use call_api + robust extractRows (handles OData/wrappers via the connection's
      // pagination_data_path) instead of the old ad-hoc value/results/data peek.
      const [conn] = await sql`SELECT pagination_data_path FROM api_connections WHERE id = ${section.source_id} LIMIT 1` as unknown as { pagination_data_path: string | null }[]
      if (!conn) return { rows: [], error: 'API connection not found — re-select the API source for this section.' }
      const data = await runTool('call_api', {
        connection_id: section.source_id,
        method: 'GET',
        path: (section.query || '').trim(),
      })
      return { rows: extractRows(data, conn.pagination_data_path || undefined, true).slice(0, 200) }
    }
  } catch (e) {
    return { rows: [], error: (e as Error).message }
  }
  return { rows: [] }
}

// ── AI narrative ──────────────────────────────────────────────────────────────

// Single source of truth for the narrative request shape, so the synchronous
// path and the Phase 8 batch path produce identical prompts/output.
function narrativeParams(prompt: string, rows: Row[], model: string, localeDir = '') {
  const dataStr = rows.length > 0
    ? `\n\nData (${rows.length} rows):\n${JSON.stringify(rows.slice(0, 50), null, 2)}`
    : '\n\n(No data returned from query)'
  const sys = localeDir.trim()
  return {
    // Model resolved dynamically (lib/models) — not hardcoded.
    model,
    // Room for adaptive thinking: newer models may think first, and a small budget
    // can be spent entirely on thinking, leaving no text at all.
    max_tokens: 4000,
    ...(sys ? { system: sys } : {}),
    messages: [{
      role: 'user' as const,
      content: `${prompt}${dataStr}\n\nRespond with a concise, professional narrative in plain text (no markdown headers, no bullet points). 2–4 paragraphs maximum.`,
    }],
  }
}

async function generateNarrative(prompt: string, rows: Row[]): Promise<string> {
  const client = await getAiClient()
  const localeDir = await localeSystemDirectives()
  const msg = await client.messages.create(narrativeParams(prompt, rows, await getDefaultModelId(), localeDir))
  return (msg.content as Array<{ type: string; text?: string }>).filter(b => b.type === 'text').map(b => b.text || '').join('\n').trim()
}

// Phase 8 (gated by REPORTS_USE_BATCHES): generate several narratives in one
// Message Batch (~50% cheaper) for offline/scheduled report runs. Returns
// id -> { rows, text }; text is '' when that request errored so the caller can
// fall back to a synchronous call reusing the already-fetched rows. On any batch
// failure/timeout it throws, and runReport falls back to the per-section path.
const REPORTS_USE_BATCHES = process.env.REPORTS_USE_BATCHES === '1'

async function precomputeNarrativesViaBatch(
  aiSections: ReportSection[],
): Promise<Map<string, { rows: Row[]; text: string }>> {
  // Fetch each section's data once (reused on fallback — never queried twice).
  const executed = await Promise.all(
    aiSections.map(async (s) => ({ s, rows: (await executeSection(s)).rows })),
  )
  const model = await getDefaultModelId()
  const localeDir = await localeSystemDirectives()
  const requests = executed.map(({ s, rows }) => ({ custom_id: s.id, params: narrativeParams(s.ai_prompt, rows, model, localeDir) }))
  // The Message Batches API is Anthropic-direct only (Bedrock/Foundry don't expose
  // it). This path is env-gated (REPORTS_USE_BATCHES) and any failure falls back to
  // the per-section generateNarrative() above, which is provider-aware — so on a
  // Bedrock/Foundry box with no direct key this simply throws and the fallback runs.
  const client = new Anthropic({ apiKey: (await getKey('ANTHROPIC_API_KEY')) || undefined }) as unknown as BatchCapableClient
  const results = await runMessageBatch(client, requests, { pollMs: 4000, timeoutMs: 5 * 60_000 })
  return new Map(executed.map(({ s, rows }) => [s.id, { rows, text: results.get(s.id)?.text ?? '' }]))
}

// ── HTML renderers ────────────────────────────────────────────────────────────

function renderKpi(rows: Row[]): string {
  if (!rows.length) return `<div class="insight">No data returned.</div>`
  const cards = Object.entries(rows[0]).map(([k, v]) => `
    <div class="kpi">
      <div class="kpi-label">${k.replace(/_/g, ' ')}</div>
      <div class="kpi-value">${v ?? '—'}</div>
    </div>`).join('')
  return `<div class="kpi-grid">${cards}</div>`
}

function renderTable(rows: Row[]): string {
  if (!rows.length) return `<div class="insight">No data returned.</div>`
  const cols = Object.keys(rows[0])
  const thead = `<tr>${cols.map(c => `<th>${c.replace(/_/g, ' ')}</th>`).join('')}</tr>`
  const tbody = rows.slice(0, 100).map(r =>
    `<tr>${cols.map(c => `<td>${r[c] ?? '—'}</td>`).join('')}</tr>`
  ).join('')
  return `<table><thead>${thead}</thead><tbody>${tbody}</tbody></table>`
}

function renderChart(section: ReportSection, rows: Row[]): string {
  if (!rows.length) return `<div class="insight">No data returned.</div>`
  const cols = Object.keys(rows[0])
  const labelCol = cols[0]
  const valueCol = cols[1] || cols[0]
  const max = Math.max(...rows.map(r => Number(r[valueCol]) || 0))
  const bars = rows.slice(0, 20).map(r => {
    const val = Number(r[valueCol]) || 0
    const pct = max > 0 ? Math.round((val / max) * 100) : 0
    return `<tr>
      <td style="width:160px;font-size:11px;padding:3px 8px 3px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:160px">${r[labelCol] ?? ''}</td>
      <td style="padding:3px 0"><div style="height:16px;background:#2563eb;border-radius:3px;width:${pct}%;min-width:2px"></div></td>
      <td style="width:60px;font-size:11px;padding:3px 0 3px 8px;text-align:right">${val}</td>
    </tr>`
  }).join('')
  return `<table style="width:100%;border-collapse:collapse"><tbody>${bars}</tbody></table>
    <div style="font-size:10px;color:#888;margin-top:8px">${valueCol.replace(/_/g, ' ')} by ${labelCol.replace(/_/g, ' ')}</div>`
}

// Render an AI narrative to PDF HTML. The model is told to write plain prose, but if it
// slips a GitHub-flavoured markdown table in anyway, convert it to a real <table> inline
// (preserving order) rather than letting raw "|" pipes land in the PDF — the server-side
// half of the visualisation backstop, mirrored for digests. Tables inherit the shell's
// existing table styling (same markup renderTable emits).
function renderNarrativeHtml(text: string): string {
  const lines = (text || '').split('\n')
  const isRow = (l: string) => l.includes('|') && l.trim() !== ''
  const isDelim = (l: string) => /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)+\|?\s*$/.test(l)
  const splitCells = (l: string) => {
    let s = l.trim()
    if (s.startsWith('|')) s = s.slice(1)
    if (s.endsWith('|')) s = s.slice(0, -1)
    return s.split(/(?<!\\)\|/).map(c => c.trim().replace(/<br\s*\/?>/gi, ' ').replace(/\\\|/g, '|'))
  }
  const out: string[] = []
  let para: string[] = []
  const flushPara = () => {
    const p = para.join(' ').trim()
    if (p) out.push(`<p style="margin:0 0 10px 0;line-height:1.65">${p}</p>`)
    para = []
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    // A GFM table: header row, delimiter row, then >=1 body rows.
    if (i + 1 < lines.length && isRow(line) && isDelim(lines[i + 1])) {
      flushPara()
      const header = splitCells(line)
      let j = i + 2
      const body: string[][] = []
      while (j < lines.length && isRow(lines[j]) && !isDelim(lines[j])) { body.push(splitCells(lines[j])); j++ }
      const thead = `<tr>${header.map(h => `<th>${h || ''}</th>`).join('')}</tr>`
      const tbody = body.map(cells => `<tr>${header.map((_, ci) => `<td>${cells[ci] ?? ''}</td>`).join('')}</tr>`).join('')
      out.push(`<table><thead>${thead}</thead><tbody>${tbody}</tbody></table>`)
      i = j
      continue
    }
    if (line.trim() === '') flushPara()
    else para.push(line)
    i++
  }
  flushPara()
  return out.join('')
}

// The data the AI summary is based on — shown compactly beneath the narrative so the
// digest is auditable (you can see the numbers behind the words). Visible in the PDF.
function renderEvidence(rows: Row[]): string {
  if (!rows.length) return ''
  const cols = Object.keys(rows[0]).slice(0, 8)
  const thead = `<tr>${cols.map(c => `<th>${c.replace(/_/g, ' ')}</th>`).join('')}</tr>`
  const body = rows.slice(0, 10).map(r => `<tr>${cols.map(c => `<td>${r[c] ?? '—'}</td>`).join('')}</tr>`).join('')
  const more = rows.length > 10 ? `<div style="font-size:10px;color:#888;margin-top:4px">+${rows.length - 10} more rows</div>` : ''
  return `<div style="margin-top:10px"><div style="font-size:10px;font-weight:600;color:#888;text-transform:uppercase;letter-spacing:.05em;margin-bottom:4px">Based on</div><table>${`<thead>${thead}</thead>`}<tbody>${body}</tbody></table>${more}</div>`
}

// ── Template sections (lib/report-engine) ───────────────────────────────────
async function renderTemplateSection(section: ReportSection): Promise<string> {
  const { renderTemplateReport } = await import('./report-engine')
  const { callServiceApi } = await import('./tools')
  const sql = getDb()
  const serviceId = String(section.service_id || '')
  if (!section.template_id || !serviceId) throw new Error('Template section needs template_id and service_id.')
  const [svc] = await sql`SELECT label, operations_json FROM api_services WHERE id = ${serviceId} LIMIT 1` as unknown as { label: string; operations_json: string | null }[]
  if (!svc) throw new Error('The API service for this report no longer exists.')
  let backend = section.backend
  if (!backend && svc.operations_json) { try { backend = (JSON.parse(String(svc.operations_json)) as { profile?: string }).profile } catch { /* none */ } }
  if (!backend) throw new Error('Mosaic has not recognised this API backend yet. Open the API catalogue for the service once (list_operations), or set the backend on the report.')
  const client = await getAiClient()
  const model = await getDefaultModelId()
  const localeDir = await localeSystemDirectives()
  const out = await renderTemplateReport({
    template: section.template_id,
    mapping: backend,
    fetchJson: (p: string) => callServiceApi(serviceId, 'GET', p),
    timeZone: section.timezone || 'Asia/Kolkata',
    date: section.report_date,
    options: section.options,
    subtitle: svc.label,
    generate: async (prompt: string) => {
      const msg = await client.messages.create({ model, max_tokens: 8000, ...(localeDir.trim() ? { system: localeDir.trim() } : {}), messages: [{ role: 'user', content: prompt }] })
      // Join every text block: with extended thinking on, the first block is not text.
      return (msg.content as Array<{ type: string; text?: string }>).filter(b => b.type === 'text').map(b => b.text || '').join('\n').trim()
    },
  })
  return `<div style="flex:1 1 100%;max-width:100%;box-sizing:border-box">${out.html}</div>`
}

async function renderSectionHtml(
  section: ReportSection,
  precomputed?: Map<string, { rows: Row[]; text: string }>,
): Promise<string> {
  const title = section.title ? `<div class="section-title">${section.title}</div>` : ''
  if (section.type === 'text') {
    return `<div class="section">${title}<div style="line-height:1.65">${section.content}</div></div>`
  }
  if (section.type === 'template') {
    try { return await renderTemplateSection(section) }
    catch (e) { return `<div class="section">${title}<div class="insight" style="color:#dc2626">⚠ Report could not be built: ${(e as Error).message}</div></div>` }
  }
  // Phase 8 batch path: this narrative (and its data) was precomputed in one
  // Message Batch — render without re-querying or a second model call. An empty
  // text means that batch request errored, so fall back to a synchronous call
  // reusing the already-fetched rows (never re-queries the source).
  if (section.type === 'ai_narrative' && precomputed?.has(section.id)) {
    const pc = precomputed.get(section.id)!
    const text = pc.text || (section.ai_prompt ? await generateNarrative(section.ai_prompt, pc.rows) : `${pc.rows.length} rows returned.`)
    const basisN = section.width === 'half' ? 'calc(50% - 8px)' : section.width === 'third' ? 'calc(33.333% - 11px)' : '100%'
    return `<div class="section" style="flex:1 1 ${basisN};max-width:${basisN};box-sizing:border-box">${title}${renderNarrativeHtml(text)}${renderEvidence(pc.rows)}</div>`
  }
  const { rows, error } = await executeSection(section)
  if (error) {
    return `<div class="section">${title}<div class="insight" style="color:#dc2626">⚠ Query error: ${error}</div></div>`
  }
  let body = ''
  switch (section.type) {
    case 'kpi':          body = renderKpi(rows); break
    case 'table':        body = renderTable(rows); break
    case 'chart':        body = renderChart(section, rows); break
    case 'ai_narrative': {
      const text = section.ai_prompt
        ? await generateNarrative(section.ai_prompt, rows)
        : `${rows.length} rows returned.`
      body = renderNarrativeHtml(text) + renderEvidence(rows)
      break
    }
  }
  // Wrap in a flex item sized by the section's width, so half/third sections sit
  // side-by-side in an auto-wrapping row. flex-basis drives the width; a small
  // subtraction accounts for the row gap. Renders identically in the browser and in
  // headless-Chromium PDF (both understand flexbox).
  const basis = section.width === 'half' ? 'calc(50% - 8px)' : section.width === 'third' ? 'calc(33.333% - 11px)' : '100%'
  return `<div class="section" style="flex:1 1 ${basis};max-width:${basis};box-sizing:border-box">${title}${body}</div>`
}

// ── Main export ───────────────────────────────────────────────────────────────

export interface RunReportResult {
  ok: boolean
  instance_id?: string
  pdf_path?: string
  pdf_buffer?: Buffer
  pdf_size?: number
  sections_rendered?: number
  error?: string
}

export async function runReport(
  templateId: string,
  triggeredBy: string | null,
  trigger: 'manual' | 'scheduled' = 'manual'
): Promise<RunReportResult> {
  const sql = getDb()
  const [template] = await sql`SELECT * FROM report_templates WHERE id = ${templateId}`
  if (!template) return { ok: false, error: 'Template not found' }

  const t = template as Record<string, unknown>
  const name = String(t.name)
  const type = String(t.type || 'operational')
  const now  = new Date()
  // Deployment locale/timezone for rendering timestamps in the report.
  const loc  = await getLocaleSettings()

  // sections may arrive already-parsed (the DB wrapper content-sniffs and JSON.parses
  // TEXT that looks like JSON) OR as a raw string, depending on the driver. Handle
  // both — the previous String(...)+JSON.parse assumed a string, so an already-parsed
  // array became "[object Object],..." -> parse threw -> sections silently empty ->
  // 0 sections rendered.
  let sections: ReportSection[] = []
  if (Array.isArray(t.sections)) {
    sections = t.sections as ReportSection[]
  } else {
    try { sections = JSON.parse(String(t.sections || '[]')) } catch { sections = [] }
  }

  // Create instance as 'running'
  const [instance] = await sql`
    INSERT INTO report_instances (name, type, trigger, template_id, triggered_by, status, generated_at)
    VALUES (${name}, ${type}, ${trigger}, ${templateId}, ${triggeredBy}, 'running', ${nowExpr()})
    RETURNING *`
  const instanceId = String((instance as Record<string, unknown>).id)

  try {
    // Phase 8 (gated): when enabled and the report has ≥2 AI narratives, generate
    // them together in one Message Batch (~50% cheaper). Any failure/timeout leaves
    // `precomputed` undefined and every section falls back to the normal per-section
    // synchronous path, so report output is unchanged either way.
    let precomputed: Map<string, { rows: Row[]; text: string }> | undefined
    if (REPORTS_USE_BATCHES) {
      const aiSecs = sections.filter(s => s.type === 'ai_narrative' && s.ai_prompt)
      if (aiSecs.length >= 2) {
        try { precomputed = await precomputeNarrativesViaBatch(aiSecs) }
        catch { precomputed = undefined }
      }
    }
    const sectionHtmls = await Promise.all(sections.map(s => renderSectionHtml(s, precomputed)))

    const coverHtml = `
      <div class="section" style="border-left:4px solid #2563eb;padding-left:20px;margin-bottom:28px">
        <div style="font-size:22px;font-weight:700;margin-bottom:6px">${name}</div>
        <div style="font-size:13px;color:#555;display:flex;gap:16px;flex-wrap:wrap">
          <span>Type: <b>${type}</b></span>
          <span>Generated: <b>${fmtDateTime(now, loc)}</b></span>
          <span>Trigger: <b>${trigger}</b></span>
          ${t.description ? `<span>${String(t.description)}</span>` : ''}
        </div>
      </div>`

    const body      = coverHtml + `<div style="display:flex;flex-wrap:wrap;gap:16px;align-items:flex-start">${sectionHtmls.join('')}</div>`
    const html      = htmlShell(name, body, `${type.charAt(0).toUpperCase() + type.slice(1)} Report · ${fmtDate(now, loc)}`)
    const pdfBuffer = await renderHtmlToPdf(html)

    await mkdir(REPORTS_DIR, { recursive: true })
    const filename = `report-${instanceId}.pdf`
    const pdfPath  = join(REPORTS_DIR, filename)
    await writeFile(pdfPath, pdfBuffer)

    await sql`
      UPDATE report_instances
      SET status = 'completed', pdf_size = ${pdfBuffer.length}, page_count = 1, pdf_path = ${pdfPath}
      WHERE id = ${instanceId}`

    return { ok: true, instance_id: instanceId, pdf_path: pdfPath, pdf_buffer: pdfBuffer, pdf_size: pdfBuffer.length, sections_rendered: sections.length }
  } catch (e) {
    const msg = (e as Error).message
    await sql`UPDATE report_instances SET status = 'failed', error = ${msg} WHERE id = ${instanceId}`
    return { ok: false, instance_id: instanceId, error: msg }
  }
}
