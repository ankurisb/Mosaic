import { describe, it, expect } from 'vitest'
import { ToolBreaker, MAX_FAILS, MAX_USAGE_FAILS, isUsageError, sourceKey } from './tool-breaker'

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

describe('ToolBreaker: usage errors', () => {
  const USAGE = 'The MCP tool reported an error: get_record works on workorders, assets, locations, pms, srs, inventory; use query_records for other objects'
  it('recognises argument errors and not source failures', () => {
    expect(isUsageError(USAGE)).toBe(true)
    expect(isUsageError('400 BMXAA8781E: unknown attribute foo')).toBe(true)
    expect(isUsageError('MCP error -32602: invalid params')).toBe(true)
    expect(isUsageError('MCP server "Maximo" did not answer within 60 s.')).toBe(false)
    expect(isUsageError('MCP call failed: connect ECONNREFUSED')).toBe(false)
    expect(isUsageError('401 Unauthorized')).toBe(false)
  })
  it('four wrong-argument calls do not block the corrected fifth (real Maximo chat, 31 Dec)', () => {
    const b = new ToolBreaker(), inp = { connection_id: 'mx' }
    for (let i = 0; i < 4; i++) b.record('mcp_call', inp, { error: USAGE })
    expect(b.check('mcp_call', inp)).toBeNull()
  })
  it('still stops a model stuck on wrong arguments', () => {
    const b = new ToolBreaker(), inp = { connection_id: 'mx' }
    for (let i = 0; i < MAX_USAGE_FAILS; i++) b.record('mcp_call', inp, { error: USAGE })
    expect(b.check('mcp_call', inp)).toMatch(/because of how they were asked/)
  })
  it('usage errors do not reset or add to the source-failure count', () => {
    const b = new ToolBreaker(), inp = { connection_id: 'mx' }
    for (let i = 0; i < MAX_FAILS - 1; i++) b.record('mcp_call', inp, { error: 'timed out' })
    b.record('mcp_call', inp, { error: USAGE })
    expect(b.check('mcp_call', inp)).toBeNull()
    b.record('mcp_call', inp, { error: 'timed out' })
    expect(b.check('mcp_call', inp)).toMatch(/failed 3 times/)
  })
})

describe('ToolBreaker: error_kind from the gateway wins over text matching', () => {
  it('usage by field, source by field', () => {
    const b = new ToolBreaker(), inp = { connection_id: 'mx' }
    for (let i = 0; i < 5; i++) b.record('mcp_call', inp, { error: 'refused', error_kind: 'usage' })
    expect(b.check('mcp_call', inp)).toBeNull()
    const c = new ToolBreaker()
    for (let i = 0; i < MAX_FAILS; i++) c.record('mcp_call', inp, { error: 'object is required … but the server crashed', error_kind: 'source' })
    expect(c.check('mcp_call', inp)).toMatch(/failed 3 times/)
  })
})
