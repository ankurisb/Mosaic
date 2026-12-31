import { describe, it, expect } from 'vitest'
import { coerceArgs, matchEnum, closest, usageHint, correctionNote } from './arg-coerce'

const S = {
  type: 'object',
  properties: {
    object: { type: 'string', enum: ['workorders', 'assets', 'locations', 'pms', 'srs', 'inventory', 'job_plans'] },
    key: { type: 'string' },
    siteid: { type: 'string' },
    limit: { type: 'integer' },
    exact: { type: 'boolean' },
    tags: { type: 'array', items: { type: 'string' } },
    filters: { type: 'object', properties: { status: { type: 'string', enum: ['WAPPR', 'APPR', 'CAN'] } } },
  },
  required: ['object', 'key'],
}

describe('arg-coerce', () => {
  it('maps near-miss enum values only when exactly one fits', () => {
    expect(matchEnum('workorder', ['workorders', 'assets'])).toBe('workorders')
    expect(matchEnum('Work Orders', ['workorders'])).toBe('workorders')
    expect(matchEnum('sr', ['srs', 'pms'])).toBe('srs')
    expect(matchEnum('jobplan', ['job_plans'])).toBe('job_plans')
    expect(matchEnum('inventories', ['inventory'])).toBe('inventory')
    expect(matchEnum('asset', ['asset', 'assets'])).toBe('asset')
    expect(matchEnum('WO', ['workorders'])).toBeNull()
  })
  it('repairs the real failing call and reports it', () => {
    const r = coerceArgs(S, { object: 'workorder', key: 106308, siteId: 'BEDFORD', limit: '5', exact: 'true', tags: 'A', filters: { status: 'can' } })
    expect(r.args).toEqual({ object: 'workorders', key: '106308', siteid: 'BEDFORD', limit: 5, exact: true, tags: ['A'], filters: { status: 'CAN' } })
    expect(r.misses).toEqual([]); expect(r.missingRequired).toEqual([])
    expect(r.corrections.length).toBe(7)
    expect(correctionNote(r.corrections)).toMatch(/object "workorder" → "workorders"/)
  })
  it('never drops or invents: unknown values pass through with a hint', () => {
    const r = coerceArgs(S, { object: 'wrkorders', other: 1 })
    expect(r.args).toEqual({ object: 'wrkorders', other: 1 })
    expect(r.misses[0].suggestion).toBe('workorders')
    expect(r.missingRequired).toEqual(['key'])
    expect(usageHint(r)).toMatch(/did you mean "workorders".*missing required argument\(s\): key/)
  })
  it('leaves correct calls and odd schemas alone', () => {
    const ok = { object: 'assets', key: '1' }
    expect(coerceArgs(S, ok).corrections).toEqual([])
    expect(coerceArgs(undefined, ok).args).toBe(ok)
    expect(coerceArgs({ type: 'object' }, ok).args).toBe(ok)
    expect(coerceArgs(S, { object: 'assets', key: '1', limit: '5.5' }).args.limit).toBe('5.5')
    expect(coerceArgs({ type: 'object', properties: { x: { type: ['string', 'array'] } } }, { x: 'a' }).args.x).toBe('a')
  })
  it('does not rename an argument onto one already given', () => {
    const r = coerceArgs(S, { object: 'assets', key: '1', siteid: 'A', SiteID: 'B' })
    expect(r.args).toEqual({ object: 'assets', key: '1', siteid: 'A', SiteID: 'B' })
  })
  it('closest gives nothing for unrelated words', () => {
    expect(closest('banana', ['workorders', 'assets'])).toBeUndefined()
  })
})
