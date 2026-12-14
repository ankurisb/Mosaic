import { describe, it, expect } from 'vitest'
import { callApiUrlVariants, looksLikeHtml } from './api-path-variants'

describe('callApiUrlVariants', () => {
  const base = 'https://factoryos.smartudyog.in'
  it('tries the trailing-slash form right after the literal request (ASK daily summary)', () => {
    const v = callApiUrlVariants(base, '/api/monitoring', '/get-daily-summary', 'date=2026-12-08')
    expect(v[0]).toBe(base + '/api/monitoring/get-daily-summary?date=2026-12-08')
    expect(v[1]).toBe(base + '/api/monitoring/get-daily-summary/?date=2026-12-08')
  })
  it('handles a caller that repeats the base path or the group name', () => {
    expect(callApiUrlVariants(base, '/api/monitoring', '/api/monitoring/get-filters', '')).toContain(base + '/api/monitoring/get-filters/')
    expect(callApiUrlVariants(base, '/api/monitoring', '/monitoring/get-filters', '')).toContain(base + '/api/monitoring/get-filters/')
  })
  it('adds an /api prefix when the base has none', () => {
    expect(callApiUrlVariants('https://h', '', '/core/tenants', '')).toContain('https://h/api/core/tenants/')
  })
  it('never emits duplicates or double slashes', () => {
    const v = callApiUrlVariants(base, '/api/monitoring/', 'get-x', '')
    expect(new Set(v).size).toBe(v.length)
    expect(v.every(u => !u.slice(8).includes('//'))).toBe(true)
  })
  it('detects HTML fallbacks', () => {
    expect(looksLikeHtml('<!DOCTYPE html><html>')).toBe(true)
    expect(looksLikeHtml('{"data":[]}')).toBe(false)
  })
})
