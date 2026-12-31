import { describe, it, expect } from 'vitest'
import { turnStat, byDay, alertOf, asCases } from './reliability'

const T = (content: string, calls: unknown[], extra: Record<string, unknown> = {}) => ({ id: 'ABCDEF0123', conversation_id: 'C', created_at: '2026-12-31 14:06:07', content, tool_calls: JSON.stringify(calls), question: 'Why were they cancelled?', ...extra })

describe('production reliability', () => {
  it('classifies the real 31 Dec failure: 4 wrong-request errors, then a stop; the answer admits it', () => {
    const calls = [
      { name: 'query_mcp', input: { connection_id: 'M', tool_name: 'search_records' }, result: { result: [] } },
      ...[1, 2, 3, 4].map(() => ({ name: 'query_mcp', input: { connection_id: 'M', tool_name: 'get_record' }, result: { error: 'The MCP tool reported an error: get_record works on workorders, assets; use query_records for other objects', tool_error: true } })),
      { name: 'query_mcp', input: { connection_id: 'M', tool_name: 'get_record' }, result: { error: 'Not run: this source has failed 4 times in a row in this turn', skipped: true } },
    ]
    const s = turnStat(T('My attempts to open the individual records failed because I requested them incorrectly, and further calls were then blocked for this turn.', calls))
    expect(s).toMatchObject({ calls: 6, usage_errors: 4, source_errors: 0, breaker_stops: 1, failed: true })
    expect(s.reasons).toEqual(['1 lookup(s) never succeeded', '1 stopped after repeated failures', 'answer says it could not get something'])
  })
  it('a wrong request later corrected is not a failure; approvals are not errors', () => {
    const calls = [
      { name: 'query_mcp', input: { tool_name: 'get_record' }, result: { error: 'Invalid argument: x', error_kind: 'usage' } },
      { name: 'query_mcp', input: { tool_name: 'get_record' }, result: { result: {} } },
      { name: 'query_mcp', input: { tool_name: 'create_workorder' }, result: { error: 'needs approval', blocked: true, rule: 'needs_approval' } },
    ]
    expect(turnStat(T('Done.', calls))).toMatchObject({ usage_errors: 1, source_errors: 0, failed: false })
  })
  it('a timeout never retried fails the turn; unreadable tool_calls count as none', () => {
    expect(turnStat(T('x', [{ name: 'query_database', input: { connection_id: 'D' }, result: { error: 'did not answer within 30 s' } }])).failed).toBe(true)
    expect(turnStat({ ...T('ok', []), tool_calls: '{bad' }).calls).toBe(0)
  })
  it('daily series, alert threshold, and draft cases', () => {
    const ok = (d: string) => ({ ...turnStat(T('ok', [{ name: 'q', result: {} }])), created_at: d })
    const bad = (d: string) => ({ ...turnStat(T('x', [{ name: 'q', result: { error: 'timed out' } }])), created_at: d })
    const turns = [...Array(20)].map((_, i) => ok(`2026-12-${String(10 + (i % 10)).padStart(2, '0')}`)).concat([...Array(6)].map(() => bad('2026-12-30')), [...Array(6)].map(() => ok('2026-12-31')))
    const days = byDay(turns)
    expect(days.find(d => d.date === '2026-12-30')).toMatchObject({ turns: 6, failed: 6 })
    const a = alertOf(days, '2026-12-31')
    expect(a.on).toBe(true); expect(a.message).toMatch(/50% of answers/)
    expect(alertOf(byDay(turns.slice(0, 20)), '2026-12-31').on).toBe(false)
    const cases = asCases(turns)
    expect(cases.cases.length).toBe(6); expect(cases.cases[0]).toMatchObject({ kind: 'from-production', expect: { all: [] } })
  })
})
