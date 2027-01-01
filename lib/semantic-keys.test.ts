import { describe, it, expect } from 'vitest'
import { normalizeDraftKeys } from './semantic-keys'
import { pickEntityTables } from './graph-materialize'

const known = ['dbo.dim_asset.asset_code', 'dbo.dim_asset.asset_name', 'dbo.dim_asset.tenant_key', 'dbo.fact_oee.oee', 'dbo.fact_oee.asset_id', 'dbo.dim_asset.asset_id']

describe('normalizeDraftKeys', () => {
  it('maps dropped schema prefixes and unique bare columns back to schema keys', () => {
    const r = normalizeDraftKeys([
      { object_type: 'column', object_key: 'dim_asset.asset_code', role: 'identifier' },
      { object_type: 'column', object_key: 'oee', role: 'measure' },
      { object_type: 'column', object_key: 'asset_id', role: 'identifier' },          // ambiguous: 2 tables
      { object_type: 'column', object_key: 'dbo.fact_oee.nonexistent', role: 'measure' },
      { object_type: 'table', object_key: 'fact_oee', description: 'OEE' },
    ], known)
    expect(r.items.map(i => i.object_key).sort()).toEqual(['dbo.dim_asset.asset_code', 'dbo.fact_oee', 'dbo.fact_oee.oee'])
    expect(r.dropped).toBe(2)
  })
  it('keeps the draft with a role when two map to one key', () => {
    const r = normalizeDraftKeys([
      { object_type: 'column', object_key: 'dbo.fact_oee.oee', role: null, description: 'long description here' },
      { object_type: 'column', object_key: 'fact_oee.oee', role: 'measure', description: 'x' },
    ], known)
    expect(r.items).toHaveLength(1)
    expect(r.items[0].role).toBe('measure')
  })
})

describe('pickEntityTables', () => {
  it('uses the asset table and its code, not the tenant key or event tables', () => {
    const raw = new Map([
      ['dbo.dim_asset', { ids: ['tenant_key', 'org_id', 'asset_id', 'asset_code'], dims: ['asset_type', 'line_name'], cols: ['tenant_key', 'org_id', 'asset_id', 'asset_code', 'asset_name', 'asset_type', 'line_name'] }],
      ['dbo.fact_downtime_event', { ids: ['downtime_id', 'asset_id'], dims: [], cols: ['downtime_id', 'asset_id'] }],
    ])
    const out = pickEntityTables(raw)
    expect([...out.keys()]).toEqual(['dbo.dim_asset'])
    expect(out.get('dbo.dim_asset')).toMatchObject({ ids: ['asset_code'], label: 'asset_name' })
  })
  it('falls back to tables whose id names a thing when no entity table exists', () => {
    const raw = new Map([
      ['production_logs', { ids: ['id', 'machine_id'], dims: ['line'], cols: ['id', 'machine_id', 'line'] }],
      ['shifts', { ids: ['shift_id'], dims: [], cols: ['shift_id'] }],
    ])
    const out = pickEntityTables(raw)
    expect([...out.keys()]).toEqual(['production_logs'])
    expect(out.get('production_logs')!.ids).toEqual(['machine_id'])
  })
  it('keeps a plain machines(id, name) table', () => {
    const out = pickEntityTables(new Map([['machines', { ids: ['id'], dims: [], cols: ['id', 'name', 'type'] }]]))
    expect(out.get('machines')).toMatchObject({ ids: ['id'], label: 'name' })
  })
})
