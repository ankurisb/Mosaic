import { describe, it, expect } from 'vitest'
import { entityKindFromPath, findRecords, extractEntities, countDataRows } from './graph-learn'

const TENANTS = {
  status: 'success', message: 'ok',
  data: { records: [
    { id: 'a1b2c3d4-0000-4000-8000-000000000001', name: 'LMAT', created_at: '2026-12-10T08:00:00Z' },
    { id: 'a1b2c3d4-0000-4000-8000-000000000002', name: 'Acme Forge', created_at: '2026-11-01T08:00:00Z' },
    { id: 'a1b2c3d4-0000-4000-8000-000000000002', name: 'Acme Forge (dup)' },
  ] },
}

describe('entityKindFromPath', () => {
  it('maps list endpoints to entity kinds', () => {
    expect(entityKindFromPath('/core/tenants?limit=200')).toBe('tenant')
    expect(entityKindFromPath('/api/mes/machines')).toBe('asset')
    expect(entityKindFromPath('/api/assets/')).toBe('asset')
    expect(entityKindFromPath('/api/get-all-lines')).toBe('line')
    expect(entityKindFromPath('/api/plants')).toBe('plant')
  })
  it('rejects item and non-entity paths', () => {
    expect(entityKindFromPath('/core/tenants/{id}')).toBeNull()
    expect(entityKindFromPath('/api/mes/shifts')).toBeNull()
    expect(entityKindFromPath('')).toBeNull()
  })
})

describe('findRecords', () => {
  it('finds the record array inside a response envelope', () => {
    expect(findRecords(TENANTS)).toHaveLength(3)
    expect(findRecords([{ a: 1 }, { a: 2 }])).toHaveLength(2)
    expect(findRecords({ ok: true })).toEqual([])
  })
})

describe('extractEntities', () => {
  it('learns tenants (incl. LMAT) from the FactoryOS /tenants envelope', () => {
    const nodes = extractEntities({ sourceType: 'api', sourceId: 'SVC1', sourceLabel: 'Dev FactoryOS', endpoint: '/core/tenants?limit=200', json: TENANTS })
    expect(nodes).toHaveLength(2) // duplicate id deduped
    const lmat = nodes.find(n => n.label === 'LMAT')!
    expect(lmat.kind).toBe('tenant')
    expect(lmat.source_type).toBe('api')
    expect(lmat.source_id).toBe('SVC1')
    expect(lmat.natural_key).toBe('a1b2c3d4-0000-4000-8000-000000000001')
    expect(lmat.props.origin).toBe('learned')
    expect(lmat.props.endpoint).toBe('/core/tenants')
    expect(lmat.props.created_at).toBe('2026-12-10T08:00:00Z')
  })
  it('returns nothing for a non-entity endpoint', () => {
    expect(extractEntities({ sourceType: 'api', sourceId: 'S', sourceLabel: 'S', endpoint: '/api/mes/shifts', json: TENANTS })).toEqual([])
  })
  it('caps at 500 rows', () => {
    const big = { data: Array.from({ length: 800 }, (_, i) => ({ id: i, name: `M-${i}` })) }
    expect(extractEntities({ sourceType: 'api', sourceId: 'S', sourceLabel: 'S', endpoint: '/machines', json: big })).toHaveLength(500)
  })
})

describe('countDataRows', () => {
  it('counts data rows for data tools only', () => {
    expect(countDataRows('call_api', TENANTS)).toBe(3)
    expect(countDataRows('query_database', { rows: [{ a: 1 }, { a: 2 }] })).toBe(2)
    expect(countDataRows('list_operations', [{ a: 1 }])).toBe(0)
    expect(countDataRows('call_api', { error: 'HTTP 404' })).toBe(0)
    expect(countDataRows('call_api', [])).toBe(0)
  })
})
