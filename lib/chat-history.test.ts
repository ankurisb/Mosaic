import { describe, test, it, expect } from 'vitest'
import { sanitizeHistory, stripThinkingBlocks, buildHistoryWithTools, parseStoredToolCalls } from './chat-history'
import type Anthropic from '@anthropic-ai/sdk'

const txt = (role: 'user' | 'assistant', t: string): Anthropic.MessageParam => ({ role, content: t })
const asstTool = (id: string): Anthropic.MessageParam => ({ role: 'assistant', content: [{ type: 'text', text: 'calling' }, { type: 'tool_use', id, name: 'call_api', input: {} }] })
const userResult = (id: string): Anthropic.MessageParam => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] })
// An assistant turn that opens with a signed thinking block, as minted during an
// RCA thinking turn and echoed back into history (route.ts).
const asstThinkTool = (id: string): Anthropic.MessageParam => ({ role: 'assistant', content: [
  { type: 'thinking', thinking: 'reasoning…', signature: 'sig-bound-to-old-prefix' },
  { type: 'text', text: 'calling' },
  { type: 'tool_use', id, name: 'call_api', input: {} },
] })

describe('sanitizeHistory', () => {
  test('leaves a well-formed tool exchange untouched', () => {
    const h = [txt('user', 'hi'), asstTool('t1'), userResult('t1'), txt('assistant', 'done')]
    expect(sanitizeHistory(h)).toEqual(h)
  })

  test('drops an orphaned tool_result whose tool_use was trimmed away (the 400 bug)', () => {
    // trimHistory cut the assistant(tool_use), leaving the user(tool_result) first
    const h = [userResult('t1'), txt('assistant', 'answer')]
    const out = sanitizeHistory(h)
    expect(out).toEqual([txt('assistant', 'answer')])
  })

  test('drops an orphaned tool_result mixed with text, keeps the text', () => {
    const h: Anthropic.MessageParam[] = [
      { role: 'user', content: [{ type: 'text', text: 'q' }, { type: 'tool_result', tool_use_id: 'gone', content: 'x' }] },
    ]
    const out = sanitizeHistory(h)
    expect(out).toHaveLength(1)
    expect((out[0].content as unknown[]).length).toBe(1)
    expect((out[0].content as { type: string }[])[0].type).toBe('text')
  })

  test('drops an assistant tool_use that was never answered', () => {
    const h = [txt('user', 'hi'), asstTool('t1'), txt('user', 'next question')]
    const out = sanitizeHistory(h)
    // the assistant message had ONLY an unanswered tool_use (plus text) -> text kept, tool_use dropped
    expect(out).toHaveLength(3)
    const assistantContent = out[1].content as { type: string }[]
    expect(assistantContent.every(b => b.type !== 'tool_use')).toBe(true)
    expect(assistantContent.some(b => b.type === 'text')).toBe(true)
  })

  test('keeps matched pairs while dropping an unmatched one in the same list', () => {
    const h = [txt('user', 'hi'), asstTool('good'), userResult('good'), userResult('orphan')]
    const out = sanitizeHistory(h)
    // the trailing orphan user(tool_result) is dropped; the good pair stays
    expect(out).toEqual([txt('user', 'hi'), asstTool('good'), userResult('good')])
  })

  test('multiple tool_use in one assistant message, only answered ones kept', () => {
    const h: Anthropic.MessageParam[] = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'x', input: {} }, { type: 'tool_use', id: 'b', name: 'y', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] },
    ]
    const out = sanitizeHistory(h)
    const ids = (out[0].content as { type: string; id?: string }[]).filter(b => b.type === 'tool_use').map(b => b.id)
    expect(ids).toEqual(['a'])
  })
})

describe('stripThinkingBlocks', () => {
  test('removes a stale thinking block but keeps text + tool_use (the synthesis-turn 400 bug)', () => {
    const h = [txt('user', 'hi'), asstThinkTool('t1'), userResult('t1')]
    const out = stripThinkingBlocks(h)
    const asst = out[1].content as { type: string }[]
    expect(asst.some(b => b.type === 'thinking')).toBe(false)
    expect(asst.map(b => b.type)).toEqual(['text', 'tool_use'])
    // user/tool_result message is untouched, so sanitizeHistory pairing still holds
    expect(out[2]).toEqual(userResult('t1'))
  })

  test('drops an assistant message that held only a thinking block', () => {
    const h: Anthropic.MessageParam[] = [
      txt('user', 'hi'),
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 's' }] },
      txt('assistant', 'final answer'),
    ]
    const out = stripThinkingBlocks(h)
    expect(out).toEqual([txt('user', 'hi'), txt('assistant', 'final answer')])
  })

  test('removes redacted_thinking blocks too', () => {
    const h: Anthropic.MessageParam[] = [
      { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'abc' }, { type: 'text', text: 'hi' }] },
    ]
    const out = stripThinkingBlocks(h)
    expect((out[0].content as { type: string }[]).map(b => b.type)).toEqual(['text'])
  })

  test('leaves plain string and tool-only messages untouched', () => {
    const h = [txt('user', 'hi'), asstTool('t1'), userResult('t1'), txt('assistant', 'done')]
    expect(stripThinkingBlocks(h)).toEqual(h)
  })
})

// ── Copilot panel: thread the real tool transcript through history ───────────
type Block = { type: string; id?: string; tool_use_id?: string; name?: string; content?: unknown }
const blocks = (m: { content: unknown }) => (Array.isArray(m.content) ? m.content : []) as Block[]

describe('parseStoredToolCalls', () => {
  it('parses a JSON string, passes an array through, and is safe on junk', () => {
    expect(parseStoredToolCalls('[{"name":"query_database"}]')).toEqual([{ name: 'query_database' }])
    expect(parseStoredToolCalls([{ name: 'x' }])).toEqual([{ name: 'x' }])
    expect(parseStoredToolCalls(null)).toEqual([])
    expect(parseStoredToolCalls('{not json')).toEqual([])
    expect(parseStoredToolCalls('{"a":1}')).toEqual([])   // object, not array
  })
})

describe('buildHistoryWithTools', () => {
  const client = [
    { role: 'user', content: 'scope to sandbox and find the worst machine' },
    { role: 'assistant', content: 'LATHE-01 is lowest at 74.43%.' },
    { role: 'user', content: 'did you call any tools?' },
  ]
  const db = [
    { content: 'LATHE-01 is lowest at 74.43%.', tool_calls: JSON.stringify([
      { name: 'scope_sources', input: { source_ids: ['sbx'] }, result: 'Scoped to 1 source.' },
      { name: 'query_database', input: { sql: 'SELECT ...' }, result: { rows: [{ machine: 'LATHE-01', oee: 74.43 }] } },
    ]) },
  ]

  it('enriches the matching assistant turn with real tool_use/tool_result blocks', () => {
    const h = buildHistoryWithTools(client, db)
    // user, assistant(tool_use x2), user(tool_result x2), assistant(text), user
    expect(h.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])

    const uses = blocks(h[1]); const results = blocks(h[2])
    expect(uses.map(b => b.type)).toEqual(['tool_use', 'tool_use'])
    expect(uses.map(b => b.name)).toEqual(['scope_sources', 'query_database'])
    expect(results.every(b => b.type === 'tool_result')).toBe(true)
    // every tool_use id is answered by a tool_result with the same id
    expect(results.map(b => b.tool_use_id).sort()).toEqual(uses.map(b => b.id).sort())
    // the actual query rows are threaded back (not just a prose note)
    expect(String(results[1].content)).toContain('LATHE-01')
    // the assistant's final text is preserved as its own turn
    expect(h[3]).toEqual({ role: 'assistant', content: 'LATHE-01 is lowest at 74.43%.' })
  })

  it('produces a transcript that survives sanitizeHistory unchanged (pairing is valid)', () => {
    const h = buildHistoryWithTools(client, db)
    expect(sanitizeHistory(h)).toEqual(h)
  })

  it('leaves turns with no matching record as plain text (graceful fallback)', () => {
    const h = buildHistoryWithTools(client, [])
    expect(h).toEqual(client.map(m => ({ role: m.role, content: m.content })))
  })

  it('matches by content, not position — an un-tooled assistant turn stays text', () => {
    const c = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello, no tools here' },
      { role: 'user', content: 'now scope and query' },
      { role: 'assistant', content: 'done, worst is LATHE-01' },
      { role: 'user', content: 'which tools?' },
    ]
    const rows = [{ content: 'done, worst is LATHE-01', tool_calls: JSON.stringify([{ name: 'query_database', result: { rows: [] } }]) }]
    const h = buildHistoryWithTools(c, rows)
    // user, assistant(text, untouched), user, assistant(tool_use), user(tool_result), assistant(text), user
    expect(h[1]).toEqual({ role: 'assistant', content: 'hello, no tools here' })   // untouched
    expect(h[2]).toEqual({ role: 'user', content: 'now scope and query' })
    expect(blocks(h[3])[0].type).toBe('tool_use')                                  // the right turn got enriched
    expect(blocks(h[3])[0].name).toBe('query_database')
  })

  it('drops a leading assistant turn so history starts on a user message', () => {
    const c = [
      { role: 'assistant', content: 'orphan opener' },
      { role: 'user', content: 'q' },
    ]
    const h = buildHistoryWithTools(c, [])
    expect(h[0].role).toBe('user')
    expect(h).toHaveLength(1)
  })

  it('truncates oversized tool results to the cap', () => {
    const big = 'x'.repeat(50)
    const rows = [{ content: 'a', tool_calls: JSON.stringify([{ name: 'call_api', result: big }]) }]
    const h = buildHistoryWithTools([{ role: 'user', content: 'u' }, { role: 'assistant', content: 'a' }], rows, 10)
    const result = String(blocks(h[2])[0].content)
    expect(result.startsWith('xxxxxxxxxx')).toBe(true)
    expect(result).toContain('[truncated]')
    expect(result.length).toBeLessThan(big.length + 20)
  })
})
