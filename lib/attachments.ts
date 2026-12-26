// Attachment ingestion for chat.
//
// Turns uploaded files into Anthropic content blocks for the user message:
//   - images (jpeg/png/gif/webp) -> native image blocks (Claude's vision handles
//                them directly; no conversion, no fidelity loss)
//   - PDF / XLSX / CSV / JSON / XML -> extracted to TEXT server-side and inlined
//                as a text block. This is far more token-efficient than sending
//                document bytes, and it's the only way these formats reach the
//                model at all.
//   - plain text -> decoded and inlined.
//
// This is the SERVER-SIDE SAFETY NET. The browser (components/ChatPage.tsx) now
// downscales large images and transcodes HEIC→JPEG before upload, so in the
// normal path everything arriving here is already sendable. But anything can
// POST to this route, and older clients / edge cases still arrive, so we re-check
// here and — crucially — turn every unusable file into a CLEAR, visible text
// notice in the user turn instead of silently dropping it or misrouting a HEIC
// photo into the document-text extractor (which produced "no extractable text"
// and made the whole turn look like it did nothing).
//
// Document extraction reuses the proven parseFileContent() path already used by
// the read_file_server tool (pdf-parse / xlsx / etc.), so we don't duplicate or
// re-test extraction logic.

import type Anthropic from '@anthropic-ai/sdk'
import { extractFileText } from '@/lib/tools'
import { profilePdf, visualPages, renderPdfVisuals, pageList, officeVisuals, chartsMarkdown } from '@/lib/attachment-visuals'
import {
  classifyAttachment, base64Bytes, humanBytes, imageTooLarge,
  SUPPORTED_IMAGE_MIME, extOf, MAX_IMAGE_BYTES, MAX_IMAGES_PER_REQUEST,
} from '@/lib/attachment-limits'

export interface IncomingAttachment {
  name: string
  type: string   // MIME type from the browser
  data: string   // base64 (no data: prefix)
}

// Per-document extraction cap. 12k chars (~3k tokens) was far too small for real
// API specs — a SAP OData $metadata or an OpenAPI doc is routinely tens to a few
// hundred KB, and cutting it to 12k meant the model only ever saw the first few
// entities ("Only what was visible in the first 12,000 characters"). We raise it
// to a generous ceiling so a full spec goes through intact, and bound the whole
// turn with an aggregate cap below so several large files still can't blow the
// context window. Both are env-tunable for smaller-context deployments.
const MAX_DOC_CHARS = Math.max(1000, Number(process.env.CHAT_ATTACHMENT_MAX_CHARS) || 200_000)
// Total extracted-text budget across ALL attachments in one turn (~125k tokens by
// default, leaving ample room in a 200k window for history, system prompt and the
// reply). Each document draws from what's left, so N huge files degrade gracefully
// instead of overflowing.
const MAX_TOTAL_DOC_CHARS = Math.max(MAX_DOC_CHARS, Number(process.env.CHAT_ATTACHMENTS_TOTAL_CHARS) || 500_000)

// Phase 7 (gated by ANTHROPIC_CITATIONS): when on, extracted document text is sent
// as a native `document` content block with citations enabled, so the model can
// cite the exact source passage. We keep our proven text extraction (cheaper and
// lower-risk than shipping raw PDF bytes) and just wrap it in a citable document.
// OFF by default → documents are inlined as plain text blocks exactly as before.
const CITATIONS_ENABLED = process.env.ANTHROPIC_CITATIONS === '1'

// Page images / embedded pictures sent to vision per turn, across all attachments (~1.5k tokens each).
const MAX_VISUALS_PER_TURN = Math.max(0, Number(process.env.CHAT_ATTACHMENT_PAGE_IMAGES) || 10)

export interface AttachmentCtx { userId?: string | null; conversationId?: string | null }

// A visible notice block the model will relay — never a silent drop.
function notice(name: string, reason: string): Anthropic.ContentBlockParam {
  return { type: 'text', text: `[Attached file "${name}" could not be used: ${reason}]` }
}

function imageMediaType(mime: string, ext: string): 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' {
  if (SUPPORTED_IMAGE_MIME.has(mime)) return mime as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'png') return 'image/png'
  if (ext === 'gif') return 'image/gif'
  return 'image/webp'
}

/**
 * Build the user-message content from the typed text plus any attachments.
 * Returns a plain string when there are no attachments (cheapest, unchanged
 * behaviour) or a content-block array when there are.
 */
export async function buildUserContent(
  text: string,
  attachments: IncomingAttachment[] | undefined,
  ctx?: AttachmentCtx,
): Promise<string | Anthropic.ContentBlockParam[]> {
  if (!attachments || attachments.length === 0) return text
  // Rendered figures share the request's image allowance with the pictures the user attached directly.
  const nativeImages = attachments.filter(a => classifyAttachment((a.type || '').toLowerCase(), a.name) === 'image-native').length
  let visualsLeft = Math.max(0, Math.min(MAX_VISUALS_PER_TURN, MAX_IMAGES_PER_REQUEST - nativeImages))
  // Keep the file with the conversation, so a later turn can open it again (read_attachment). Without this,
  // only the turn the file came with could see it: follow-up questions about the same report had nothing.
  const keep = async (att: IncomingAttachment, buf: Buffer, note: string): Promise<string> => {
    if (!ctx?.userId || !ctx.conversationId) return ''
    try {
      const { saveGeneratedFile } = await import('@/lib/generated-files')
      const meta = await saveGeneratedFile({ conversationId: ctx.conversationId, userId: ctx.userId, name: att.name, mime: att.type || 'application/octet-stream', bytes: buf, kind: 'attachment', note })
      return `\n[Kept with this conversation as file ${meta.id}. In a later turn, read_attachment with this file_id opens it again (text, or pages as images).]`
    } catch { return '' }
  }

  const blocks: Anthropic.ContentBlockParam[] = []
  if (text && text.trim()) blocks.push({ type: 'text', text })

  // Remaining shared text budget for this turn; each document takes min(per-doc,
  // what's left) so a few very large files can't overflow the context window.
  let remainingDocBudget = MAX_TOTAL_DOC_CHARS

  for (const att of attachments) {
    const mime = (att.type || '').toLowerCase()
    const ext = extOf(att.name)
    const kind = classifyAttachment(mime, att.name)

    // -- Native images: send as-is, but guard decoded size so one oversized
    //    image cannot 400 the entire Anthropic request (which surfaced to the
    //    user as a generic error with no clue which file was at fault). --
    if (kind === 'image-native') {
      const bytes = base64Bytes(att.data)
      if (imageTooLarge(bytes)) {
        blocks.push(notice(att.name,
          `image is ${humanBytes(bytes)}, over the ${humanBytes(MAX_IMAGE_BYTES)} limit for direct analysis. ` +
          `Re-send it from an up-to-date Mosaic client (which shrinks large images automatically), or resize it below ${humanBytes(MAX_IMAGE_BYTES)}.`))
        continue
      }
      blocks.push({ type: 'image', source: { type: 'base64', media_type: imageMediaType(mime, ext), data: att.data } })
      const kept = await keep(att, Buffer.from(att.data, 'base64'), 'image')
      if (kept) blocks.push({ type: 'text', text: `[Attached image: ${att.name}]${kept}` })
      continue
    }

    // -- HEIC/HEIF: not accepted by Claude's vision API. The current client
    //    transcodes to JPEG before upload, so reaching here means an old client
    //    or a failed transcode — say so plainly instead of pretending it's a
    //    document. --
    if (kind === 'image-heic') {
      blocks.push(notice(att.name,
        'HEIC/HEIF images are not supported for analysis. Please re-send as JPEG or PNG ' +
        '(on iPhone: Settings → Camera → Formats → "Most Compatible", or share the photo which converts it).'))
      continue
    }

    // -- Other image types we can't feed to vision (svg/tiff/bmp/…). --
    if (kind === 'image-unsupported') {
      blocks.push(notice(att.name,
        `image type "${mime || ext}" is not supported for analysis. Please convert it to JPEG or PNG and re-send.`))
      continue
    }

    // -- Documents / text / unknown: extract to text server-side, then add what text extraction cannot
    //    read (charts, pictures, scans) as page images or exact chart data. -------------------------------
    try {
      const buf = Buffer.from(att.data, 'base64')
      // Draw this document's cap from the remaining shared budget.
      const perDocCap = Math.max(0, Math.min(MAX_DOC_CHARS, remainingDocBudget))
      const extracted = perDocCap > 0 ? await extractFileText(buf, att.name, perDocCap) : ''
      remainingDocBudget -= extracted.length
      const label = `[Attached file: ${att.name}]`
      const hasText = !!(extracted && extracted.trim())
      if (perDocCap === 0) {
        // Earlier attachments already consumed the whole turn budget.
        blocks.push({ type: 'text', text: `${label}\n[Not analysed: the combined size of the attached files exceeds the per-message limit. Send this file in a separate message.]` })
        continue
      } else if (hasText && CITATIONS_ENABLED) {
        blocks.push({
          type: 'document',
          title: att.name,
          source: { type: 'text', media_type: 'text/plain', data: extracted },
          citations: { enabled: true },
        })
      } else if (hasText) {
        // Flag truncation so partial analysis is never a silent surprise. With the
        // raised cap this only fires on genuinely huge files.
        const truncated = extracted.length >= perDocCap
          ? `\n[Note: this file was large and only the first ${perDocCap.toLocaleString()} characters were included. Ask about a specific section, or split the file, to see more.]`
          : ''
        blocks.push({ type: 'text', text: `${label}\n${extracted}${truncated}` })
      }

      // Visual content. Each path fails soft and says what it could not do.
      const visual: Anthropic.ContentBlockParam[] = []
      let note = ext.toUpperCase() || 'file'
      let visualNote = ''
      if (ext === 'pdf') {
        const prof = await profilePdf(buf, att.name)
        if (!prof) {
          visualNote = hasText ? '' : '\n[The page renderer is unavailable, so pages that are images or charts could not be read.]'
        } else {
          const vis = visualPages(prof.pages)
          note = `PDF, ${prof.page_count} page${prof.page_count === 1 ? '' : 's'}`
          if (vis.length) {
            note += `; charts, images or scans on page${vis.length === 1 ? '' : 's'} ${pageList(vis.map(v => v.n))}`
            const pick = [...vis].sort((a, b) => b.score - a.score || a.n - b.n).slice(0, visualsLeft).map(v => v.n).sort((a, b) => a - b)
            const r = pick.length ? await renderPdfVisuals(buf, att.name, pick, visualsLeft) : null
            const shownPages = [...new Set((r?.items || []).map(it => it.page))]
            if (r && r.items.length) {
              visualsLeft -= r.items.length
              const cropped = r.items.some(it => !it.full_page)
              visual.push({ type: 'text', text: `[${att.name}: page${shownPages.length === 1 ? '' : 's'} ${pageList(shownPages)} hold${shownPages.length === 1 ? 's' : ''} charts, images or scanned content that text extraction cannot read, so they follow as images${cropped ? ' (each chart or picture cropped from its page where the rest of the page is text, which is already above)' : ''}. Read the values from them; values read off a chart without data labels are approximate.]` })
              for (const it of r.items) {
                visual.push({ type: 'text', text: it.full_page ? `[${att.name} — page ${it.page} of ${r.page_count}]` : `[${att.name} — page ${it.page} of ${r.page_count}, figure ${it.region} of ${it.regions}]` })
                visual.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: it.image } })
              }
            }
            const notShown = vis.map(v => v.n).filter(n => !shownPages.includes(n))
            if (notShown.length) visualNote = `\n[Page${notShown.length === 1 ? '' : 's'} ${pageList(notShown)} also hold${notShown.length === 1 ? 's' : ''} charts or images but ${r ? `${notShown.length === 1 ? 'was' : 'were'} not included in this message (image limit per message)` : 'could not be rendered'}. read_attachment with pages opens ${notShown.length === 1 ? 'it' : 'them'}.]`
          }
        }
      } else if (['docx', 'pptx', 'xlsx'].includes(ext)) {
        const ov = await officeVisuals(buf, { maxImages: visualsLeft })
        const kinds: string[] = []
        if (ov.charts.length) {
          kinds.push(`${ov.charts.length} chart${ov.charts.length === 1 ? '' : 's'}`)
          visual.push({ type: 'text', text: `[${att.name}: chart data stored in the file — exact values, not read off an image]\n${chartsMarkdown(ov.charts)}` })
        }
        if (ov.images.length) {
          kinds.push(`${ov.images.length + ov.skippedImages} picture${ov.images.length + ov.skippedImages === 1 ? '' : 's'}`)
          visualsLeft -= ov.images.length
          visual.push({ type: 'text', text: `[${att.name}: ${ov.images.length} embedded picture${ov.images.length === 1 ? '' : 's'} (screenshots, photos or pasted charts) follow${ov.images.length === 1 ? 's' : ''}, largest first]` })
          for (const im of ov.images) {
            visual.push({ type: 'text', text: `[${att.name} — picture ${im.name}]` })
            visual.push({ type: 'image', source: { type: 'base64', media_type: im.media_type, data: im.data } })
          }
        }
        if (ov.skippedImages) visualNote = `\n[${ov.skippedImages} further picture${ov.skippedImages === 1 ? '' : 's'} not included (image limit per message, or too large). read_attachment opens them.]`
        if (kinds.length) note += `; ${kinds.join(', ')}`
      }

      if (!hasText && !visual.length) {
        blocks.push({ type: 'text', text: `${label}\n(No extractable text — the file may be empty, password-protected, or an unsupported format.)${visualNote}` })
      }
      blocks.push(...visual)
      const kept = await keep(att, buf, note)
      if (visualNote && (hasText || visual.length)) blocks.push({ type: 'text', text: visualNote.trim() })
      if (kept) blocks.push({ type: 'text', text: kept.trim() })
    } catch (e) {
      blocks.push(notice(att.name, `could not be read: ${(e as Error).message}`))
    }
  }

  return blocks
}
