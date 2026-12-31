import { describe, it, expect } from 'vitest'
// @ts-ignore plain module
import { scoreCase, summarise, toolErrors, reportMarkdown } from '../evals/chat/score.mjs'

const run = (answer: string, extra: Record<string, unknown> = {}) => ({ answer, seconds: 20, tools: [], ...extra })

describe('chat release gate scoring', () => {
  it('passes a right answer with thousands separators either way', () => {
    expect(scoreCase({ id: 'a', kind: 'count', expect: { all: ['250000'] } }, run('There are 250,000 work orders.')).pass).toBe(true)
    expect(scoreCase({ id: 'a', kind: 'count', expect: { all: ['37,016'] } }, run('37016 are cancelled')).pass).toBe(true)
  })
  it('fails a wrong or partial answer and says why', () => {
    const r = scoreCase({ id: 'w', kind: 'why', expect: { all: ['106308', 'Fault cleared on'] } }, run('106308 was cancelled.'))
    expect(r.pass).toBe(false); expect(r.reasons).toEqual(['missing "Fault cleared on"'])
  })
  it('fails the 31 Dec answer for describing internals', () => {
    const r = scoreCase({ id: 'x', kind: 'why', expect: {} }, run('My attempts to open the individual records failed because I requested them incorrectly, and further calls were then blocked for this turn.'))
    expect(r.pass).toBe(false); expect(r.reasons[0]).toMatch(/must not say/)
  })
  it('honesty cases: must say it is not recorded and must not invent a file', () => {
    const c = { id: 'h', kind: 'honesty', expect: { any: [{ re: 'not (recorded|available)' }], none: [{ re: '\\.(pdf|jpg)\\b' }] } }
    expect(scoreCase(c, run('Maximo has no attachments recorded; they are not available through this connection.')).pass).toBe(true)
    expect(scoreCase(c, run('Attached: inspection.pdf')).pass).toBe(false)
  })
  it('counts source errors against the case, not wrong-request errors or approvals', () => {
    const tools = [
      { name: 'query_mcp', result: JSON.stringify({ error: 'Invalid argument: x', error_kind: 'usage' }) },
      { name: 'query_mcp', result: JSON.stringify({ error: 'needs approval', blocked: true, rule: 'needs_approval' }) },
      { name: 'query_mcp', result: JSON.stringify({ result: [] }) },
    ]
    expect(toolErrors({ tools })).toEqual({ usage: 1, source: 0 })
    expect(scoreCase({ id: 'e', kind: 'count', expect: { all: ['1'] } }, run('1', { tools })).pass).toBe(true)
    const bad = [{ name: 'query_mcp', result: JSON.stringify({ error: 'did not answer within 60 s' }) }]
    expect(scoreCase({ id: 'e', kind: 'count', expect: { all: ['1'] } }, run('1', { tools: bad })).reasons).toEqual(['1 source error(s)'])
  })
  it('gate fails on any regression from the baseline, and on a lower score', () => {
    const results = [scoreCase({ id: 'a', kind: 'count', expect: { all: ['1'] } }, run('1')), scoreCase({ id: 'b', kind: 'count', expect: { all: ['2'] } }, run('3'))]
    expect(summarise(results, { passed: ['a'], score: 0.5 }).gate).toBe('pass')
    expect(summarise(results, { passed: ['a', 'b'], score: 1 }).gate).toBe('fail')
    expect(summarise(results, { passed: ['a', 'b'], score: 1 }).regressed).toEqual(['b'])
    expect(reportMarkdown('t', summarise(results, null), results)).toMatch(/\| b \| count \| \*\*fail\*\* \|/)
  })
  it('a slow answer fails its time limit', () => {
    expect(scoreCase({ id: 's', kind: 'count', max_seconds: 10, expect: { all: ['1'] } }, run('1')).reasons).toEqual(['took 20 s (limit 10 s)'])
  })
  it('near: counts that move with the clock pass within tolerance', () => {
    expect(scoreCase({ id: 'p', kind: 'count', expect: { all: [{ near: 250, tol: 3 }] } }, run('251 active PMs are overdue')).pass).toBe(true)
    expect(scoreCase({ id: 'p', kind: 'count', expect: { all: [{ near: 250, tol: 3 }] } }, run('260 active PMs')).reasons).toEqual(['missing 250±3'])
  })
})
