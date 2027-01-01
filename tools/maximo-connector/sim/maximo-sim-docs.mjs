// Attachments (doclinks) for the Maximo simulator, in the shape MAS 9 / 7.6 answer them:
//   GET os/<os>/_<id>/doclinks        → { member: [{ href, describedBy: { identifier, fileName, title, format: { label },
//                                          docType, description, attachmentSize, urlType, created, createby } }] }
//   GET os/<os>/_<id>/doclinks/<id>   → the file's bytes with its own Content-Type
// Documents come from mxapidocinfo (ownerid + app) plus a fixed set of edge cases on the first work order:
// a scanned PDF (no text layer), a CSV, a link (URL type), a file above the connector's size cap, a text file.

/** A small, valid PDF with one page of text (Helvetica), so a real parser reads it back. */
export function makePdf(text, { textLayer = true } = {}) {
  const esc = s => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
  const lines = String(text).match(/.{1,80}(\s|$)/g) || ['']
  const stream = textLayer
    ? `BT /F1 11 Tf 14 TL 50 780 Td ${lines.map(l => `(${esc(l.trim())}) Tj T*`).join(' ')} ET`
    : '0.5 g 50 500 300 250 re f'   // a grey box: what a scan's image looks like to a text reader
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Producer (Maximo simulator) /Title (Attachment) >>',
  ]
  let out = `%PDF-1.4\n%\xe2\xe3\xcf\xd3\n%${'x'.repeat(2048)}\n`   // pdf.js (pdf-parse) misreads PDFs under ~1 KB
  const offs = []
  objs.forEach((o, i) => { offs.push(Buffer.byteLength(out, 'latin1')); out += `${i + 1} 0 obj\n${o}\nendobj\n` })
  const xref = Buffer.byteLength(out, 'latin1')
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}`
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffdb004300' + '08'.repeat(64) + 'ffd9', 'hex')

const OWNER_APP = { mxapiwodetail: 'WOTRACK', mxapiasset: 'ASSET', mxapisr: 'SR', mxapipo: 'PO' }
const KEY = { mxapiwodetail: 'wonum', mxapiasset: 'assetnum', mxapisr: 'ticketid', mxapipo: 'ponum' }

export function reportText(wonum, kind) {
  return kind === 'report'
    ? `Inspection report for work order ${wonum}. Drive end bearing temperature 92 C. Vibration 7.1 mm/s RMS, above the 4.5 mm/s alarm limit. Recommendation: replace bearing 6205-2RS within 7 days.`
    : `Work permit for work order ${wonum}. Hot work permitted 08:00 to 16:00. Isolation by lockout LOTO-${wonum}. Fire watch required for 30 minutes after work ends.`
}

/** Build the doclinks index once per data set. */
export function docIndex(data) {
  if (data.__docIndex) return data.__docIndex
  const idx = new Map()                  // `${os}|${key}|${site}` → docs
  const add = (os, key, site, d) => { const k = `${os}|${key}|${site || ''}`; if (!idx.has(k)) idx.set(k, []); idx.get(k).push(d) }
  for (const r of data.mxapidocinfo || []) {
    const os = Object.entries(OWNER_APP).find(([, app]) => app === r.app)?.[0]
    if (!os) continue
    const ext = String(r.urlname).split('.').pop()
    const kind = /photo/.test(r.document) ? 'photo' : /report/.test(r.document) ? 'report' : 'permit'
    add(os, r.ownerid, r.siteid, { identifier: String(r.docinfoid), fileName: String(r.urlname).split('/').pop(), title: r.document, mime: ext === 'jpg' ? 'image/jpeg' : 'application/pdf', docType: r.doctype, description: r.description,
      created: r.createdate, createby: r.createby, urlType: 'FILE', body: () => ext === 'jpg' ? JPEG : makePdf(reportText(r.ownerid, kind)) })
  }
  const w0 = (data.mxapiwodetail || [])[0]
  if (w0) {
    const s = w0.siteid, n = w0.wonum
    add('mxapiwodetail', n, s, { identifier: '990001', fileName: `${n}-scan.pdf`, mime: 'application/pdf', docType: 'Attachments', description: 'Scanned handwritten checklist', urlType: 'FILE', body: () => makePdf('', { textLayer: false }) })
    add('mxapiwodetail', n, s, { identifier: '990002', fileName: `${n}-readings.csv`, mime: 'text/csv', docType: 'Attachments', description: 'Meter readings export', urlType: 'FILE', body: () => Buffer.from(`time,temp_c,vib_mm_s\n2026-12-01T08:00,71,2.1\n2026-12-02T08:00,84,4.9\n2026-12-03T08:00,92,7.1\n`) })
    add('mxapiwodetail', n, s, { identifier: '990003', fileName: 'OEM manual', mime: 'text/html', docType: 'Website', description: 'OEM service manual', urlType: 'URL', body: () => Buffer.from('<html>external</html>') })
    add('mxapiwodetail', n, s, { identifier: '990004', fileName: `${n}-video.pdf`, mime: 'application/pdf', docType: 'Attachments', description: 'Very large file', urlType: 'FILE', body: () => Buffer.alloc(25 * 1024 * 1024, 32) })
    add('mxapiwodetail', n, s, { identifier: '990005', fileName: `${n}-notes.txt`, mime: 'text/plain', docType: 'Attachments', description: 'Technician notes', urlType: 'FILE', body: () => Buffer.from(`Notes for ${n}: coupling guard missing bolt, replaced. Grease point 3 blocked.`) })
  }
  for (const a of (data.mxapiasset || []).slice(0, 50))
    add('mxapiasset', a.assetnum, a.siteid, { identifier: String(980000 + Number(String(a.assetnum).replace(/\D/g, '') || 0) % 100000), fileName: `${a.assetnum}-manual.txt`, mime: 'text/plain', docType: 'Manuals', description: `Maintenance manual for ${a.description || a.assetnum}`, urlType: 'FILE', body: () => Buffer.from(`Maintenance manual for asset ${a.assetnum}. Lubricate every 500 running hours. Torque for anchor bolts 210 Nm.`) })
  Object.defineProperty(data, '__docIndex', { value: idx, enumerable: false })
  return idx
}

export function docsOf(data, os, rec) {
  const key = KEY[os] ? rec[KEY[os]] : null
  if (!key) return null                                    // this object keeps no attachments in the simulator
  return docIndex(data).get(`${os}|${key}|${rec.siteid || ''}`) || []
}

export function describedBy(d, href) {
  return { href, describedBy: { identifier: d.identifier, href: href.replace(/\/doclinks\//, '/doclinks/meta/'), fileName: d.fileName, title: d.title || d.fileName, format: { label: d.mime }, docType: d.docType, description: d.description,
    attachmentSize: d.urlType === 'FILE' ? (d._size ??= d.body().length) : undefined, urlType: d.urlType, created: d.created, createby: d.createby } }
}
