import { describe, it, expect } from 'vitest'
import {
  catalogKey, rowsToFields, mergeCatalogColumns,
  POSTGRES_HARVEST_SQL, MYSQL_HARVEST_SQL, MSSQL_HARVEST_SQL,
  snowflakeHarvestSQL, databricksHarvestSQL, bigQueryHarvestSQL,
  snowflakeTagSQL, databricksTagSQL, applyTags,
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
  it('maps commented columns, treats blank comments as absent, drops commentless + incomplete rows', () => {
    const fields = rowsToFields([
      { tschema: 'plant', tname: 'machines', cname: 'oee', dtype: 'numeric', descr: 'overall equipment effectiveness %' },
      { tschema: 'public', tname: 'orders', cname: 'total', dtype: 'numeric', descr: '   ' },   // blank → not catalog-sourced
      { tschema: 'plant', tname: 'machines', cname: 'id', dtype: 'integer', descr: null },        // no comment → excluded
      { tschema: 'plant', tname: '', cname: 'x', dtype: 'int', descr: 'ignored' },                 // no table → dropped
    ])
    // Only the column the catalog actually describes is emitted; commentless columns
    // flow through the normal AI path and must not be mislabelled "from catalog".
    expect(fields).toEqual([
      { object_key: 'plant.machines.oee', data_type: 'numeric', description: 'overall equipment effectiveness %', tags: [], classification: null, source: 'catalog' },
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

describe('warehouse keying (labels are never "public" → always qualified, matching introspectSchema)', () => {
  it('keys Snowflake / Databricks / BigQuery labels like extractSchemaFields', () => {
    expect(catalogKey('MYDB.SALES', 'orders', 'total')).toBe('MYDB.SALES.orders.total')  // Snowflake DATABASE.SCHEMA
    expect(catalogKey('PUBLIC', 'machines', 'oee')).toBe('PUBLIC.machines.oee')          // Snowflake default schema (uppercase, not "public")
    expect(catalogKey('main.plant', 't', 'c')).toBe('main.plant.t.c')                    // Databricks catalog.schema
    expect(catalogKey('analytics', 'events', 'ts')).toBe('analytics.events.ts')          // BigQuery dataset
  })
  it('maps warehouse rows (aliased to label/table/col/type/comment) through rowsToFields', () => {
    const fields = rowsToFields([
      { tschema: 'MYDB.SALES', tname: 'orders', cname: 'total', dtype: 'NUMBER', descr: 'order grand total' },
      { tschema: 'MYDB.SALES', tname: 'orders', cname: 'id', dtype: 'NUMBER', descr: null },  // commentless → excluded
    ])
    expect(fields).toEqual([
      { object_key: 'MYDB.SALES.orders.total', data_type: 'NUMBER', description: 'order grand total', tags: [], classification: null, source: 'catalog' },
    ])
  })
})

describe('warehouse harvest SQL (comment harvest, read-only, right source)', () => {
  it('Snowflake reads INFORMATION_SCHEMA.COLUMNS.comment, db-prefixed and schema-scoped', () => {
    const sql = snowflakeHarvestSQL('MYDB', ['PUBLIC', 'SALES'])
    expect(sql.trim().toUpperCase().startsWith('SELECT')).toBe(true)
    expect(sql).toContain('"MYDB".INFORMATION_SCHEMA.COLUMNS')
    expect(sql).toContain('comment')
    expect(sql).toContain("table_schema IN ('PUBLIC','SALES')")
  })
  it('Databricks reads Unity information_schema.columns.comment, catalog-prefixed; no WHERE when all schemas', () => {
    const scoped = databricksHarvestSQL('main', ['plant'])
    expect(scoped.trim().toUpperCase().startsWith('SELECT')).toBe(true)
    expect(scoped).toContain('`main`.information_schema.columns')
    expect(scoped).toContain('comment')
    expect(scoped).toContain("table_schema IN ('plant')")
    expect(databricksHarvestSQL('main', null)).not.toMatch(/WHERE/)   // all schemas in the catalog
  })
  it('BigQuery reads COLUMN_FIELD_PATHS.description, top-level columns only', () => {
    const sql = bigQueryHarvestSQL('proj', 'analytics')
    expect(sql.trim().toUpperCase().startsWith('SELECT')).toBe(true)
    expect(sql).toContain('`proj.analytics.INFORMATION_SCHEMA.COLUMN_FIELD_PATHS`')
    expect(sql).toContain('description')
    expect(sql).toContain('column_name = field_path')   // excludes nested STRUCT sub-fields
  })
})

describe('warehouse tag harvest (Phase 3)', () => {
  it('reads the bulk column-tag source per warehouse, SELECT-only', () => {
    const sf = snowflakeTagSQL('MYDB', ['PLANT', 'ERP'])
    expect(sf).toMatch(/ACCOUNT_USAGE\.TAG_REFERENCES/)
    expect(sf).toMatch(/object_database = 'MYDB'/)
    expect(sf).toMatch(/object_schema IN \('PLANT','ERP'\)/)
    expect(sf).toMatch(/column_name IS NOT NULL/)        // column-level tags only
    const db = databricksTagSQL('main', ['plant'])
    expect(db).toMatch(/information_schema\.column_tags/)
    expect(db).toMatch(/`main`\./)                        // scoped to the catalog
    expect(db).toMatch(/WHERE schema_name IN \('plant'\)/)
    expect(databricksTagSQL('main', null)).not.toMatch(/WHERE/)  // all schemas when unscoped
    for (const sql of [sf, db]) expect(sql.trim().toUpperCase().startsWith('SELECT')).toBe(true)
  })

  const field = (object_key: string, description: string | null): CatalogField =>
    ({ object_key, data_type: 'numeric', description, tags: [], classification: null, source: 'catalog' })

  it('overlays tags onto commented fields and dedupes', () => {
    const fields = [field('plant.machines.oee', 'OEE %')]
    const out = applyTags(fields, new Map([['plant.machines.oee', ['pii=false', 'owner=ops', 'pii=false']]]))
    expect(out).toHaveLength(1)
    expect(out[0].tags).toEqual(['pii=false', 'owner=ops'])   // deduped
    expect(out[0].description).toBe('OEE %')                   // comment untouched
  })

  it('appends a tag-only column (governance tag, no comment) as catalog-sourced', () => {
    const out = applyTags([], new Map([['plant.machines.cost_center', ['sensitivity=restricted']]]))
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ object_key: 'plant.machines.cost_center', description: null, tags: ['sensitivity=restricted'], source: 'catalog' })
    // and it survives the merge as catalog-sourced (contributes via tags)
    const merged = mergeCatalogColumns([], out)
    expect(merged[0].source).toBe('catalog')
    expect(merged[0].tags).toEqual(['sensitivity=restricted'])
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

  it('a catalog entry with no description/tags does not mark the column catalog-sourced', () => {
    const out = mergeCatalogColumns([ai('t.c', 'AI desc')], [cat('t.c', null)])
    expect(out[0].description).toBe('AI desc')
    expect(out[0].source).toBe('ai')   // catalog contributed nothing → stays AI-sourced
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

  it('knownKeys bounds catalog-only additions to the introspected schema', () => {
    const cat2 = (k: string) => cat(k, 'from catalog')
    // t.b is in the schema → added; t.z is beyond introspectSchema's cap → excluded.
    const known = new Set(['t.a', 't.b'])
    const out = mergeCatalogColumns([ai('t.a', 'a')], [cat2('t.b'), cat2('t.z')], known)
    expect(out.map(c => c.object_key).sort()).toEqual(['t.a', 't.b'])
  })
})
