import { describe, it, expect } from 'vitest'
import { blockedGetReason, detectProfile, looksLikeWriteRoute, PROFILES } from './backend-profiles'

describe('backend profiles', () => {
  it('loads the FactoryOS v1 profile from data', () => {
    expect(PROFILES.map(p => p.id)).toContain('factoryos-v1')
  })
  it('recognises FactoryOS v1 from its routes, whatever the param names', () => {
    const paths = ['/api/reporting/runtime-report/{slug1}/date/{slug2}', '/api/reporting/downtime-report/{a}/date/{b}', '/api/monitoring/get-daily-summary', '/api/other']
    expect(detectProfile(paths)?.id).toBe('factoryos-v1')
    expect(detectProfile(['/api/monitoring/get-daily-summary'])).toBeUndefined()
  })
  it('blocks the FactoryOS GET that writes, with or without /api and trailing slash', () => {
    expect(blockedGetReason('/api/monitoring/daily-utilization-summary/fc428934-a0bd-4a62-b464-9840d25018ab/')).toMatch(/writes/)
    expect(blockedGetReason('/monitoring/daily-utilization-summary/abc')).toMatch(/writes/)
    expect(blockedGetReason('/api/monitoring/daily-utilization-summary/abc/?x=1')).toMatch(/writes/)
  })
  it('blocks GETs whose path names a write action', () => {
    expect(blockedGetReason('/api/asset/upload-asset-image/abc/')).toMatch(/write action/)
    expect(blockedGetReason('/api/orders/delete/7')).toMatch(/write action/)
  })
  it('lets ordinary reads through', () => {
    for (const p of ['/api/reporting/runtime-report/a/date/2026-12-22/', '/api/monitoring/get-daily-summary/?date=2026-12-22', '/api/address-book', '/api/reporting/downtime-report/a/date/b/', '/api/monitoring/daily-summary-view/']) {
      expect(blockedGetReason(p)).toBeNull()
    }
  })
  it('matches write words as whole tokens only', () => {
    expect(looksLikeWriteRoute('/api/runtime-report')).toBe(false)
    expect(looksLikeWriteRoute('/api/updates-feed')).toBe(false)
    expect(looksLikeWriteRoute('/api/update-asset-summary/{id}')).toBe(true)
  })
})

import { fieldGuide } from './backend-profiles'
describe('fieldGuide', () => {
  it('names FactoryOS runtime and downtime report positions, with or without the /api prefix', () => {
    const g = fieldGuide('/reporting/runtime-report/abc123/date/2030-01-15/')!
    expect(g.columns['[7]']).toBe('Total Good')
    expect(g.columns['[15]']).toBe('Setup Time (seconds)')
    expect(fieldGuide('/api/reporting/runtime-report/abc/date/2030-01-15')!.columns['[13]']).toBe('Total Downtime (seconds)')
    expect(fieldGuide('/reporting/downtime-report/abc/date/2030-01-15/')!.columns['[9]']).toBe('Downtime (seconds)')
    expect(fieldGuide('/monitoring/get-daily-summary/')).toBeNull()
  })
})
