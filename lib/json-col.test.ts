import { describe, it, expect } from 'vitest'
import { jsonCol } from './json-col'

describe('jsonCol', () => {
  it('passes through values the SQLite layer already parsed', () => {
    const arr = [{ type: 'email', label: 'a@b.co' }]
    expect(jsonCol(arr, [])).toBe(arr)
  })
  it('parses text (Postgres) and falls back on junk or empty', () => {
    expect(jsonCol('[{"type":"email","label":"a@b.co"}]', [])).toEqual([{ type: 'email', label: 'a@b.co' }])
    expect(jsonCol('not json', ['x'])).toEqual(['x'])
    expect(jsonCol(null, {})).toEqual({})
    expect(jsonCol('', 1)).toBe(1)
  })
  it('the old pattern fails on parsed values (regression guard)', () => {
    const parsed = [{ type: 'email', label: 'a@b.co' }]
    let r: unknown[] = []
    try { r = JSON.parse(String(parsed)) } catch { r = [] }
    expect(r).toEqual([])                     // what the scheduler used to get
    expect(jsonCol(parsed, [])).toHaveLength(1)
  })
})
