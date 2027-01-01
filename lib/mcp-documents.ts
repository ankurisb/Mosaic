// Files returned by MCP servers. The MCP protocol carries a file as an embedded resource block
// ({ type: 'resource', resource: { uri, mimeType, blob (base64) | text } }) or an image block
// ({ type: 'image', data (base64), mimeType }). Mosaic reads the text of such a file on its own side with the
// parser chat uploads use (PDF, Word, PowerPoint, Excel, CSV, text), so any connector can hand over a document
// without bundling parsers, and the model gets text, never base64. Nothing is stored.

export const MCP_DOC_MAX_BYTES = 20 * 1024 * 1024
export const MCP_DOC_MAX_CHARS = 20000

export interface McpDocument {
  name: string
  mime: string
  bytes: number
  text?: string
  truncated?: boolean
  note?: string
}

const EXT_OF: Record<string, string> = {
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/csv': 'csv', 'text/markdown': 'md', 'application/json': 'json',
  'application/xml': 'xml', 'text/xml': 'xml', 'text/html': 'html',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-excel': 'xls',
}
const TEXTUAL = new Set(['txt', 'md', 'log', 'csv', 'json', 'xml', 'html', 'htm'])
const PARSED = new Set(['pdf', 'docx', 'pptx', 'xlsx', 'xls'])

function nameOf(uri: string, mime: string): string {
  let n = ''
  try { n = decodeURIComponent(new URL(uri).pathname.split('/').pop() || '') } catch { n = String(uri || '').split(/[\\/]/).pop() || '' }
  n = n.replace(/[^\w .()-]+/g, '_').slice(0, 120)
  const ext = EXT_OF[mime.toLowerCase()]
  if (!n) n = `file${ext ? '.' + ext : ''}`
  else if (ext && !/\.[a-z0-9]{2,5}$/i.test(n)) n = `${n}.${ext}`
  return n
}

const stripHtml = (s: string) => s.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n')

/** Read the text of one file. `extract` is injectable for tests; production uses the shared chat parser. */
export async function readDocument(buf: Buffer, name: string, mime: string, opts: { maxChars?: number; extract?: (b: Buffer, n: string, max: number) => Promise<string> } = {}): Promise<McpDocument> {
  const maxChars = opts.maxChars ?? MCP_DOC_MAX_CHARS
  const ext = (name.split('.').pop() || '').toLowerCase()
  const out: McpDocument = { name, mime, bytes: buf.length }
  if (buf.length > MCP_DOC_MAX_BYTES) { out.note = `Not read: ${Math.round(buf.length / 1048576)} MB is over the ${MCP_DOC_MAX_BYTES / 1048576} MB limit for reading a file's text.`; return out }
  if (mime.startsWith('image/') || /^(jpe?g|png|gif|bmp|tiff?|webp|heic)$/.test(ext)) { out.note = 'A picture: it has no text to read. Describe it only from its name and description; do not guess what it shows.'; return out }
  let text = ''
  try {
    if (TEXTUAL.has(ext) || mime.startsWith('text/')) text = buf.toString('utf8')
    else if (PARSED.has(ext)) {
      const extract = opts.extract ?? (async (b: Buffer, n: string, max: number) => (await import('./tools')).extractFileText(b, n, max))
      text = await extract(buf, name, maxChars + 1)
    } else { out.note = `Not read: files of type ${mime || ext || 'unknown'} are not read as text (PDF, Word, PowerPoint, Excel, CSV and text files are).`; return out }
  } catch (e) { out.note = `Could not read the file: ${String(e instanceof Error ? e.message : e).slice(0, 200)}`; return out }
  // The shared parser answers some failures in words rather than by throwing.
  if (/^\(?(PDF parsed but no extractable text|docx parsed but no text|pptx parsed but no text)/i.test(text.trim())) text = ''
  else if (/^PDF text extraction failed:/i.test(text.trim())) { out.note = `Could not read the file: ${text.trim().slice(0, 200)}`; return out }
  if (ext === 'html' || ext === 'htm' || mime === 'text/html') text = stripHtml(text)
  text = text.replace(/\u0000/g, '').trim()
  if (!text) { out.note = ext === 'pdf' ? 'The PDF has no text layer (probably a scan): its contents cannot be read as text.' : 'The file is empty.'; return out }
  if (text.length > maxChars) { out.text = text.slice(0, maxChars); out.truncated = true; out.note = `Only the first ${maxChars} characters of ${text.length >= maxChars + 1 ? 'a longer' : 'the'} text are shown.` }
  else out.text = text
  return out
}

/** The file blocks of an MCP tool result, read as text. Returns [] when the result carries none. */
export async function readDocumentBlocks(content: unknown, opts: { maxChars?: number; extract?: (b: Buffer, n: string, max: number) => Promise<string>; maxFiles?: number } = {}): Promise<McpDocument[]> {
  if (!Array.isArray(content)) return []
  const docs: McpDocument[] = []
  for (const c of content as Array<Record<string, any>>) {
    if (docs.length >= (opts.maxFiles ?? 5)) break
    if (c?.type === 'resource' && c.resource && typeof c.resource === 'object') {
      const r = c.resource as Record<string, unknown>
      const mime = String(r.mimeType || '')
      const name = nameOf(String(r.uri || ''), mime)
      if (typeof r.blob === 'string') docs.push(await readDocument(Buffer.from(r.blob, 'base64'), name, mime, opts))
      else if (typeof r.text === 'string') docs.push(await readDocument(Buffer.from(r.text, 'utf8'), name, mime || 'text/plain', opts))
    } else if (c?.type === 'image' && typeof c.data === 'string' && c.data) {
      const mime = String(c.mimeType || 'image/png')
      docs.push({ name: `image.${(mime.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '')}`, mime, bytes: Math.floor(c.data.length * 3 / 4), note: 'A picture: it has no text to read. Describe it only from its name and description; do not guess what it shows.' })
    }
  }
  return docs
}
