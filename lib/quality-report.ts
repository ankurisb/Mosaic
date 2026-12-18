// lib/quality-report.ts — Nonconformance report (NCR) and 8D drafting.
//
// The model gathers evidence (inspection records, lot data, history, diagnosis) and passes it in
// structured form. Everything numeric or checkable is done HERE, in code, not by the model:
//   • which measurements are out of specification, the nonconforming count and rate
//   • whether the model's stated counts agree with the measurements (mismatches are flagged)
//   • recurrence: earlier NCRs for the same part / characteristic
//   • 8D consistency: every cause carries evidence; every corrective action addresses a ranked
//     cause; containment exists; D6 (verification) and D8 (closure) are left for the engineer
// Output is a DRAFT (.docx + markdown) stored in quality_reports. Nothing is sent anywhere; a person
// approves it in Mosaic, which stamps the approver and re-issues the document.

import { getDb } from './db'

// ── Types ────────────────────────────────────────────────────────────────────
export interface Spec { characteristic: string; nominal?: number; lower?: number; upper?: number; unit?: string; text?: string }
export interface Measurement { sample_id?: string; value?: number | string; pass?: boolean; note?: string }
export interface NcrInput {
  title: string
  part_number: string
  part_name?: string
  lot?: string
  work_order?: string
  customer?: string
  supplier?: string
  detected_at?: string                       // ISO date
  detected_where?: 'incoming' | 'in_process' | 'final' | 'customer' | 'audit' | string
  requirement: { document: string; clause?: string; revision?: string } & Spec
  measurements?: Measurement[]
  quantity_inspected?: number
  quantity_nonconforming?: number            // as stated by the source / model; checked against measurements
  suspect_scope?: { lots?: string[]; quantity_at_risk?: number; locations?: string[]; shipped?: boolean }
  description: string
  containment?: string[]
  disposition_proposed?: 'use_as_is' | 'rework' | 'repair' | 'scrap' | 'return_to_supplier' | 'pending' | string
  evidence_sources?: string[]                // where each fact came from (connection/table/file)
}
export interface Cause {
  cause: string
  category?: 'man' | 'machine' | 'method' | 'material' | 'measurement' | 'environment' | string
  kind?: 'occurrence' | 'escape'             // why it happened vs why it wasn't caught
  evidence_for: string[]
  evidence_against?: string[]
  confidence: number                         // 0..1
  cheapest_test?: string
}
export interface EightDInput {
  title: string
  ncr_id?: string                            // link: problem + containment come from the NCR
  part_number?: string
  characteristic?: string
  d1_team?: Array<{ name: string; role: string }>
  d2_problem?: { what: string; where?: string; when?: string; who_found?: string; how_many?: string; how_detected?: string; why_problem?: string }
  d3_containment?: string[]
  d4_causes: Cause[]
  d5_actions: Array<{ action: string; addresses: string; owner?: string; due?: string; verification?: string }>
  d7_prevention?: Array<{ action: string; scope?: string }>
  evidence_sources?: string[]
}
export interface Finding { level: 'error' | 'warning' | 'info'; text: string }

// ── NCR computations ─────────────────────────────────────────────────────────
function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return null
}

export interface NcrFacts {
  measured: number
  out_of_spec: Array<{ sample_id: string; value: number | string; deviation?: string }>
  nonconforming: number | null
  rate_pct: number | null
  stated_nonconforming?: number
  spec_text: string
  findings: Finding[]
}

export function specText(s: Spec): string {
  const u = s.unit ? ` ${s.unit}` : ''
  if (s.text) return s.text
  if (s.lower != null && s.upper != null) return `${s.lower}–${s.upper}${u}${s.nominal != null ? ` (nominal ${s.nominal}${u})` : ''}`
  if (s.upper != null) return `≤ ${s.upper}${u}`
  if (s.lower != null) return `≥ ${s.lower}${u}`
  return 'see requirement'
}

export function evaluateNcr(n: NcrInput): NcrFacts {
  const r = n.requirement
  const findings: Finding[] = []
  const ms = n.measurements || []
  const numeric = r.lower != null || r.upper != null
  const out: NcrFacts['out_of_spec'] = []
  let judged = 0
  ms.forEach((m, i) => {
    const id = m.sample_id || `#${i + 1}`
    const v = num(m.value)
    if (numeric && v != null) {
      judged++
      if (r.lower != null && v < r.lower) out.push({ sample_id: id, value: v, deviation: `${+(v - r.lower).toFixed(6)} below lower limit` })
      else if (r.upper != null && v > r.upper) out.push({ sample_id: id, value: v, deviation: `${+(v - r.upper).toFixed(6)} above upper limit` })
    } else if (typeof m.pass === 'boolean') {
      judged++
      if (!m.pass) out.push({ sample_id: id, value: m.value ?? 'fail' })
    }
  })
  const unjudged = ms.length - judged
  if (unjudged > 0) findings.push({ level: 'warning', text: `${unjudged} measurement(s) could not be judged against the specification (missing value or pass/fail).` })
  let nonconforming: number | null = judged ? out.length : null
  const inspected = n.quantity_inspected ?? (judged || undefined)
  if (n.quantity_nonconforming != null) {
    if (nonconforming != null && n.quantity_nonconforming !== nonconforming && judged === (n.quantity_inspected ?? judged)) {
      findings.push({ level: 'error', text: `Stated nonconforming quantity (${n.quantity_nonconforming}) does not match the measurements (${nonconforming} out of specification). The measured figure is used.` })
    } else if (nonconforming == null) nonconforming = n.quantity_nonconforming
    else if (judged < (n.quantity_inspected ?? 0)) {
      // Only a sample was provided; keep the stated total but say so.
      findings.push({ level: 'info', text: `Measurements cover ${judged} of ${n.quantity_inspected} inspected parts; the stated total of ${n.quantity_nonconforming} nonconforming is used.` })
      nonconforming = n.quantity_nonconforming
    }
  }
  if (nonconforming === 0) findings.push({ level: 'error', text: 'No measurement is outside the specification. Check the requirement or the data before raising an NCR.' })
  const rate = nonconforming != null && inspected ? +(100 * nonconforming / inspected).toFixed(2) : null
  if (!r.document) findings.push({ level: 'error', text: 'The violated requirement (drawing, specification or standard) is not identified.' })
  if (!n.containment?.length) findings.push({ level: 'warning', text: 'No containment action recorded.' })
  if (n.suspect_scope?.shipped && !n.customer) findings.push({ level: 'warning', text: 'Suspect material has shipped but no customer is named for notification.' })
  if (!n.evidence_sources?.length) findings.push({ level: 'warning', text: 'No evidence sources listed — each fact should trace to a record.' })
  return { measured: ms.length, out_of_spec: out, nonconforming, rate_pct: rate, stated_nonconforming: n.quantity_nonconforming, spec_text: specText(r), findings }
}

// ── 8D checks ────────────────────────────────────────────────────────────────
export function rankCauses(cs: Cause[]): Cause[] {
  return [...cs].sort((a, b) => (b.confidence - a.confidence) || (b.evidence_for.length - a.evidence_for.length))
}

export function evaluate8D(d: EightDInput, ncr?: NcrInput | null): Finding[] {
  const f: Finding[] = []
  const causes = d.d4_causes || []
  if (!causes.length) f.push({ level: 'error', text: 'D4: no root cause candidates.' })
  for (const c of causes) {
    if (!c.evidence_for?.length) f.push({ level: 'error', text: `D4: "${c.cause}" has no supporting evidence.` })
    if (!(c.confidence >= 0 && c.confidence <= 1)) f.push({ level: 'error', text: `D4: "${c.cause}" confidence must be between 0 and 1.` })
    if ((c.evidence_against?.length || 0) > (c.evidence_for?.length || 0)) f.push({ level: 'warning', text: `D4: "${c.cause}" has more evidence against it than for it.` })
  }
  const ranked = rankCauses(causes)
  if (ranked.length && !ranked[0].cheapest_test) f.push({ level: 'warning', text: `D4: the leading cause "${ranked[0].cause}" has no confirmation test.` })
  if (ranked.length && ranked[0].confidence < 0.5) f.push({ level: 'warning', text: 'D4: the leading cause is below 50% confidence — treat D5 as provisional until it is confirmed.' })
  if (!causes.some(c => c.kind === 'escape')) f.push({ level: 'warning', text: 'D4: no escape cause (why the defect was not detected) is identified.' })
  const names = causes.map(c => c.cause.toLowerCase())
  for (const a of d.d5_actions || []) {
    const t = (a.addresses || '').toLowerCase()
    if (!t || !names.some(n => n === t || n.includes(t) || t.includes(n))) f.push({ level: 'error', text: `D5: "${a.action}" does not address any D4 cause ("${a.addresses || '—'}").` })
    if (!a.verification) f.push({ level: 'info', text: `D5: "${a.action}" has no verification method yet (needed in D6).` })
  }
  if (!(d.d5_actions || []).length) f.push({ level: 'error', text: 'D5: no corrective action.' })
  if (ranked.length && !(d.d5_actions || []).some(a => { const t = (a.addresses || '').toLowerCase(); const n = ranked[0].cause.toLowerCase(); return n === t || n.includes(t) || t.includes(n) })) {
    f.push({ level: 'warning', text: `D5: no action addresses the leading cause "${ranked[0].cause}".` })
  }
  if (!(d.d3_containment?.length || ncr?.containment?.length)) f.push({ level: 'error', text: 'D3: no containment.' })
  if (!d.d1_team?.length) f.push({ level: 'info', text: 'D1: team not named — fill in before review.' })
  if (!d.d7_prevention?.length) f.push({ level: 'warning', text: 'D7: no prevention (PFMEA, control plan, work instruction or similar parts) recorded.' })
  return f
}

// ── Recurrence ───────────────────────────────────────────────────────────────
export async function findRecurrence(part: string, characteristic: string | undefined, excludeId?: string): Promise<Array<{ id: string; ref: string; title: string; created_at: string; status: string; same: string }>> {
  try {
    const since = new Date(Date.now() - 365 * 86400_000).toISOString()
    const rows = await getDb()`SELECT id, ref, title, created_at, status, part_number, characteristic FROM quality_reports
      WHERE report_type = 'ncr' AND created_at >= ${since} AND (part_number = ${part} OR (characteristic IS NOT NULL AND characteristic = ${characteristic || '__none__'}))
      ORDER BY created_at DESC LIMIT 20` as Array<Record<string, string>>
    return rows.filter(r => r.id !== excludeId).map(r => ({
      id: r.id, ref: r.ref, title: r.title, created_at: r.created_at, status: r.status,
      same: r.part_number === part && r.characteristic === characteristic ? 'same part and characteristic' : r.part_number === part ? 'same part' : 'same characteristic',
    }))
  } catch { return [] }
}

// ── Rendering ────────────────────────────────────────────────────────────────
const esc = (s: unknown) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
const findingLines = (fs: Finding[]) => fs.map(x => `- **${x.level === 'error' ? 'Must fix' : x.level === 'warning' ? 'Check' : 'Note'}:** ${x.text}`).join('\n')

export function ncrMarkdown(ref: string, n: NcrInput, facts: NcrFacts, recurrence: Awaited<ReturnType<typeof findRecurrence>>, approval?: { by: string; at: string } | null): string {
  const r = n.requirement
  const L: string[] = []
  L.push(`# Nonconformance Report ${ref}`, '', approval ? `**APPROVED** by ${approval.by} on ${approval.at.slice(0, 10)}` : '**DRAFT — for review by the quality engineer. Not sent to any customer or supplier.**', '')
  L.push(`**${n.title}**`, '')
  L.push('| Field | Value |', '|---|---|')
  const rows: Array<[string, unknown]> = [['Part', `${n.part_number}${n.part_name ? ` — ${n.part_name}` : ''}`], ['Lot / batch', n.lot], ['Work order', n.work_order], ['Customer', n.customer], ['Supplier', n.supplier], ['Detected', `${n.detected_at || '—'}${n.detected_where ? ` (${String(n.detected_where).replace('_', '-')})` : ''}`]]
  for (const [k, v] of rows) if (v) L.push(`| ${k} | ${esc(v)} |`)
  L.push('', '## Requirement not met', '', `${esc(r.document)}${r.revision ? ` rev ${esc(r.revision)}` : ''}${r.clause ? `, ${esc(r.clause)}` : ''} — **${esc(r.characteristic)}**: ${esc(facts.spec_text)}`, '')
  L.push('## Description', '', n.description, '')
  L.push('## Extent', '')
  L.push(`- Inspected: ${n.quantity_inspected ?? facts.measured}`)
  L.push(`- Nonconforming: **${facts.nonconforming ?? 'unknown'}**${facts.rate_pct != null ? ` (${facts.rate_pct}%)` : ''}`)
  if (n.suspect_scope) {
    const s = n.suspect_scope
    if (s.lots?.length) L.push(`- Suspect lots: ${s.lots.join(', ')}`)
    if (s.quantity_at_risk != null) L.push(`- Quantity at risk: ${s.quantity_at_risk}`)
    if (s.locations?.length) L.push(`- Locations: ${s.locations.join(', ')}`)
    if (s.shipped != null) L.push(`- Shipped to customer: ${s.shipped ? 'yes' : 'no'}`)
  }
  if (facts.out_of_spec.length) {
    L.push('', '| Sample | Value | Deviation |', '|---|---|---|')
    for (const o of facts.out_of_spec.slice(0, 50)) L.push(`| ${esc(o.sample_id)} | ${esc(o.value)}${r.unit ? ` ${esc(r.unit)}` : ''} | ${esc(o.deviation || 'fail')} |`)
    if (facts.out_of_spec.length > 50) L.push(`| … | ${facts.out_of_spec.length - 50} more | |`)
  }
  L.push('', '## Containment', '', ...(n.containment?.length ? n.containment.map(c => `- ${c}`) : ['- _None recorded_']))
  L.push('', '## Proposed disposition', '', n.disposition_proposed ? String(n.disposition_proposed).replace(/_/g, ' ') : '_To be decided by the material review board_')
  L.push('', '## Recurrence check', '', recurrence.length ? recurrence.map(x => `- ${x.ref} (${x.created_at.slice(0, 10)}, ${x.status}) — ${x.same}: ${x.title}`).join('\n') : '- No NCR for this part or characteristic in the last 12 months.')
  if (n.evidence_sources?.length) L.push('', '## Evidence', '', ...n.evidence_sources.map(s => `- ${s}`))
  if (facts.findings.length) L.push('', '## Review notes (generated)', '', findingLines(facts.findings))
  return L.join('\n')
}

export function eightDMarkdown(ref: string, d: EightDInput, ncr: { ref: string; input: NcrInput } | null, findings: Finding[], approval?: { by: string; at: string } | null): string {
  const L: string[] = []
  const ranked = rankCauses(d.d4_causes || [])
  L.push(`# 8D Report ${ref}`, '', approval ? `**APPROVED** by ${approval.by} on ${approval.at.slice(0, 10)}` : '**DRAFT — D1–D5 and D7 drafted from the evidence; D6 and D8 are for the quality engineer. Not sent to any customer or supplier.**', '')
  L.push(`**${d.title}**${ncr ? ` — from ${ncr.ref}` : ''}`, '')
  L.push('## D1 — Team', '', ...(d.d1_team?.length ? d.d1_team.map(t => `- ${t.name} — ${t.role}`) : ['- _To be named_']))
  const p = d.d2_problem
  L.push('', '## D2 — Problem description', '')
  if (p) {
    for (const [k, v] of [['What', p.what], ['Where', p.where], ['When', p.when], ['Who found it', p.who_found], ['How many', p.how_many], ['How detected', p.how_detected], ['Why it is a problem', p.why_problem]] as Array<[string, string | undefined]>) if (v) L.push(`- **${k}:** ${v}`)
  } else if (ncr) L.push(`- ${ncr.input.description}`, `- Requirement: ${ncr.input.requirement.document} — ${ncr.input.requirement.characteristic} ${specText(ncr.input.requirement)}`)
  const cont = d.d3_containment?.length ? d.d3_containment : ncr?.input.containment || []
  L.push('', '## D3 — Containment', '', ...(cont.length ? cont.map(c => `- ${c}`) : ['- _None recorded_']))
  L.push('', '## D4 — Root causes (ranked by evidence)', '')
  L.push('| # | Cause | Type | Confidence | Evidence for | Evidence against | Cheapest confirming test |', '|---|---|---|---|---|---|---|')
  ranked.forEach((c, i) => L.push(`| ${i + 1} | ${esc(c.cause)} | ${esc([c.kind, c.category].filter(Boolean).join(', '))} | ${Math.round(c.confidence * 100)}% | ${esc(c.evidence_for.join('; '))} | ${esc((c.evidence_against || []).join('; ') || '—')} | ${esc(c.cheapest_test || '—')} |`))
  L.push('', '## D5 — Permanent corrective actions', '', '| Action | Addresses | Owner | Due | Verification |', '|---|---|---|---|---|')
  for (const a of d.d5_actions || []) L.push(`| ${esc(a.action)} | ${esc(a.addresses)} | ${esc(a.owner || '—')} | ${esc(a.due || '—')} | ${esc(a.verification || '—')} |`)
  L.push('', '## D6 — Implement and verify', '', '_For the quality engineer: record implementation dates and the evidence that each action worked (e.g. capability study, follow-up inspection results)._')
  L.push('', '## D7 — Prevent recurrence', '', ...(d.d7_prevention?.length ? d.d7_prevention.map(x => `- ${x.action}${x.scope ? ` (${x.scope})` : ''}`) : ['- _None recorded_']))
  L.push('', '## D8 — Closure and recognition', '', '_For the quality engineer: closure date, sign-off and team recognition._')
  if (d.evidence_sources?.length) L.push('', '## Evidence', '', ...d.evidence_sources.map(s => `- ${s}`))
  if (findings.length) L.push('', '## Review notes (generated)', '', findingLines(findings))
  return L.join('\n')
}

/** Very small markdown → docx converter covering what the two templates emit. */
export async function markdownToDocx(md: string, title: string): Promise<Buffer> {
  const docx = await import('docx')
  const { Document, Packer, Paragraph, HeadingLevel, TextRun, Table, TableRow, TableCell, WidthType, Header } = docx
  const runs = (text: string) => {
    const out: InstanceType<typeof TextRun>[] = []
    const parts = text.split(/(\*\*[^*]+\*\*|_[^_]+_)/g).filter(Boolean)
    for (const p of parts) {
      if (p.startsWith('**') && p.endsWith('**')) out.push(new TextRun({ text: p.slice(2, -2), bold: true }))
      else if (p.startsWith('_') && p.endsWith('_') && p.length > 2) out.push(new TextRun({ text: p.slice(1, -1), italics: true }))
      else out.push(new TextRun(p.replace(/\\\|/g, '|')))
    }
    return out
  }
  const children: Array<InstanceType<typeof Paragraph> | InstanceType<typeof Table>> = []
  const lines = md.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (l.startsWith('# ')) children.push(new Paragraph({ heading: HeadingLevel.TITLE, children: runs(l.slice(2)) }))
    else if (l.startsWith('## ')) children.push(new Paragraph({ heading: HeadingLevel.HEADING_2, children: runs(l.slice(3)) }))
    else if (l.startsWith('- ')) children.push(new Paragraph({ bullet: { level: 0 }, children: runs(l.slice(2)) }))
    else if (l.startsWith('|')) {
      const block: string[] = []
      while (i < lines.length && lines[i].startsWith('|')) block.push(lines[i++])
      i--
      const cells = (r: string) => r.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(c => c.trim())
      const rows = block.filter((_, k) => k !== 1).map((r, k) => new TableRow({ tableHeader: k === 0, children: cells(r).map(c => new TableCell({ children: [new Paragraph({ children: k === 0 ? [new TextRun({ text: c, bold: true })] : runs(c) })] })) }))
      children.push(new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }))
    } else if (l.trim()) children.push(new Paragraph({ children: runs(l) }))
  }
  const doc = new Document({
    title,
    styles: { default: { document: { run: { font: 'Calibri', size: 22 } } } },
    sections: [{ headers: { default: new Header({ children: [new Paragraph({ children: [new TextRun({ text: title, size: 16, color: '6B778C' })] })] }) }, children }],
  })
  return Buffer.from(await Packer.toBuffer(doc))
}

// ── Tool entry point + approval ──────────────────────────────────────────────
export interface QrCtx { userId?: string; userEmail?: string; userRole?: string; conversationId?: string }
type Row = { id: string; ref: string; report_type: string; status: string; title: string; part_number: string | null; characteristic: string | null; ncr_id: string | null; content: unknown; file_id: string | null; created_by: string | null; created_at: string; approved_by: string | null; approved_at: string | null }
const parse = <T>(v: unknown): T => (v && typeof v === 'object' ? v : JSON.parse(String(v))) as T

async function nextRef(type: 'ncr' | '8d'): Promise<string> {
  const yr = new Date().getUTCFullYear()
  const prefix = `${type === 'ncr' ? 'NCR' : '8D'}-${yr}-`
  const rows = await getDb()`SELECT ref FROM quality_reports WHERE ref LIKE ${prefix + '%'}` as Array<{ ref: string }>
  const max = rows.reduce((m, r) => Math.max(m, Number(r.ref.slice(prefix.length)) || 0), 0)
  return `${prefix}${String(max + 1).padStart(4, '0')}`
}

async function saveDoc(md: string, ref: string, ctx: QrCtx): Promise<{ id: string; name: string; mime: string; size: number }> {
  const { saveGeneratedFile } = await import('./generated-files')
  const bytes = await markdownToDocx(md, ref)
  return saveGeneratedFile({ conversationId: ctx.conversationId || null, userId: ctx.userId || null, name: `${ref}.docx`, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes })
}

async function loadReport(id: string): Promise<Row | null> {
  const rows = await getDb()`SELECT * FROM quality_reports WHERE id=${id} OR ref=${id}` as unknown as Row[]
  return rows[0] || null
}

export async function draftQualityReport(input: Record<string, unknown>, ctx: QrCtx): Promise<unknown> {
  const type = input.report_type === '8d' ? '8d' : input.report_type === 'ncr' ? 'ncr' : null
  if (!type) return { error: 'report_type must be "ncr" or "8d".' }
  const { audit, AUDIT } = await import('./audit')
  if (type === 'ncr') {
    const n = input.ncr as NcrInput | undefined
    if (!n?.title || !n.part_number || !n.requirement?.characteristic || !n.description) return { error: 'An NCR needs at least: title, part_number, requirement (document + characteristic + limits or text) and description.' }
    const facts = evaluateNcr(n)
    const ref = await nextRef('ncr')
    const recurrence = await findRecurrence(n.part_number, n.requirement.characteristic)
    if (recurrence.length) facts.findings.push({ level: 'warning', text: `Recurrence: ${recurrence.length} earlier NCR(s) for this ${recurrence.some(r => r.same.includes('part and')) ? 'part and characteristic' : 'part or characteristic'} in the last 12 months — consider escalating to an 8D.` })
    const md = ncrMarkdown(ref, n, facts, recurrence)
    const file = await saveDoc(md, ref, ctx)
    const rows = await getDb()`INSERT INTO quality_reports (ref, report_type, title, part_number, characteristic, content, file_id, conversation_id, created_by)
      VALUES (${ref}, 'ncr', ${n.title}, ${n.part_number}, ${n.requirement.characteristic}, ${JSON.stringify({ input: n, facts, recurrence })}, ${file.id}, ${ctx.conversationId || null}, ${ctx.userEmail || ctx.userId || null}) RETURNING id` as Array<{ id: string }>
    try { await audit(null, { id: ctx.userId, email: ctx.userEmail, role: ctx.userRole }, AUDIT.TOOL_CALL, `quality_report:${rows[0].id}`, 'success', { ref, type: 'ncr' }) } catch { /* best-effort */ }
    return {
      report: { id: rows[0].id, ref, type: 'ncr', status: 'draft' },
      files: [file],
      facts: { inspected: n.quantity_inspected ?? facts.measured, nonconforming: facts.nonconforming, rate_pct: facts.rate_pct, out_of_spec_samples: facts.out_of_spec.slice(0, 10), recurrence: recurrence.map(r => `${r.ref} (${r.created_at.slice(0, 10)}): ${r.title}`) },
      review_notes: facts.findings,
      note: `Draft ${ref} created as a Word document and shown to the user. It is a DRAFT: nothing was sent to anyone. Summarise the key facts (from "facts", computed by code — do not recompute), list any "Must fix" review notes, and say it needs approval in Mosaic before use. Offer to draft the 8D next if the cause needs investigation.`,
    }
  }
  const d = input.eight_d as EightDInput | undefined
  if (!d?.title || !Array.isArray(d.d4_causes) || !Array.isArray(d.d5_actions)) return { error: 'An 8D needs at least: title, d4_causes (each with evidence_for and confidence) and d5_actions (each naming the cause it addresses).' }
  let ncr: { ref: string; input: NcrInput } | null = null
  if (d.ncr_id) {
    const r = await loadReport(d.ncr_id)
    if (!r || r.report_type !== 'ncr') return { error: `NCR ${d.ncr_id} was not found.` }
    ncr = { ref: r.ref, input: parse<{ input: NcrInput }>(r.content).input }
  }
  const findings = evaluate8D(d, ncr?.input)
  const ref = await nextRef('8d')
  const md = eightDMarkdown(ref, d, ncr, findings)
  const file = await saveDoc(md, ref, ctx)
  const part = d.part_number || ncr?.input.part_number || null
  const ch = d.characteristic || ncr?.input.requirement.characteristic || null
  const rows = await getDb()`INSERT INTO quality_reports (ref, report_type, title, part_number, characteristic, ncr_id, content, file_id, conversation_id, created_by)
    VALUES (${ref}, '8d', ${d.title}, ${part}, ${ch}, ${ncr ? d.ncr_id : null}, ${JSON.stringify({ input: d, findings })}, ${file.id}, ${ctx.conversationId || null}, ${ctx.userEmail || ctx.userId || null}) RETURNING id` as Array<{ id: string }>
  try { await audit(null, { id: ctx.userId, email: ctx.userEmail, role: ctx.userRole }, AUDIT.TOOL_CALL, `quality_report:${rows[0].id}`, 'success', { ref, type: '8d', ncr: ncr?.ref }) } catch { /* best-effort */ }
  return {
    report: { id: rows[0].id, ref, type: '8d', status: 'draft', from_ncr: ncr?.ref || null },
    files: [file],
    ranked_causes: rankCauses(d.d4_causes).map((c, i) => `${i + 1}. ${c.cause} — ${Math.round(c.confidence * 100)}%`),
    review_notes: findings,
    note: `Draft ${ref} created as a Word document and shown to the user. D1–D5 and D7 are drafted; D6 and D8 are left for the quality engineer. Nothing was sent to anyone. Summarise the ranked causes and the "Must fix" notes, and say it needs approval in Mosaic before use.`,
  }
}

export async function setReportStatus(id: string, status: 'approved' | 'rejected', ctx: QrCtx): Promise<{ ok: true; file?: { id: string; name: string; mime: string; size: number }; ref: string } | { ok: false; error: string }> {
  const r = await loadReport(id)
  if (!r) return { ok: false, error: 'Report not found' }
  if (r.status !== 'draft') return { ok: false, error: `Report is already ${r.status}.` }
  const at = new Date().toISOString(), by = ctx.userEmail || ctx.userId || 'unknown'
  let file: { id: string; name: string; mime: string; size: number } | undefined
  if (status === 'approved') {
    const c = parse<Record<string, unknown>>(r.content)
    let md: string
    if (r.report_type === 'ncr') md = ncrMarkdown(r.ref, c.input as NcrInput, c.facts as NcrFacts, (c.recurrence || []) as Awaited<ReturnType<typeof findRecurrence>>, { by, at })
    else {
      let ncr: { ref: string; input: NcrInput } | null = null
      if (r.ncr_id) { const n = await loadReport(r.ncr_id); if (n) ncr = { ref: n.ref, input: parse<{ input: NcrInput }>(n.content).input } }
      md = eightDMarkdown(r.ref, c.input as EightDInput, ncr, (c.findings || []) as Finding[], { by, at })
    }
    file = await saveDoc(md, r.ref, ctx)
  }
  await getDb()`UPDATE quality_reports SET status=${status}, approved_by=${by}, approved_at=${at}, file_id=${file?.id || r.file_id} WHERE id=${r.id}`
  try { const { audit, AUDIT } = await import('./audit'); await audit(null, { id: ctx.userId, email: ctx.userEmail, role: ctx.userRole }, AUDIT.SETTINGS_UPDATE, `quality_report:${r.id}`, 'success', { ref: r.ref, status }) } catch { /* best-effort */ }
  return { ok: true, file, ref: r.ref }
}
