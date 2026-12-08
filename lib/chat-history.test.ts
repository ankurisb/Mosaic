import { describe, test, it, expect } from 'vitest'
import { sanitizeHistory, stripThinkingBlocks, reconstructHistory, parseStoredToolCalls, trimHistory } from './chat-history'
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

describe('trimHistory', () => {
  it('returns history unchanged when under budget', () => {
    const h = [txt('user', 'hi'), txt('assistant', 'hello')]
    expect(trimHistory(h, 120_000)).toBe(h)
  })

  it('pins the current user question through a long tool loop (regression: "enquiries never came through")', () => {
    // Reproduce the ASK Automotive failure: a short preamble turn, then the real
    // question, then a long tool loop whose big tool_results blow the budget.
    const big = 'x'.repeat(4_000)
    const hist: Anthropic.MessageParam[] = [
      txt('user', 'In ask automotive, I need the answer to following enquiries'), // index 0 (anchor)
      txt('assistant', 'Your message came through without the enquiries, paste them.'),
      txt('user', 'QUESTION: average avoidable loss per machine per day?'),        // the pinned question
    ]
    for (let i = 0; i < 30; i++) {                                                 // 30 tool rounds of fat results
      hist.push(asstTool(`t${i}`))
      hist.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: big }] })
    }
    const trimmed = trimHistory(hist, 60_000)
    const serial = JSON.stringify(trimmed)
    expect(serial.length).toBeLessThanOrEqual(60_000)                              // under budget
    // The question MUST survive — this is the whole point of the fix.
    const keptQuestion = trimmed.some(m => typeof m.content === 'string' && (m.content as string).includes('QUESTION:'))
    expect(keptQuestion).toBe(true)
    // The anchor (first message) is kept too.
    expect(trimmed[0]).toBe(hist[0])
    // And the result stays valid once sanitised (no orphaned tool blocks survive).
    expect(() => sanitizeHistory(trimmed)).not.toThrow()
  })

  it('keeps order and still trims when the question is the first message', () => {
    const big = 'y'.repeat(5_000)
    const hist: Anthropic.MessageParam[] = [txt('user', 'the only question')]
    for (let i = 0; i < 20; i++) { hist.push(asstTool(`u${i}`)); hist.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `u${i}`, content: big }] }) }
    const trimmed = trimHistory(hist, 40_000)
    expect(JSON.stringify(trimmed).length).toBeLessThanOrEqual(40_000)
    expect(trimmed[0]).toBe(hist[0])
  })
})

describe('reconstructHistory', () => {
  // Persisted rows, in order (role/content/tool_calls) — as the route loads them.
  const rows = [
    { role: 'user', content: 'scope to sandbox and find the worst machine' },
    { role: 'assistant', content: 'LATHE-01 is lowest at 74.43%.', tool_calls: JSON.stringify([
      { name: 'scope_sources', input: { source_ids: ['sbx'] }, result: 'Scoped to 1 source.' },
      { name: 'query_database', input: { sql: 'SELECT ...' }, result: { rows: [{ machine: 'LATHE-01', oee: 74.43 }] } },
    ]) },
    { role: 'user', content: 'did you call any tools?' },
  ]

  it('rebuilds each tool-using turn as real tool_use/tool_result blocks + text', () => {
    const h = reconstructHistory(rows)
    // user, assistant(tool_use x2), user(tool_result x2), assistant(text), user
    expect(h.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])

    const uses = blocks(h[1]); const results = blocks(h[2])
    expect(uses.map(b => b.name)).toEqual(['scope_sources', 'query_database'])
    expect(results.every(b => b.type === 'tool_result')).toBe(true)
    // every tool_use id is answered by a tool_result with the same id
    expect(results.map(b => b.tool_use_id).sort()).toEqual(uses.map(b => b.id).sort())
    // the actual query rows are threaded back (not just a prose note)
    expect(String(results[1].content)).toContain('LATHE-01')
    // the assistant's final text is preserved as its own turn; ends on the question
    expect(h[3]).toEqual({ role: 'assistant', content: 'LATHE-01 is lowest at 74.43%.' })
    expect(h[4]).toEqual({ role: 'user', content: 'did you call any tools?' })
  })

  it('produces a transcript that survives sanitizeHistory unchanged (pairing is valid)', () => {
    const h = reconstructHistory(rows)
    expect(sanitizeHistory(h)).toEqual(h)
  })

  it('emits plain text turns for rows without tool_calls', () => {
    const h = reconstructHistory([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello, no tools here' },
    ])
    expect(h).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello, no tools here' },
    ])
  })

  it('uses the DB content for the tool turn, independent of any client text', () => {
    // The persisted assistant content is the synthesis text; reconstruction
    // takes it verbatim (no dependence on what the panel displayed).
    const h = reconstructHistory([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'final synthesis', tool_calls: JSON.stringify([{ name: 'query_database', result: { rows: [] } }]) },
    ])
    expect(blocks(h[1])[0].name).toBe('query_database')
    expect(h[3]).toEqual({ role: 'assistant', content: 'final synthesis' })
  })

  it('drops a leading assistant row so history starts on a user message', () => {
    const h = reconstructHistory([
      { role: 'assistant', content: 'orphan opener' },
      { role: 'user', content: 'q' },
    ])
    expect(h[0].role).toBe('user')
    expect(h).toHaveLength(1)
  })

  it('truncates oversized tool results to the cap', () => {
    const big = 'x'.repeat(50)
    const h = reconstructHistory([
      { role: 'user', content: 'u' },
      { role: 'assistant', content: 'a', tool_calls: JSON.stringify([{ name: 'call_api', result: big }]) },
    ], 10)
    const result = String(blocks(h[2])[0].content)
    expect(result.startsWith('xxxxxxxxxx')).toBe(true)
    expect(result).toContain('[truncated]')
    expect(result.length).toBeLessThan(big.length + 20)
  })
})
