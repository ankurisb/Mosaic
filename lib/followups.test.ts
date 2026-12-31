import { describe, it, expect } from 'vitest'
import { parseFollowups, visibleText, cleanFollowups, generateFollowups, FOLLOWUPS_PROMPT } from './followups'

const ANSWER = 'Work order **350000 is now approved (APPR)** in Maximo. Before scheduling, check 297555 and 247367 for duplication.'

describe('follow-up buttons', () => {
  it('splits a JSON block off the answer and keeps the prose intact', () => {
    const r = parseFollowups(`${ANSWER}\n\n<followups>["Check 297555 and 247367 for duplicates","Show BOILER 4404's failure history","Schedule WO 350000 for this week"]</followups>`)
    expect(r.text).toBe(ANSWER)
    expect(r.followups).toEqual(['Check 297555 and 247367 for duplicates', "Show BOILER 4404's failure history", 'Schedule WO 350000 for this week'])
  })
  it('works after an <rca_output> block and with a line list instead of JSON', () => {
    const r = parseFollowups(`Text.\n<rca_output>{"renderers":[]}</rca_output>\n<followups>\n- Compare with last month\n- Which shift had most stops?\n</followups>`)
    expect(r.text).toContain('<rca_output>')
    expect(r.followups).toEqual(['Compare with last month', 'Which shift had most stops?'])
  })
  it('drops generic suggestions, duplicates and markdown; keeps at most three; shortens long ones', () => {
    expect(cleanFollowups(['Go deeper', 'Simplify this', 'What next?', '**Compare** Line 1 vs Line 2', 'compare line 1 vs line 2', '"Show PM backlog"', 'a', 'b', 'c'])).toEqual(['Compare Line 1 vs Line 2', 'Show PM backlog', 'a'])
    const long = cleanFollowups(['x '.repeat(80)])[0]
    expect(long.length).toBeLessThanOrEqual(90); expect(long.endsWith('…')).toBe(true)
  })
  it('no block: text unchanged, no buttons', () => {
    expect(parseFollowups(ANSWER)).toEqual({ text: ANSWER, followups: [] })
  })
  it('hides the block while it streams, including a half-written tag', () => {
    expect(visibleText(`${ANSWER}\n<followups>["Check 29`)).toBe(ANSWER)
    expect(visibleText(`${ANSWER}\n<follow`)).toBe(ANSWER)
    expect(visibleText(`${ANSWER}\n<`)).toBe(ANSWER)
    expect(visibleText(`${ANSWER}\n<followups>["a"]</followups>`)).toBe(`${ANSWER}\n`)
    expect(visibleText('Values < 5 are fine')).toBe('Values < 5 are fine')     // a real "<" in prose stays
    expect(visibleText('Use <b>bold</b>')).toBe('Use <b>bold</b>')
  })
  it('a broken block is still removed from the text', () => {
    const r = parseFollowups(`${ANSWER}\n<followups>["unterminated`)
    expect(r.text).toBe(ANSWER); expect(r.followups).toEqual([])
  })
  it('fallback call: parses the model\'s array, ignores junk, times out quietly', async () => {
    const client = (text: string, delay = 0) => ({ messages: { create: async () => { await new Promise(r => setTimeout(r, delay)); return { content: [{ type: 'text', text }] } } } }) as never
    expect(await generateFollowups(client('Sure: ["Check 297555 for duplicates","Go deeper","Show asset 14404 history"]'), 'm', 'q', ANSWER)).toEqual(['Check 297555 for duplicates', 'Show asset 14404 history'])
    expect(await generateFollowups(client('no array here'), 'm', 'q', ANSWER)).toEqual([])
    expect(await generateFollowups(client('["late"]', 200), 'm', 'q', ANSWER, [], 50)).toEqual([])
    const throws = { messages: { create: async () => { throw new Error('credit') } } } as never
    expect(await generateFollowups(throws, 'm', 'q', ANSWER)).toEqual([])
    expect(await generateFollowups(client('["x"]'), 'm', 'q', 'ok')).toEqual([])          // too short to bother
  })
  it('prompt keeps the safety line about writes and forbids generic chips', () => {
    expect(FOLLOWUPS_PROMPT).toMatch(/still need the user's approval/)
    expect(FOLLOWUPS_PROMPT).toMatch(/Never generic/)
    expect(FOLLOWUPS_PROMPT).toMatch(/Omit the line when you are asking the user a clarifying question/)
  })
})
