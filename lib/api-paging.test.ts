import { describe, it, expect } from 'vitest'
import { recordArray, totalPages, mergeRecords, nextUrl, withPageSize, withPage } from './api-paging'

const fosPage = (names: string[], page: number, total: number) => ({ status: true, message: 'ok', data: { records: names.map(n => ({ id: n, name: n })), pagination: { page, total_pages: total, total_records: 20 } } })

describe('api-paging', () => {
  it('finds FactoryOS records and total_pages', () => {
    const j = fosPage(['user', 'UGX'], 1, 2)
    expect(recordArray(j).length).toBe(2)
    expect(totalPages(j)).toBe(2)
  })
  it('merges a second page so the newest tenant (LMAT) is not lost', () => {
    const p1 = fosPage(['user', 'UGX'], 1, 2), p2 = fosPage(['LMAT', 'ACME'], 2, 2)
    mergeRecords(p1, p2)
    expect(recordArray(p1).map((r: any) => r.name)).toEqual(['user', 'UGX', 'LMAT', 'ACME'])
  })
  it('handles DRF {count,next,results} and bare arrays', () => {
    expect(nextUrl({ count: 30, next: 'https://x/api/a/?page=2', results: [] })).toBe('https://x/api/a/?page=2')
    expect(recordArray({ results: [{ id: 1 }] }).length).toBe(1)
    const arr = [{ id: 1 }]; mergeRecords(arr, [{ id: 2 }]); expect(arr.length).toBe(2)
    expect(totalPages({ results: [] })).toBe(1)
  })
  it('builds page-size and page URLs', () => {
    expect(withPageSize('https://h/api/core/tenants', 500)).toBe('https://h/api/core/tenants?page_size=500&limit=500&per_page=500')
    expect(withPage('https://h/a?page_size=500', 2)).toBe('https://h/a?page_size=500&page=2')
  })
})
