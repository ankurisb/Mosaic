// What text extraction misses in an attached document: chart/scan pages of a PDF, Office chart data and pictures.
import { describe, it, expect } from 'vitest'
import { visualPages, pageList, parseChartXml, chartsMarkdown, officeVisuals, imageTokens } from './attachment-visuals'

describe('visual pages of a PDF', () => {
  it('a dashboard export (the Daily Performance Summary: 6 chart images per page, ~300 chars of titles) is all visual', () => {
    // Profile of the real report, measured by the sidecar on 26 Dec 2026.
    const v = visualPages([
      { n: 1, text_chars: 310, images: 6, image_area: 0.453, drawings: 19, filled_drawings: 19 },
      { n: 2, text_chars: 279, images: 6, image_area: 0.462, drawings: 15, filled_drawings: 15 },
    ])
    expect(v.map(p => [p.n, p.reason])).toEqual([[1, 'charts or images'], [2, 'charts or images']])
  })
  it('text pages with a logo are not visual; a scan and a vector chart are', () => {
    const v = visualPages([
      { n: 1, text_chars: 3200, images: 1, image_area: 0.003, drawings: 0, filled_drawings: 0 },     // procedure text + logo
      { n: 2, text_chars: 2400, images: 0, image_area: 0, drawings: 60, filled_drawings: 2 },        // bordered table
      { n: 3, text_chars: 0, images: 1, image_area: 1, drawings: 0, filled_drawings: 0 },            // scanned page
      { n: 4, text_chars: 900, images: 0, image_area: 0, drawings: 40, filled_drawings: 24 },        // bar chart drawn as paths
      { n: 5, text_chars: 1800, images: 1, image_area: 0.18, drawings: 0, filled_drawings: 0 },      // text with one chart image
      { n: 6, text_chars: 2600, images: 1, image_area: 0.099, drawings: 0, filled_drawings: 0 },     // text with a modest chart (300×165 pt)
      { n: 7, text_chars: 2600, images: 2, image_area: 0.02, drawings: 0, filled_drawings: 0 },      // logo + signature
    ])
    expect(v.map(p => [p.n, p.reason])).toEqual([[3, 'scanned or graphic-only'], [4, 'vector charts'], [5, 'charts or images'], [6, 'charts or images']])
    expect(v[0].score).toBeGreaterThan(v[2].score)   // scans first when the per-message image limit bites
  })
  it('vision token estimate (w×h/750 after Claude\'s own resize to ≤1568 px)', () => {
    expect(imageTokens(910, 1287)).toBe(1562)        // A4 page at 110 dpi
    expect(imageTokens(742, 358)).toBe(355)          // the cropped vector chart from the sidecar test
    expect(imageTokens(1287, 1820)).toBe(imageTokens(1109, 1568))   // A3 at 110 dpi is resized by Claude anyway
  })
  it('page lists read naturally', () => {
    expect(pageList([5, 1, 2, 3, 9, 10])).toBe('1–3, 5, 9–10'); expect(pageList([2])).toBe('2')
  })
})

const CHART = `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="x" xmlns:a="y"><c:chart>
<c:title><c:tx><c:rich><a:p><a:r><a:t>Downtime by reason</a:t></a:r></a:p></c:rich></c:tx></c:title>
<c:plotArea><c:barChart><c:barDir val="col"/>
<c:ser><c:idx val="0"/><c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>Hours</c:v></c:pt></c:strCache></c:strRef></c:tx>
<c:cat><c:strRef><c:strCache><c:ptCount val="3"/><c:pt idx="1"><c:v>Tool change</c:v></c:pt><c:pt idx="0"><c:v>Job change &amp; setup</c:v></c:pt><c:pt idx="2"><c:v>Other</c:v></c:pt></c:strCache></c:strRef></c:cat>
<c:val><c:numRef><c:numCache><c:ptCount val="3"/><c:pt idx="0"><c:v>0.52</c:v></c:pt><c:pt idx="1"><c:v>0.44</c:v></c:pt><c:pt idx="2"><c:v>1.26</c:v></c:pt></c:numCache></c:numRef></c:val>
</c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`

describe('Office charts: the values stored in the file, exact', () => {
  it('parses title, type, categories (in index order) and series values', () => {
    const c = parseChartXml('word/charts/chart1.xml', CHART)!
    expect(c).toMatchObject({ type: 'bar', title: 'Downtime by reason', categories: ['Job change & setup', 'Tool change', 'Other'], series: [{ name: 'Hours', values: ['0.52', '0.44', '1.26'] }] })
    expect(chartsMarkdown([c])).toContain('| Job change & setup | 0.52 |')
  })
  it('reads charts and embedded pictures from a docx; icons are skipped, largest picture first', async () => {
    const JSZip = (await import('jszip')).default
    const z = new JSZip()
    z.file('word/document.xml', '<w:document/>')
    z.file('word/charts/chart1.xml', CHART)
    z.file('word/media/icon.png', Buffer.alloc(800, 1))            // bullet/icon: skipped
    z.file('word/media/image1.png', Buffer.alloc(40_000, 2))       // pasted chart screenshot
    z.file('word/media/image2.jpeg', Buffer.alloc(90_000, 3))      // photo
    const v = await officeVisuals(await z.generateAsync({ type: 'nodebuffer' }), { maxImages: 1 })
    expect(v.charts).toHaveLength(1)
    expect(v.images.map(i => [i.name, i.media_type])).toEqual([['image2.jpeg', 'image/jpeg']])
    expect(v.skippedImages).toBe(1)       // image1 is over the per-message limit, the icon never counts
  })
  it('a corrupt file yields nothing rather than throwing', async () => {
    expect(await officeVisuals(Buffer.from('not a zip'), { maxImages: 5 })).toEqual({ charts: [], images: [], skippedImages: 0 })
  })
})
