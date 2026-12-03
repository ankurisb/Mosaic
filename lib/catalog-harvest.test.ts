import { describe, it, expect } from 'vitest'
import {
  catalogKey, rowsToFields, mergeCatalogColumns,
  POSTGRES_HARVEST_SQL, MYSQL_HARVEST_SQL, MSSQL_HARVEST_SQL,
  type CatalogField, type DraftColumn,
} from './catalog-harvest'

describe('catalogKey (matches extractSchemaFields keying)', () => {
  it('omits the schema only for Postgres default public', () => {
    expect(catalogKey('public', 'machines', 'id')).toBe('machines.id')
    expect(catalogKey('plant', 'machines', 'scrap_count')).toBe('plant.machines.scrap_count')
    // MySQL/MSSQL schemas are never "public" → always qualified (db / dbo).
    expect(catalogKey('erp_lite', 'orders', 'total')).toBe('erp_lite.orders.total')
    expect(catalogKey('dbo', 'work_orders', 'status')).toBe('dbo.work_orders.status')
    expect(catalogKey(null, 't', 'c')).toBe('t.c')
  })
})

describe('rowsToFields (shared mapper for all Phase-1 dialects)', () => {
  it('maps aliased rows, treats blank/whitespace comments as null, drops incomplete rows', () => {
    const fields = rowsToFields([
      { tschema: 'plant', tname: 'machines', cname: 'oee', dtype: 'numeric', descr: 'overall equipment effectiveness %' },
      { tschema: 'public', tname: 'orders', cname: 'total', dtype: 'numeric', descr: '   ' },   // blank → null
      { tschema: 'plant', tname: 'machines', cname: 'id', dtype: 'integer', descr: null },        // no comment
      { tschema: 'plant', tname: '', cname: 'x', dtype: 'int', descr: 'ignored' },                 // no table → dropped
    ])
    expect(fields).toEqual([
      { object_key: 'plant.machines.oee', data_type: 'numeric', description: 'overall equipment effectiveness %', tags: [], classification: null, source: 'catalog' },
      { object_key: 'orders.total', data_type: 'numeric', description: null, tags: [], classification: null, source: 'catalog' },
      { object_key: 'plant.machines.id', data_type: 'integer', description: null, tags: [], classification: null, source: 'catalog' },
    ])
  })
})

describe('harvest SQL shape', () => {
  it('reads the right catalog source per dialect and excludes system schemas', () => {
    expect(POSTGRES_HARVEST_SQL).toMatch(/pg_description/)
    expect(POSTGRES_HARVEST_SQL).toMatch(/NOT IN \('pg_catalog','information_schema'\)/)
    expect(MYSQL_HARVEST_SQL).toMatch(/column_comment/)
    expect(MYSQL_HARVEST_SQL).toMatch(/DATABASE\(\)/)   // scoped to the connection's own db
    expect(MSSQL_HARVEST_SQL).toMatch(/MS_Description/)
    expect(MSSQL_HARVEST_SQL).toMatch(/extended_properties/)
    // All alias to the shape rowsToFields expects.
    for (const sql of [POSTGRES_HARVEST_SQL, MYSQL_HARVEST_SQL, MSSQL_HARVEST_SQL]) {
      for (const alias of ['tschema', 'tname', 'cname', 'dtype', 'descr']) expect(sql).toContain(alias)
    }
    // Read-only: every harvest query is a SELECT (passes queryDatabase's allowlist).
    for (const sql of [POSTGRES_HARVEST_SQL, MYSQL_HARVEST_SQL, MSSQL_HARVEST_SQL]) {
      expect(sql.trim().toUpperCase().startsWith('SELECT')).toBe(true)
    }
  })
})

describe('mergeCatalogColumns (catalog-wins + gap-fill + provenance)', () => {
  const ai = (object_key: string, description = '', role: string | null = 'measure'): Omit<DraftColumn, 'source' | 'tags'> => ({
    object_type: 'column', object_key, description, role, data_type: 'number', unit: null,
    default_aggregation: 'sum', accumulation: 'raw', confidence: 0.9, evidence: null, status: 'proposed',
  })
  const cat = (object_key: string, description: string | null, tags: string[] = []): CatalogField => ({
    object_key, data_type: 'numeric', description, tags, classification: null, source: 'catalog',
  })

  it('catalog description wins, keeps AI role/unit, tags provenance', () => {
    const out = mergeCatalogColumns([ai('plant.machines.oee', 'AI guess')], [cat('plant.machines.oee', 'OEE % (curated)', ['governed'])])
    expect(out).toHaveLength(1)
    expect(out[0].description).toBe('OEE % (curated)')   // catalog wins
    expect(out[0].role).toBe('measure')                 // AI analytical fields kept
    expect(out[0].default_aggregation).toBe('sum')
    expect(out[0].source).toBe('catalog')
    expect(out[0].tags).toEqual(['governed'])
  })

  it('falls back to the AI description when the catalog has none', () => {
    const out = mergeCatalogColumns([ai('t.c', 'AI desc')], [cat('t.c', null)])
    expect(out[0].description).toBe('AI desc')
    expect(out[0].source).toBe('catalog')   // still catalog-known (type/key authoritative)
  })

  it('adds catalog columns the AI pass missed (coverage independent of the LLM)', () => {
    const out = mergeCatalogColumns([ai('t.a', 'a')], [cat('t.b', 'b from catalog')])
    const keys = out.map(c => c.object_key).sort()
    expect(keys).toEqual(['t.a', 't.b'])
    const b = out.find(c => c.object_key === 't.b')!
    expect(b.description).toBe('b from catalog')
    expect(b.source).toBe('catalog')
    expect(b.role).toBeNull()               // analytical fields left for the user/next analyze
  })

  it('marks AI-only columns as source ai with no tags', () => {
    const out = mergeCatalogColumns([ai('t.a', 'ai only')], [])
    expect(out[0].source).toBe('ai')
    expect(out[0].tags).toEqual([])
  })
})
