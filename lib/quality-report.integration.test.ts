// NCR / 8D drafting against simulated inspection data with KNOWN answers.
import { describe, it, expect, beforeAll, vi } from 'vitest'
import Database from 'better-sqlite3'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomBytes } from 'crypto'

const dbPath = join(tmpdir(), `qr-${randomBytes(6).toString('hex')}.db`)
process.env.DATABASE_URL = `sqlite://${dbPath}`
const files: Array<{ id: string; name: string; bytes: Buffer }> = []
vi.mock('./generated-files', () => ({ saveGeneratedFile: async (p: { name: string; bytes: Buffer }) => { const id = `F${files.length + 1}`; files.push({ id, ...p }); return { id, name: p.name, mime: 'application/docx', size: p.bytes.length } } }))
vi.mock('./audit', () => ({ audit: async () => {}, AUDIT: { TOOL_CALL: 'TOOL_CALL', SETTINGS_UPDATE: 'SETTINGS_UPDATE' } }))

const ctx = { userId: 'U1', userEmail: 'qe@plant.test', userRole: 'user', conversationId: 'C1' }
type QR = typeof import('./quality-report')
let qr: QR

// Simulated CMM data: bore Ø 12.000 +0.018/-0.000 mm on 50 parts from lot L-4471. Exactly 7 are out:
// five oversize, two undersize. Ground truth: 7 nonconforming, 14.00 %.
const LIMITS = { lower: 12.0, upper: 12.018 }
const OUT = new Set([3, 11, 12, 27, 31, 40, 48])
const measurements = Array.from({ length: 50 }, (_, i) => {
  const id = i + 1
  let v = 12.004 + ((id * 7919) % 11) * 0.001                // 12.004 … 12.014 — inside
  if (OUT.has(id)) v = id % 2 ? 12.021 + (id % 3) * 0.001 : 11.997
  return { sample_id: `S${String(id).padStart(2, '0')}`, value: +v.toFixed(4) }
})
const truthOut = measurements.filter(m => m.value < LIMITS.lower || m.value > LIMITS.upper).map(m => m.sample_id)

const ncrInput = (over: Record<string, unknown> = {}) => ({
  title: 'Bore oversize/undersize on HSG-220 housing', part_number: 'HSG-220', part_name: 'Pump housing', lot: 'L-4471', work_order: 'WO-88123',
  customer: 'ASK Automotive', detected_at: '2026-12-17', detected_where: 'final',
  requirement: { document: 'DRG HSG-220', revision: 'C', clause: 'Note 4', characteristic: 'Bore diameter Ø12 H7', nominal: 12.0, ...LIMITS, unit: 'mm' },
  measurements, quantity_inspected: 50, description: 'Final CMM inspection found bores outside H7 tolerance on lot L-4471.',
  suspect_scope: { lots: ['L-4471', 'L-4472'], quantity_at_risk: 640, locations: ['FG store rack B3', 'Dispatch bay'], shipped: false },
  containment: ['Quarantine L-4471 and L-4472 in FG store', '100% bore check on WIP at OP30'],
  disposition_proposed: 'rework', evidence_sources: ['CMM export CMM-02 2026-12-17 (file server QA/cmm)', 'MES lot genealogy L-4471'],
  ...over,
})

beforeAll(async () => {
  const d = new Database(dbPath)
  d.exec(`CREATE TABLE quality_reports (id TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))), ref TEXT NOT NULL, report_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft',
    title TEXT NOT NULL, part_number TEXT, characteristic TEXT, ncr_id TEXT, content TEXT NOT NULL, file_id TEXT, conversation_id TEXT, created_by TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), approved_by TEXT, approved_at TEXT)`)
  // An earlier NCR on the same part and characteristic, 3 months ago — the recurrence check must find it.
  d.prepare(`INSERT INTO quality_reports (ref, report_type, status, title, part_number, characteristic, content, created_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run(`NCR-${new Date().getUTCFullYear()}-0007`, 'ncr', 'approved', 'Bore oversize HSG-220 lot L-4102', 'HSG-220', 'Bore diameter Ø12 H7', '{}', new Date(Date.now() - 90 * 86400_000).toISOString())
  d.close()
  qr = await import('./quality-report')
})

describe('NCR — numbers come from code, not the model', () => {
  it('finds exactly the out-of-spec samples and the rate (ground truth 7 / 50 = 14 %)', () => {
    expect(truthOut).toHaveLength(7)
    const f = qr.evaluateNcr(ncrInput() as never)
    expect(f.nonconforming).toBe(7)
    expect(f.rate_pct).toBe(14)
    expect(f.out_of_spec.map(o => o.sample_id).sort()).toEqual([...truthOut].sort())
    expect(f.findings.filter(x => x.level === 'error')).toEqual([])
  })
  it('flags a model that misstates the count, and uses the measured figure', () => {
    const f = qr.evaluateNcr(ncrInput({ quantity_nonconforming: 5 }) as never)
    expect(f.nonconforming).toBe(7)
    expect(f.findings.some(x => x.level === 'error' && /does not match/.test(x.text))).toBe(true)
  })
  it('refuses to call good parts bad', () => {
    const ok = measurements.filter(m => !truthOut.includes(m.sample_id))
    const f = qr.evaluateNcr(ncrInput({ measurements: ok, quantity_inspected: ok.length }) as never)
    expect(f.nonconforming).toBe(0)
    expect(f.findings.some(x => x.level === 'error' && /No measurement is outside/.test(x.text))).toBe(true)
  })
  it('handles attribute (pass/fail) checks and sample-only data honestly', () => {
    const f = qr.evaluateNcr(ncrInput({ requirement: { document: 'WI-12', characteristic: 'No burrs on bore edge', text: 'No burrs' }, measurements: [{ pass: true }, { pass: false }, { pass: false }, {}], quantity_inspected: 4 }) as never)
    expect(f.nonconforming).toBe(2)
    expect(f.findings.some(x => /could not be judged/.test(x.text))).toBe(true)
    const s = qr.evaluateNcr(ncrInput({ measurements: measurements.slice(0, 10), quantity_inspected: 200, quantity_nonconforming: 9 }) as never)
    expect(s.nonconforming).toBe(9)                                       // stated total kept, but flagged as sample-based
    expect(s.findings.some(x => /cover 10 of 200/.test(x.text))).toBe(true)
  })
})

describe('Inspection → NCR → 8D chain', () => {
  let ncrId = '', ncrRef = ''
  it('drafts the NCR as a Word document with recurrence found', async () => {
    const r = await qr.draftQualityReport({ report_type: 'ncr', ncr: ncrInput() }, ctx) as Record<string, any>
    expect(r.error).toBeUndefined()
    ncrId = r.report.id; ncrRef = r.report.ref
    expect(ncrRef).toBe(`NCR-${new Date().getUTCFullYear()}-0008`)        // continues this year's sequence after NCR-<year>-0007 (numbering restarts each year)
    expect(r.report.status).toBe('draft')
    expect(r.facts).toMatchObject({ inspected: 50, nonconforming: 7, rate_pct: 14 })
    expect(r.facts.recurrence[0]).toMatch(new RegExp(`NCR-${new Date().getUTCFullYear()}-0007`))
    expect(r.review_notes.some((n: { text: string }) => /Recurrence: 1 earlier NCR/.test(n.text))).toBe(true)
    const doc = files.at(-1)!
    expect(doc.name).toBe(`${ncrRef}.docx`)
    const xml = await docXml(doc.bytes)
    expect(xml).toContain('DRAFT')
    expect(xml).toContain('12–12.018 mm')
    expect(xml).toContain(`NCR-${new Date().getUTCFullYear()}-0007`)
    expect(xml).toContain('Quarantine L-4471')
  })

  it('checks 8D logic: evidence on every cause, actions tied to causes, D6/D8 left blank', async () => {
    const bad = qr.evaluate8D({ title: 'x', d4_causes: [{ cause: 'Worn boring bar', evidence_for: [], confidence: 0.4 }], d5_actions: [{ action: 'Retrain operators', addresses: 'Operator error' }] }, null)
    const errs = bad.filter(f => f.level === 'error').map(f => f.text).join(' | ')
    expect(errs).toMatch(/no supporting evidence/)
    expect(errs).toMatch(/does not address any D4 cause/)
    expect(errs).toMatch(/D3: no containment/)
    expect(bad.some(f => /no escape cause/.test(f.text))).toBe(true)
    expect(bad.some(f => /below 50% confidence/.test(f.text))).toBe(true)
  })

  it('drafts the 8D from the NCR, ranks causes by evidence and carries containment over', async () => {
    const r = await qr.draftQualityReport({ report_type: '8d', eight_d: {
      title: 'HSG-220 bore out of tolerance', ncr_id: ncrRef,
      d1_team: [{ name: 'R. Mehta', role: 'Quality engineer' }, { name: 'S. Iyer', role: 'Machining lead' }],
      d4_causes: [
        { cause: 'CMM probe not requalified after crash', kind: 'escape', category: 'measurement', evidence_for: ['Probe calibration log has no entry after 12 Dec crash'], evidence_against: [], confidence: 0.55, cheapest_test: 'Requalify probe and re-measure 5 retained parts' },
        { cause: 'Boring insert worn beyond tool-life limit', kind: 'occurrence', category: 'machine', evidence_for: ['Tool-life counter at 1,340 cycles vs 1,000 limit', 'Oversize parts cluster at end of shift'], evidence_against: ['Two parts are undersize, which wear does not explain'], confidence: 0.7, cheapest_test: 'Measure insert flank wear; run 10 parts with new insert' },
        { cause: 'Thermal growth of spindle', kind: 'occurrence', category: 'environment', evidence_for: ['Shop temperature rose 6 °C on 17 Dec'], evidence_against: ['No drift on the same machine on other parts'], confidence: 0.2 },
      ],
      d5_actions: [
        { action: 'Enforce tool-life limit in the CNC (hard stop at 1,000 cycles)', addresses: 'Boring insert worn beyond tool-life limit', owner: 'S. Iyer', due: '2027-01-10', verification: 'Cpk ≥ 1.33 on 30 consecutive parts' },
        { action: 'Add probe requalification to the post-crash checklist', addresses: 'CMM probe not requalified after crash', owner: 'R. Mehta' },
      ],
      d7_prevention: [{ action: 'Add tool-life hard stop to all boring operations', scope: 'PFMEA OP30 + control plan' }],
    } }, ctx) as Record<string, any>
    expect(r.error).toBeUndefined()
    expect(r.report).toMatchObject({ type: '8d', status: 'draft', from_ncr: ncrRef })
    expect(r.ranked_causes[0]).toMatch(/^1\. Boring insert worn/)
    expect(r.review_notes.filter((n: { level: string }) => n.level === 'error')).toEqual([])
    const xml = await docXml(files.at(-1)!.bytes)
    expect(xml).toContain('Quarantine L-4471')                      // D3 carried from the NCR
    expect(xml).toContain('For the quality engineer')                // D6 and D8 left open
    expect(xml).toContain('Two parts are undersize')                 // evidence against is shown, not hidden
  })

  it('approval stamps the approver and re-issues the document; cannot approve twice', async () => {
    const before = files.length
    const a = await qr.setReportStatus(ncrId, 'approved', { ...ctx, userEmail: 'head.quality@plant.test' })
    expect(a.ok).toBe(true)
    expect(files.length).toBe(before + 1)
    const xml = await docXml(files.at(-1)!.bytes)
    expect(xml).toContain('APPROVED')
    expect(xml).toContain('head.quality@plant.test')
    expect(xml).not.toContain('DRAFT —')
    expect(await qr.setReportStatus(ncrId, 'approved', ctx)).toMatchObject({ ok: false })
  })

  it('rejects incomplete requests instead of inventing content', async () => {
    expect(await qr.draftQualityReport({ report_type: 'ncr', ncr: { title: 'x', part_number: 'P' } }, ctx)).toMatchObject({ error: expect.stringMatching(/needs at least/) })
    expect(await qr.draftQualityReport({ report_type: '8d', eight_d: { title: 'x', ncr_id: 'NCR-1999-0001', d4_causes: [], d5_actions: [] } }, ctx)).toMatchObject({ error: expect.stringMatching(/not found/) })
    expect(await qr.draftQualityReport({ report_type: 'memo' }, ctx)).toMatchObject({ error: expect.any(String) })
  })
})

async function docXml(buf: Buffer): Promise<string> {
  const JSZip = (await import('jszip')).default
  const z = await JSZip.loadAsync(buf)
  const xml = await z.file('word/document.xml')!.async('string')
  return xml.replace(/<[^>]+>/g, '')
}
