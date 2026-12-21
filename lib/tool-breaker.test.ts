import { describe, it, expect } from 'vitest'
import { ToolBreaker, MAX_FAILS, sourceKey } from './tool-breaker'

describe('ToolBreaker', () => {
  const q = { connection_id: 'DB1', sql: 'SELECT 1' }
  const timeout = { error: 'query_database failed: the database did not respond within 30s.' }

  it('refuses a source after MAX_FAILS consecutive failures, with the last error', () => {
    const b = new ToolBreaker()
    for (let i = 0; i < MAX_FAILS; i++) { expect(b.check('query_database', q)).toBeNull(); b.record('query_database', q, timeout) }
    const msg = b.check('query_database', { ...q, sql: 'SELECT 2' })
    expect(msg).toMatch(/failed 3 times in a row/)
    expect(msg).toMatch(/did not respond within 30s/)
  })

  it('is per source: another connection and other tools on other sources still run', () => {
    const b = new ToolBreaker()
    for (let i = 0; i < MAX_FAILS; i++) b.record('query_database', q, timeout)
    expect(b.check('query_database', { connection_id: 'DB2', sql: 'x' })).toBeNull()
    expect(b.check('query_mcp', { connection_id: 'MCP1', tool_name: 't' })).toBeNull()
    // same connection through another tool is the same source
    expect(sourceKey('describe_table', { connection_id: 'DB1' })).toBe(sourceKey('query_database', q))
  })

  it('a success resets the count', () => {
    const b = new ToolBreaker()
    b.record('query_database', q, timeout); b.record('query_database', q, timeout)
    b.record('query_database', q, { rows: [] })
    b.record('query_database', q, timeout)
    expect(b.check('query_database', q)).toBeNull()
  })

  it('tools without a connection are keyed by tool name', () => {
    const b = new ToolBreaker()
    for (let i = 0; i < MAX_FAILS; i++) b.record('web_search', { query: String(i) }, { error: 'blocked' })
    expect(b.check('web_search', { query: 'z' })).toMatch(/Not run/)
    expect(b.check('run_code', { code: '1' })).toBeNull()
  })
})
