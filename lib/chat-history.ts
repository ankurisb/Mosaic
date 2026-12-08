// lib/chat-history.ts
// Keep a tool-using message history well-formed for the Anthropic API.
// History trimming (last-N slice, char-budget trimming) can cut between an
// assistant's tool_use block and the following user's tool_result, leaving an
// orphan. The API then rejects the ENTIRE request with
//   "unexpected tool_use_id found in tool_result blocks" (orphan tool_result), or
//   "tool_use ids were found without tool_result blocks" (orphan tool_use).
// sanitizeHistory drops any unmatched tool block on either side and removes
// messages left empty, so the request is always valid however it was trimmed.
import type Anthropic from '@anthropic-ai/sdk'

type Block = { type?: string; id?: string; tool_use_id?: string }

export function sanitizeHistory(hist: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  // Forward pass: a user tool_result must match the IMMEDIATELY preceding
  // assistant message's tool_use ids.
  const pass1: Anthropic.MessageParam[] = []
  let prevToolUseIds = new Set<string>()
  for (const m of hist) {
    if (Array.isArray(m.content)) {
      if (m.role === 'user') {
        const kept = (m.content as Block[]).filter(b => b.type === 'tool_result' ? prevToolUseIds.has(String(b.tool_use_id)) : true)
        prevToolUseIds = new Set()
        if (kept.length) pass1.push({ role: 'user', content: kept as typeof m.content })
      } else {
        prevToolUseIds = new Set((m.content as Block[]).filter(b => b.type === 'tool_use').map(b => String(b.id)))
        pass1.push(m)
      }
    } else {
      prevToolUseIds = new Set()
      pass1.push(m)
    }
  }
  // Backward pass: an assistant tool_use must be answered by the IMMEDIATELY
  // following user message's tool_results.
  const out: Anthropic.MessageParam[] = []
  for (let i = 0; i < pass1.length; i++) {
    const m = pass1[i]
    if (Array.isArray(m.content) && m.role === 'assistant' && (m.content as Block[]).some(b => b.type === 'tool_use')) {
      const next = pass1[i + 1]
      const answered = new Set<string>()
      if (next && Array.isArray(next.content) && next.role === 'user') {
        for (const b of next.content as Block[]) if (b.type === 'tool_result') answered.add(String(b.tool_use_id))
      }
      const kept = (m.content as Block[]).filter(b => b.type === 'tool_use' ? answered.has(String(b.id)) : true)
      if (kept.length) out.push({ role: 'assistant', content: kept as typeof m.content })
      // else: drop the assistant message entirely (all its tool_use are unanswered)
    } else {
      out.push(m)
    }
  }
  return out
}

// stripThinkingBlocks removes extended-thinking blocks (thinking /
// redacted_thinking) from assistant messages. An extended-thinking block carries
// a signature bound to the exact conversation prefix at mint time. When thinking
// is NOT enabled for the current request, the thinking-binding-controls beta —
// whose prefix_mismatch_behavior:"drop_block" tolerates a changed prefix — is not
// attached, so replaying a now-stale block (the prefix changed because the tool
// loop trimmed middle messages) makes the API reject the whole turn with
// "Invalid signature in thinking block … bound to a different conversation".
// This bit the deepest multi-call queries: thinking is minted early and echoed
// back into history every turn, but once the loop crosses the tool-call budget
// the synthesis/build turns run with thinking OFF and no beta — so the stale
// blocks must be dropped from history before those turns. An assistant message
// left empty (it held only thinking) is removed; tool_use/text blocks are kept
// (tool pairing is already guaranteed by sanitizeHistory).
// ── Thread the real tool transcript through history (Copilot panel) ──────────
// The panel sends text-only turns, so by default the model never sees the
// tool_use/tool_result blocks it produced and, in a long thread, can deny tool
// calls it made or fail to reason over prior results. reconstructHistory rebuilds
// the model history from the PERSISTED conversation rows (role, content,
// tool_calls — in order), emitting each tool-using turn as proper tool_use +
// tool_result pairs. Rebuilding from the DB (not matching against the client's
// text) is deliberate: the persisted assistant content is the turn's final/
// synthesis text and can differ from what the panel accumulated, so a
// content-match is unreliable — the DB keeps content and its tool_calls together.
// sanitizeHistory/trimHistory downstream keep the pairing valid under trimming.
export const HIST_TOOL_RESULT_CAP = 12_000
export type StoredToolCall = { name?: string; input?: unknown; result?: unknown }
export function parseStoredToolCalls(tc: unknown): StoredToolCall[] {
  if (!tc) return []
  try { const p = typeof tc === 'string' ? JSON.parse(tc) : tc; return Array.isArray(p) ? p as StoredToolCall[] : [] } catch { return [] }
}
export function reconstructHistory(
  dbRows: Array<{ role?: string; content?: string; tool_calls?: unknown }>,
  cap: number = HIST_TOOL_RESULT_CAP,
): Anthropic.MessageParam[] {
  const rows = [...dbRows]
  while (rows.length && rows[0].role === 'assistant') rows.shift()   // history must start on a user turn
  const out: Anthropic.MessageParam[] = []
  let n = 0
  for (const r of rows) {
    const role = r.role === 'assistant' ? 'assistant' : 'user'
    const content = String(r.content || '')
    const calls = role === 'assistant' ? parseStoredToolCalls(r.tool_calls) : []
    if (calls.length) {
      const uses: Anthropic.ToolUseBlockParam[] = []
      const results: Anthropic.ToolResultBlockParam[] = []
      for (const c of calls) {
        const id = `hist_${n++}`
        uses.push({ type: 'tool_use', id, name: String(c.name || 'tool'), input: (c.input ?? {}) as Record<string, unknown> })
        let rs: string
        try { rs = typeof c.result === 'string' ? c.result : JSON.stringify(c.result ?? null) } catch { rs = '"[unserializable]"' }
        if (rs.length > cap) rs = rs.slice(0, cap) + ' …[truncated]'
        results.push({ type: 'tool_result', tool_use_id: id, content: rs })
      }
      out.push({ role: 'assistant', content: uses })
      out.push({ role: 'user', content: results })
      if (content.trim()) out.push({ role: 'assistant', content })
    } else {
      out.push({ role, content: content.trim() ? content : '(no content)' })
    }
  }
  return out
}

// trimHistory keeps the serialised history under a soft char budget while the
// agentic tool loop grows it. It pins two indices that must survive trimming:
//  • index 0 (the conversation anchor), and
//  • the current user QUESTION — the last user turn whose content is a plain
//    string (tool_result turns carry ARRAY content, so this skips them).
// Without the question pin, a long tool loop (user Q → assistant tool_use → user
// tool_result → …) pushes the question into the middle, the oldest-middle drop
// trims it out, and the synthesis turn sees only the anchor + recent tool results
// — so the model answers as if the question never arrived ("your message came
// through without the enquiries"). Callers run sanitizeHistory() on the result,
// which repairs any tool_use/tool_result pair left orphaned; the pinned question
// is plain text, always valid to keep on its own.
export function trimHistory(hist: Anthropic.MessageParam[], maxChars: number): Anthropic.MessageParam[] {
  if (JSON.stringify(hist).length <= maxChars) return hist
  let qIdx = -1
  for (let k = hist.length - 1; k >= 0; k--) {
    if (hist[k].role === 'user' && typeof hist[k].content === 'string') { qIdx = k; break }
  }
  const pinned = new Set<number>([0])
  if (qIdx >= 0) pinned.add(qIdx)
  const recentStart = Math.max(1, hist.length - 10)
  for (let dropUpto = 1; dropUpto <= recentStart; dropUpto++) {
    const candidate = hist.filter((_, i) => pinned.has(i) || i >= dropUpto)
    if (JSON.stringify(candidate).length <= maxChars) return candidate
  }
  return hist.filter((_, i) => pinned.has(i) || i >= recentStart)
}

export function stripThinkingBlocks(hist: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = []
  for (const m of hist) {
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      const kept = (m.content as Block[]).filter(b => b.type !== 'thinking' && b.type !== 'redacted_thinking')
      if (kept.length) out.push({ role: 'assistant', content: kept as typeof m.content })
      // else: the message was thinking-only — drop it entirely
    } else {
      out.push(m)
    }
  }
  return out
}
