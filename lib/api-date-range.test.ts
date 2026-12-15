import { describe, it, expect } from 'vitest'
import { expandDates, withQueryParam, filterByMatch, withoutPaging, MAX_RANGE_DAYS } from './api-date-range'

describe('call_api date fan-out helpers', () => {
  it('expands an inclusive ISO range and caps it', () => {
    expect(expandDates({ param: 'date', from: '2026-12-01', to: '2026-12-03' })).toEqual(['2026-12-01', '2026-12-02', '2026-12-03'])
    expect((expandDates({ param: 'date', from: '2026-01-01', to: '2026-12-31' }) as string[]).length).toBe(MAX_RANGE_DAYS)
    expect(typeof expandDates({ param: 'date', from: '2026-12-05', to: '2026-12-01' })).toBe('string')
    expect(typeof expandDates({ param: '', from: 'x', to: 'y' })).toBe('string')
  })
  it('sets or replaces a query param, keeping others', () => {
    expect(withQueryParam('/get-daily-summary/?page_size=500', 'date', '2026-12-10')).toBe('/get-daily-summary/?page_size=500&date=2026-12-10')
    expect(withQueryParam('/x/?date=2026-01-01&a=1', 'date', '2026-12-10')).toBe('/x/?date=2026-12-10&a=1')
    expect(withQueryParam('/x/', 'start_date', '2026-12-10')).toBe('/x/?start_date=2026-12-10')
  })
  it('keeps only rows that mention the match', () => {
    const d = { status: 'ok', data: { records: [{ machine: 'VMC-89', oee: 63 }, { machine: 'VMC-101', oee: 95 }], pagination: { page: 1 } } }
    expect(filterByMatch(d, 'vmc-89')).toEqual({ status: 'ok', data: { records: [{ machine: 'VMC-89', oee: 63 }], pagination: { page: 1 } } })
    expect(filterByMatch([{ a: 'VMC-89' }, { a: 'x' }], 'VMC-89')).toEqual([{ a: 'VMC-89' }])
  })
  it('drops explicit page params so every page is fetched', () => {
    expect(withoutPaging('/s/?page=1&page_size=500&date=x')).toBe('/s/?page_size=500&date=x')
    expect(withoutPaging('/s/?page=2')).toBe('/s/')
  })
})
