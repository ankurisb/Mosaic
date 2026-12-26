// An attached PDF whose numbers live in charts: the chart pages must reach the model as images, and the file must
// stay with the conversation for follow-up questions. (Regression: the Daily Performance Summary came through as
// titles + 4 headline numbers, and a follow-up had no way back to the file.)
import { describe, it, expect, vi, beforeEach } from 'vitest'

const saved: Array<Record<string, unknown>> = []
vi.mock('@/lib/tools', () => ({ extractFileText: async () => 'Daily Performance Summary\nPhase 1 VW Output 748\nCell 2 Output 228' }))
vi.mock('@/lib/generated-files', () => ({ saveGeneratedFile: async (p: Record<string, unknown>) => { saved.push(p); return { id: 'FILE-1', name: p.name, mime: p.mime, size: 1 } } }))

// The sidecar and text extraction are faked: the bytes only need to look like a PDF. (No customer report in the repo.)
const PDF = Buffer.from('%PDF-1.7\n% synthetic test document\n%%EOF')
let sidecarUp = true
beforeEach(() => {
  saved.length = 0; sidecarUp = true
  vi.stubGlobal('fetch', async (url: string, init: { body: FormData }) => {
    if (!sidecarUp) throw new Error('ECONNREFUSED')
    if (url.endsWith('/pdf_profile')) return new Response(JSON.stringify({ ok: true, page_count: 2, pages: [
      { n: 1, text_chars: 310, images: 6, image_area: 0.453, drawings: 19, filled_drawings: 19 },
      { n: 2, text_chars: 279, images: 6, image_area: 0.462, drawings: 15, filled_drawings: 15 }] }))
    if (url.endsWith('/rasterize')) {
      const pages = String(init.body.get('pages')).split(',').map(Number)
      return new Response(JSON.stringify({ ok: true, page_count: 2, pages, images: pages.map(n => `PNG${n}`), rendered: pages.length }))
    }
    return new Response('{}', { status: 404 })
  })
})

describe('attached PDF with charts', () => {
  it('sends the text AND the chart pages as images, and keeps the file with the conversation', async () => {
    const { buildUserContent } = await import('./attachments')
    const blocks = await buildUserContent('Analyse downtime', [{ name: 'Daily_Performance_Summary_4.pdf', type: 'application/pdf', data: PDF.toString('base64') }], { userId: 'U1', conversationId: 'C1' }) as Array<Record<string, any>>
    const imgs = blocks.filter(b => b.type === 'image')
    expect(imgs.map(b => b.source.data)).toEqual(['PNG1', 'PNG2'])
    const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
    expect(text).toMatch(/Phase 1 VW Output 748/)
    expect(text).toMatch(/pages 1–2 hold charts, images or scanned content that text extraction cannot read/)
    expect(text).toMatch(/page 1 of 2[\s\S]*page 2 of 2/)
    expect(text).toMatch(/Kept with this conversation as file FILE-1[\s\S]*read_attachment/)
    expect(saved[0]).toMatchObject({ conversationId: 'C1', userId: 'U1', kind: 'attachment', note: 'PDF, 2 pages; charts, images or scans on pages 1–2' })
  })
  it('caps page images per message and says which pages were left out', async () => {
    vi.resetModules(); process.env.CHAT_ATTACHMENT_PAGE_IMAGES = '1'
    const { buildUserContent } = await import('./attachments')
    const blocks = await buildUserContent('x', [{ name: 'r.pdf', type: 'application/pdf', data: PDF.toString('base64') }], { userId: 'U1', conversationId: 'C1' }) as Array<Record<string, any>>
    expect(blocks.filter(b => b.type === 'image')).toHaveLength(1)
    expect(blocks.map(b => b.text || '').join('\n')).toMatch(/Page [12] also holds charts or images but was not included in this message \(image limit per message\)\. read_attachment with pages opens it\./)
    delete process.env.CHAT_ATTACHMENT_PAGE_IMAGES; vi.resetModules()
  })
  it('sidecar down: the text still goes through; nothing claims the charts were read', async () => {
    sidecarUp = false
    const { buildUserContent } = await import('./attachments')
    const blocks = await buildUserContent('x', [{ name: 'r.pdf', type: 'application/pdf', data: PDF.toString('base64') }], { userId: 'U1', conversationId: 'C1' }) as Array<Record<string, any>>
    expect(blocks.some(b => b.type === 'image')).toBe(false)
    expect(blocks.map(b => b.text || '').join('\n')).toMatch(/Phase 1 VW Output 748/)
  })
  it('an attached picture is kept for later turns too', async () => {
    const { buildUserContent } = await import('./attachments')
    const blocks = await buildUserContent('x', [{ name: 'chart.png', type: 'image/png', data: Buffer.alloc(100, 1).toString('base64') }], { userId: 'U1', conversationId: 'C1' }) as Array<Record<string, any>>
    expect(blocks.some(b => b.type === 'image')).toBe(true)
    expect(saved[0]).toMatchObject({ name: 'chart.png', kind: 'attachment' })
  })
})
