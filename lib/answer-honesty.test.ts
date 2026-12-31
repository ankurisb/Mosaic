import { describe, it, expect } from 'vitest'
import { gapNote, HONESTY_PROMPT } from './answer-honesty'
import { ToolBreaker } from './tool-breaker'

describe('honest answers on failure', () => {
  it('prompt keeps "no data" and "could not retrieve" apart and bans internals', () => {
    expect(HONESTY_PROMPT).toMatch(/has no such data/)
    expect(HONESTY_PROMPT).toMatch(/couldn't retrieve/)
    expect(HONESTY_PROMPT).toMatch(/requested incorrectly/)
  })
  it('a failed lookup never later fixed is reported when the answer is silent about it', () => {
    const b = new ToolBreaker()
    b.record('query_mcp', { connection_id: 'M', tool_name: 'get_record' }, { error: 'MCP server "Maximo" did not answer within 60 s.', connection: 'Maximo' })
    const n = gapNote(b.unresolved(), 'Robot 5754 had 4 cancelled work orders.')
    expect(n).toMatch(/Maximo \(it did not answer in time\)/)
    expect(gapNote(b.unresolved(), "I couldn't retrieve the work orders from Maximo.")).toBeNull()
  })
  it('a later success on the same source and tool clears the gap; approvals are not gaps', () => {
    const b = new ToolBreaker()
    b.record('query_mcp', { connection_id: 'M', tool_name: 'get_record' }, { error: 'Invalid argument: x', error_kind: 'usage', connection: 'Maximo' })
    b.record('query_mcp', { connection_id: 'M', tool_name: 'get_record' }, { result: {}, connection: 'Maximo' })
    b.record('query_mcp', { connection_id: 'M', tool_name: 'create_workorder' }, { error: 'needs approval', blocked: true, rule: 'needs_approval' })
    expect(b.unresolved()).toEqual([])
    expect(gapNote(b.unresolved(), 'x')).toBeNull()
  })
  it('names sources in plain words and caps the list', () => {
    const n = gapNote([{ tool: 't', source: 'conn:ABC', error: '403 Forbidden' }, { tool: 't', source: 'Fabric', error: 'ECONNREFUSED' }], 'ok')
    expect(n).toMatch(/one of the data sources \(access was refused\); Fabric \(it could not be reached\)/)
  })
})
