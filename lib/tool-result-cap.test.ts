import { describe, it, expect } from 'vitest'
import { capToolResult } from './tool-result-cap'
describe('capToolResult', () => {
  it('passes small results through and marks cut ones as PARTIAL with how to get the rest', () => {
    expect(capToolResult('x'.repeat(100), 'query_mcp')).toBe('x'.repeat(100))
    const s = capToolResult('x'.repeat(50_000), 'query_mcp')
    expect(s.length).toBeLessThan(46_000)
    expect(s).toMatch(/PARTIAL result/); expect(s).toMatch(/compute_oee/)
    expect(capToolResult('y'.repeat(50_000), 'compute_oee')).toBe('y'.repeat(50_000))
    expect(capToolResult('z'.repeat(13_000), 'web_search')).toMatch(/TRUNCATED/)
  })
})
