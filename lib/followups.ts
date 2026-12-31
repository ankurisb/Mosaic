// lib/followups.ts — follow-up buttons that fit the answer they follow.
//
// A. Same call: the model ends each answer with <followups>["…","…"]</followups> (FOLLOWUPS_PROMPT). The block is
//    stripped from the visible text (live while streaming, and from what is stored) and shown as buttons.
// B. Fallback: when an answer carries no usable block, a small fast-model call proposes them from the question,
//    the answer and the tools used (generateFollowups). If that fails too, no answer-specific buttons are shown
//    and the UI falls back to its generic ones.
// A button only sends its text as the user's next message: a suggestion that would change data ("Move it to
// APPR") still goes through the normal approval card. Nothing here runs a tool.
import type Anthropic from '@anthropic-ai/sdk'

export const FOLLOWUPS_PROMPT = '\n\n## Follow-up suggestions (every answer)\n'
  + 'End every answer — after all prose and after any <rca_output> block — with one line: <followups>["…","…","…"]</followups>, a JSON array of 2-3 short next questions or requests in the user\'s own voice (at most 70 characters each). Make them specific to THIS answer: name the record, machine, asset, period or number you just discussed, and offer what is genuinely useful next (a comparison, a drill-down, a check you recommended, the obvious action). Each must be something you can answer or do with your tools. Never generic ("Go deeper", "Simplify this", "Give examples", "What next?"). If a suggestion would change data in a connected system, phrase it as a request ("Raise a work order for …"); it will still need the user\'s approval. Do not mention the suggestions in your prose. Omit the line when you are asking the user a clarifying question.'

const BLOCK = /<followups>([\s\S]*?)<\/followups>/i
const GENERIC = /^(go deeper|simplify( this)?|give (me )?examples|what next\??|tell me more|explain more|more details?|continue|ok|thanks?)\W*$/i
const MAX = 3
const MAX_LEN = 90

/** Clean a raw suggestion list: plain text, short, unique, not generic, at most three. */
export function cleanFollowups(items: unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const it of items) {
    let s = String(it ?? '').replace(/[\r\n]+/g, ' ').replace(/^[\s\-*•\d.)]+/, '').replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim()
    if (!s || GENERIC.test(s)) continue
    if (s.length > MAX_LEN) s = s.slice(0, MAX_LEN - 1).replace(/\s+\S*$/, '') + '…'
    const k = s.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k); out.push(s)
    if (out.length >= MAX) break
  }
  return out
}

/** Split the <followups> block off an answer. Accepts a JSON array or one suggestion per line. */
export function parseFollowups(raw: string): { text: string; followups: string[] } {
  const m = (raw || '').match(BLOCK)
  if (!m) return { text: stripPartial(raw || ''), followups: [] }
  const text = (raw.slice(0, m.index) + raw.slice((m.index || 0) + m[0].length)).replace(/\s+$/, '')
  let items: unknown[] = []
  const inner = m[1].trim()
  try { const j = JSON.parse(inner); if (Array.isArray(j)) items = j } catch { items = inner.split(/\n|;/) }
  return { text: stripPartial(text).trim(), followups: cleanFollowups(items) }
}

/** What to show while an answer streams: no complete block, and no half-written "<followups…" at the end. */
export function visibleText(raw: string): string {
  if (!raw) return raw
  const s = raw.replace(BLOCK, '')
  return stripPartial(s)
}
function stripPartial(s: string): string {
  const open = s.toLowerCase().lastIndexOf('<followups')
  if (open >= 0 && !/<\/followups>/i.test(s.slice(open))) return s.slice(0, open).replace(/\s+$/, '')
  // A tag still being written: "<", "<f", … "<followup"
  const tail = s.match(/<[a-z]{0,9}$/i)
  if (tail && '<followups'.startsWith(tail[0].toLowerCase())) return s.slice(0, tail.index).replace(/\s+$/, '')
  return s
}

/** Fallback B: ask the fast model for 2-3 suggestions. Never throws; returns [] on any problem. */
export async function generateFollowups(client: Pick<Anthropic, 'messages'>, model: string, question: string, answer: string, tools: string[] = [], timeoutMs = 8000): Promise<string[]> {
  if (!answer || answer.length < 40) return []
  try {
    const call = client.messages.create({
      model, max_tokens: 200, temperature: 0.3,
      system: 'You suggest follow-up questions for an industrial data assistant. Reply with ONLY a JSON array of 2-3 strings: short next questions or requests in the user\'s voice (at most 70 characters each), specific to the answer (name the record, machine, asset, period or number it discusses), each answerable with the assistant\'s data tools. Never generic ("Go deeper", "Simplify this", "Give examples", "What next?").',
      messages: [{ role: 'user', content: `Question: ${question.slice(0, 1500)}\n\nTools used: ${tools.slice(0, 12).join(', ') || 'none'}\n\nAnswer:\n${answer.slice(0, 4000)}` }],
    })
    const resp = await Promise.race([call, new Promise<null>(r => setTimeout(() => r(null), timeoutMs))])
    if (!resp) return []
    const txt = (resp.content || []).map(b => (b.type === 'text' ? b.text : '')).join('').trim()
    const arr = txt.match(/\[[\s\S]*\]/)
    if (!arr) return []
    const j = JSON.parse(arr[0])
    return Array.isArray(j) ? cleanFollowups(j) : []
  } catch { return [] }
}
