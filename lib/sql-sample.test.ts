import { describe, it, expect } from 'vitest'
import { sampleRowsSql, pickSampleTables } from './sql-sample'
import { tableOf, colOf, ident } from './graph-materialize'

describe('sampleRowsSql', () => {
  it('uses TOP on SQL Server / Fabric', () => {
    expect(sampleRowsSql('mssql', 'dbo.dim_asset', 3)).toBe('SELECT TOP 3 * FROM dbo.dim_asset')
    expect(sampleRowsSql('mssql', 'dbo.my table')).toBe('SELECT TOP 3 * FROM dbo.[my table]')
  })
  it('uses LIMIT elsewhere', () => {
    expect(sampleRowsSql('postgres', 'plant.sqlth_te', 2)).toBe('SELECT * FROM plant.sqlth_te LIMIT 2')
    expect(sampleRowsSql('mysql', 'a-b')).toBe('SELECT * FROM `a-b` LIMIT 3')
    expect(sampleRowsSql(undefined, 't')).toBe('SELECT * FROM t LIMIT 3')
  })
})

describe('pickSampleTables', () => {
  it('puts dimension/master tables first and test tables last', () => {
    const t = ['cs_str_204', 'cs_zz_test_x', 'fact_oee', 'meta_refresh', 'dim_asset', 'cs_p_204_v1_old'].map(name => ({ name }))
    const picked = pickSampleTables(t, 4).map(x => x.name)
    expect(picked).toEqual(['dim_asset', 'fact_oee', 'cs_str_204', 'meta_refresh'])
  })
})

describe('graph key parsing', () => {
  it('takes the table as everything before the last dot', () => {
    expect(tableOf('dbo.dim_asset.asset_name')).toBe('dbo.dim_asset')
    expect(colOf('dbo.dim_asset.asset_name')).toBe('asset_name')
    expect(tableOf('machines.machine_id')).toBe('machines')
    expect(tableOf('nodot')).toBe('')
  })
  it('quotes each part of a qualified name', () => {
    expect(ident('dbo.dim_asset')).toBe('dbo.dim_asset')
    expect(ident('my schema.t')).toBe('"my schema".t')
  })
})
