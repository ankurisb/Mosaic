import { describe, it, expect } from 'vitest'
import { annotateCompleteness } from './completeness'
const first = (o: unknown) => Object.keys(o as object)[0]
describe('annotateCompleteness — every source signal becomes one first-key warning', () => {
  it.each([
    ['query_database', { rows: Array(200).fill({}), rowCount: 200, truncated: true }, 200],
    ['call_api', { data: Array(10).fill({}), _capped: true, _total: 900, _returned: 10 }, 10],
    ['call_api', { items: Array(100).fill({}), _pagination_note: 'Mosaic followed 3 page(s) (100 records) — remaining pages not read: x' }, 100],
    ['query_prism', { total: 250, devices: Array(100).fill({}) }, 100],
    ['run_code', { stdout: 'x'.repeat(50), stdout_truncated: true }, 50],
    ['read_file_server', { sheets: [{ sheet: 'A', rows: Array(5).fill({}), row_count: 9, truncated: true }] }, 5],
  ])('%s', (tool, res, returned) => {
    const r = annotateCompleteness(tool, res) as Record<string, any>
    expect(first(r)).toBe('incomplete_result')
    expect(r.incomplete_result.returned).toBe(returned)
    expect(r.incomplete_result.warning).toMatch(/^INCOMPLETE/)
  })
  it('leaves complete, error and already-marked results alone', () => {
    const ok = { rows: [{ a: 1 }], rowCount: 1 }
    expect(annotateCompleteness('query_database', ok)).toBe(ok)
    const err = { error: 'x', truncated: true }
    expect(annotateCompleteness('query_database', err)).toBe(err)
    const marked = { incomplete_result: { returned: 1 }, truncated: true }
    expect(annotateCompleteness('query_database', marked)).toBe(marked)
  })
})

describe('InfluxQL GROUP BY returns every group', () => {
  it('one row per series, with the tag as a column', async () => {
    const { parseInfluxQlResult } = await import('./tools')
    const r = parseInfluxQlResult({ results: [{ series: [
      { name: 'sensor', tags: { machine: 'CNC-01' }, columns: ['time', 'avg_temp'], values: [[0, 45]] },
      { name: 'sensor', tags: { machine: 'MILL-01' }, columns: ['time', 'avg_temp'], values: [[0, 59]] },
    ] }] })
    expect(r.rows).toEqual([{ machine: 'CNC-01', time: 0, avg_temp: 45 }, { machine: 'MILL-01', time: 0, avg_temp: 59 }])
  })
})
