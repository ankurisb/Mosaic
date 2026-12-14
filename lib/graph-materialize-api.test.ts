import { describe, it, expect, vi } from 'vitest'
vi.mock('./db', () => ({ getDb: () => { throw new Error('no db in unit test') } }))
import { pickEntityOps, apiUrlCandidates } from './graph-materialize'

describe('pickEntityOps', () => {
  it('keeps entity list endpoints, shallow first, and drops noise', () => {
    const ops = pickEntityOps([
      { path: '/api/mes/shifts' },
      { path: '/api/x/y/z/machines' },
      { path: '/api/core/tenants' },
      { path: '/api/core/tenants/{id}' },
      { path: '/api/reports/assets' },
      { path: '/api/assets' },
      { path: '/api/assets/' },
    ])
    expect(ops.map(o => o.path)).toEqual(['/api/assets', '/api/core/tenants', '/api/x/y/z/machines'])
  })
  it('caps the number of ops', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ path: `/api/g${i}/machines` }))
    expect(pickEntityOps(many, 6)).toHaveLength(6)
  })
})

describe('apiUrlCandidates', () => {
  it('does not double the /api prefix when the base already carries it', () => {
    const u = apiUrlCandidates('https://devfactory.ugx.ai/api', '/api/core/tenants')
    expect(u[0]).toBe('https://devfactory.ugx.ai/api/core/tenants')
    expect(u).toContain('https://devfactory.ugx.ai/api/core/tenants/')
  })
  it('adds an /api variant and trailing slash for bare hosts', () => {
    const u = apiUrlCandidates('https://factoryos.smartudyog.in', '/machines')
    expect(u).toContain('https://factoryos.smartudyog.in/machines')
    expect(u).toContain('https://factoryos.smartudyog.in/api/machines/')
  })
})
