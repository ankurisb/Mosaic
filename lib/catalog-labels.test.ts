import { describe, it, expect } from 'vitest'
import { catalogSystemLabel } from './catalog-labels'

describe('catalogSystemLabel', () => {
  it('names the governance system per dialect', () => {
    expect(catalogSystemLabel('postgres')).toBe('PostgreSQL')
    expect(catalogSystemLabel('redshift')).toBe('Redshift')
    expect(catalogSystemLabel('mysql')).toBe('MySQL')
    expect(catalogSystemLabel('mssql')).toBe('SQL Server')
    expect(catalogSystemLabel('snowflake')).toBe('Snowflake')
    expect(catalogSystemLabel('databricks')).toBe('Unity Catalog')
    expect(catalogSystemLabel('bigquery')).toBe('BigQuery')
  })
  it('is case-insensitive and falls back to the generic label', () => {
    expect(catalogSystemLabel('SNOWFLAKE')).toBe('Snowflake')
    expect(catalogSystemLabel('mongodb')).toBe('catalog')
    expect(catalogSystemLabel(null)).toBe('catalog')
    expect(catalogSystemLabel(undefined)).toBe('catalog')
  })
})
