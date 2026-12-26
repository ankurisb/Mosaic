// lib/attachment-visuals.ts — the visual half of reading an attached document.
//
// Text extraction (MarkItDown / pdf-parse) reads a document's text layer and nothing else. A report whose
// numbers live in charts, a scanned page, or a slide of screenshots comes through as titles only, and the
// model then has nothing to analyse. This module finds what text extraction misses and hands it over in the
// most faithful form available:
//   - PDF pages with charts / images / scans  → rendered page images for vision (stats sidecar /pdf_profile + /rasterize)
//   - Office charts (docx / pptx / xlsx)      → the chart's own cached data (title, categories, series values), exact
//   - pictures embedded in Office files      → image blocks for vision
// Every step fails soft: if the sidecar is down, the text path still works and the caller says what is missing.

const STATS = () => process.env.STATS_SIDECAR_URL || 'http://localhost:8001'

export interface PageProfile { n: number; text_chars: number; images: number; image_area: number; drawings: number; filled_drawings: number }
export interface VisualPage { n: number; reason: 'scanned or graphic-only' | 'charts or images' | 'vector charts'; score: number }

/** Pages whose content text extraction cannot read. Pure, so the thresholds are tested:
 *  - almost no text but something drawn → a scan or a graphic-only page
 *  - images covering ≥4% of the page → charts, photos or screenshots (a logo or icon is 0.3–2%; a modest
 *    300×165 pt chart on A4 is ~10%, so a 10% threshold missed it)
 *  - ≥8 filled vector shapes → a chart drawn as paths (bars, areas, pie slices) */
export function visualPages(pages: PageProfile[]): VisualPage[] {
  const out: VisualPage[] = []
  for (const p of pages) {
    const area = Number(p.image_area) || 0
    if (p.text_chars < 100 && (p.images > 0 || p.drawings > 0)) out.push({ n: p.n, reason: 'scanned or graphic-only', score: 3 + area })
    else if (area >= 0.04) out.push({ n: p.n, reason: 'charts or images', score: 2 + area })
    else if (p.filled_drawings >= 8) out.push({ n: p.n, reason: 'vector charts', score: 1 + Math.min(1, p.filled_drawings / 100) })
  }
  return out
}

/** "1, 2, 3, 5" → "1–3, 5" */
export function pageList(ns: number[]): string {
  const s = [...new Set(ns)].sort((a, b) => a - b)
  const parts: string[] = []
  for (let i = 0; i < s.length; i++) {
    let j = i
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++
    parts.push(j > i ? `${s[i]}–${s[j]}` : String(s[i]))
    i = j
  }
  return parts.join(', ')
}

async function postPdf(path: string, buf: Buffer, filename: string, fields: Record<string, string>, timeoutMs: number): Promise<Record<string, unknown> | null> {
  try {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(buf)]), filename)
    form.append('filename', filename)
    for (const [k, v] of Object.entries(fields)) form.append(k, v)
    const res = await fetch(`${STATS()}${path}`, { method: 'POST', body: form, signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    return await res.json() as Record<string, unknown>
  } catch { return null }
}

export async function profilePdf(buf: Buffer, filename: string): Promise<{ page_count: number; pages: PageProfile[] } | null> {
  const r = await postPdf('/pdf_profile', buf, filename, { max_pages: '300' }, 30_000)
  if (!r || !r.ok || !Array.isArray(r.pages)) return null
  return { page_count: Number(r.page_count) || (r.pages as unknown[]).length, pages: r.pages as PageProfile[] }
}

export interface VisualItem { page: number; region: number; regions: number; full_page: boolean; reason?: string | null; width: number; height: number; image: string }

/** Approximate vision tokens for an image (Claude: width × height / 750, after its own resize to ≤1568 px). */
export function imageTokens(w: number, h: number): number {
  const s = Math.min(1, 1568 / Math.max(w, h, 1))
  return Math.ceil((w * s) * (h * s) / 750)
}

/** Render the charts / pictures of the given pages: each figure cropped from its page where the rest of the page is
 *  text (a text page with one chart costs ~200–400 tokens instead of ~1,560), the whole page where cropping would not
 *  help (scans, pages mostly covered by charts) or when wholePages is set. Long edge ≤1568 px. Falls back to whole-page
 *  rendering on an older sidecar without /render_visuals. */
export async function renderPdfVisuals(buf: Buffer, filename: string, pages: number[], maxImages: number, opts: { wholePages?: boolean } = {}): Promise<{ page_count: number; items: VisualItem[] } | null> {
  if (!pages.length || maxImages <= 0) return { page_count: 0, items: [] }
  if (!opts.wholePages) {
    const r = await postPdf('/render_visuals', buf, filename, { pages: pages.join(','), max_images: String(maxImages), dpi: '110', max_edge: '1568' }, 90_000)
    if (r && r.ok && Array.isArray(r.items)) return { page_count: Number(r.page_count) || 0, items: r.items as VisualItem[] }
  }
  const w = await renderPdfPages(buf, filename, pages.slice(0, maxImages))
  if (!w) return null
  return { page_count: w.page_count, items: w.images.map((image, i) => ({ page: w.pages[i], region: 1, regions: 1, full_page: true, width: 0, height: 0, image })) }
}

/** Render the given 1-based pages to PNG (base64). dpi 110 keeps chart labels legible at ~1.5k tokens a page. */
export async function renderPdfPages(buf: Buffer, filename: string, pages: number[], dpi = 110): Promise<{ page_count: number; pages: number[]; images: string[] } | null> {
  if (!pages.length) return { page_count: 0, pages: [], images: [] }
  const r = await postPdf('/rasterize', buf, filename, { pages: pages.join(','), max_pages: String(pages.length), dpi: String(dpi) }, 90_000)
  if (!r || !r.ok || !Array.isArray(r.images)) return null
  return { page_count: Number(r.page_count) || 0, pages: (r.pages as number[]) || pages.slice(0, (r.images as unknown[]).length), images: r.images as string[] }
}

// ── Office files: native charts and embedded pictures ──────────────────────────────────────────────────

const decodeXml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
const texts = (xml: string) => [...xml.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map(m => decodeXml(m[1])).join('').trim()
const cache = (xml: string, tag: 'c:cat' | 'c:val' | 'c:tx' | 'c:xVal' | 'c:yVal'): string[] => {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)
  if (!m) return []
  return [...m[1].matchAll(/<c:pt idx="(\d+)">\s*<c:v>([^<]*)<\/c:v>/g)].sort((a, b) => Number(a[1]) - Number(b[1])).map(x => decodeXml(x[2]))
}

export interface OfficeChart { part: string; type: string; title: string; categories: string[]; series: Array<{ name: string; values: string[] }> }

/** Parse one DrawingML chart part (word/charts/chartN.xml, ppt/charts/…, xl/charts/…). Office stores the plotted
 *  values in the chart itself (numCache / strCache), so the numbers are exact without rendering. */
export function parseChartXml(part: string, xml: string): OfficeChart | null {
  const type = (/<c:(bar|line|pie|pie3D|area|scatter|doughnut|radar|bubble|bar3D|line3D|area3D|stock|surface)Chart>/.exec(xml)?.[1] || 'chart')
  const titleXml = /<c:title>([\s\S]*?)<\/c:title>/.exec(xml)?.[1] || ''
  const title = texts(titleXml)
  const series: OfficeChart['series'] = []
  let categories: string[] = []
  for (const m of xml.matchAll(/<c:ser>([\s\S]*?)<\/c:ser>/g)) {
    const s = m[1]
    const name = cache(s, 'c:tx')[0] || texts(/<c:tx>([\s\S]*?)<\/c:tx>/.exec(s)?.[1] || '') || `Series ${series.length + 1}`
    const cats = cache(s, 'c:cat').length ? cache(s, 'c:cat') : cache(s, 'c:xVal')
    const vals = cache(s, 'c:val').length ? cache(s, 'c:val') : cache(s, 'c:yVal')
    if (!categories.length && cats.length) categories = cats
    series.push({ name, values: vals })
  }
  if (!series.length) return null
  return { part, type, title, categories, series }
}

/** Charts as Markdown tables, one per chart. */
export function chartsMarkdown(charts: OfficeChart[]): string {
  return charts.map((c, i) => {
    const head = `**Chart ${i + 1}${c.title ? `: ${c.title}` : ''}** (${c.type}, data stored in the file)`
    const n = Math.max(c.categories.length, ...c.series.map(s => s.values.length))
    if (!n) return head
    const rows = Array.from({ length: Math.min(n, 200) }, (_, r) => `| ${c.categories[r] ?? r + 1} | ${c.series.map(s => s.values[r] ?? '').join(' | ')} |`)
    return [head, `| Category | ${c.series.map(s => s.name).join(' | ')} |`, `|---|${c.series.map(() => '---').join('|')}|`, ...rows, n > 200 ? `(${n - 200} more rows)` : ''].filter(Boolean).join('\n')
  }).join('\n\n')
}

const MEDIA_RE = /^(word|ppt|xl)\/media\/[^/]+\.(png|jpe?g|gif|webp)$/i
const MEDIA_MIME: Record<string, 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }

export interface OfficeVisuals { charts: OfficeChart[]; images: Array<{ name: string; media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string; bytes: number }>; skippedImages: number }

/** Charts (exact data) and embedded pictures from a docx / pptx / xlsx. Pictures under minBytes are skipped
 *  (icons, bullets, logos); the largest come first, up to maxImages, each ≤ maxBytes. */
export async function officeVisuals(buf: Buffer, opts: { maxImages: number; minBytes?: number; maxBytes?: number }): Promise<OfficeVisuals> {
  const out: OfficeVisuals = { charts: [], images: [], skippedImages: 0 }
  let zip: import('jszip')
  try { zip = await (await import('jszip')).default.loadAsync(buf) } catch { return out }
  const names = Object.keys(zip.files)
  const chartParts = names.filter(n => /^(word|ppt|xl)\/charts\/chart\d+\.xml$/i.test(n)).sort((a, b) => Number(/(\d+)\.xml$/.exec(a)?.[1]) - Number(/(\d+)\.xml$/.exec(b)?.[1]))
  for (const p of chartParts.slice(0, 50)) {
    try { const c = parseChartXml(p, await zip.file(p)!.async('string')); if (c) out.charts.push(c) } catch { /* skip a bad part */ }
  }
  const min = opts.minBytes ?? 15_000, max = opts.maxBytes ?? 3_500_000
  const media: Array<{ name: string; bytes: Buffer }> = []
  for (const n of names.filter(n => MEDIA_RE.test(n))) {
    try { const b = Buffer.from(await zip.file(n)!.async('uint8array')); if (b.length >= min && b.length <= max) media.push({ name: n, bytes: b }); else if (b.length > max) out.skippedImages++ } catch { /* skip */ }
  }
  media.sort((a, b) => b.bytes.length - a.bytes.length)
  for (const m of media.slice(0, Math.max(0, opts.maxImages))) {
    const ext = m.name.split('.').pop()!.toLowerCase()
    out.images.push({ name: m.name.split('/').pop()!, media_type: MEDIA_MIME[ext], data: m.bytes.toString('base64'), bytes: m.bytes.length })
  }
  out.skippedImages += Math.max(0, media.length - out.images.length)
  return out
}
