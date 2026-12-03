// lib/catalog-harvest.ts
// Tier 1 of catalog-aware semantics. Harvest the field metadata the customer ALREADY
// curated in their database/warehouse catalog — column comments/descriptions, tags,
// data types — so Mosaic reuses existing governance instead of re-deriving everything
// with the LLM. One read-only metadata query per dialect, run through the existing
// queryDatabase path (so it inherits the read-only allowlist and connection loading).
//
// Keys are built EXACTLY like extractSchemaFields (schema-qualified unless the schema is
// Postgres' default 'public'), so harvested fields merge with the dictionary draft by key.
//
// Phase 1: Postgres/Redshift, MySQL, SQL Server (plain COMMENT ON COLUMN / extended
// properties). Warehouses (Snowflake / Databricks Unity / BigQuery) are Phase 2 — see
// the TODO in harvestCatalog.
import { queryDatabase } from './tools'
import { getDb } from './db'

export interface CatalogField {
  object_key: string            // schema-qualified, same keying as extractSchemaFields
  data_type: string             // raw catalog type (informational; the LLM infers the semantic type)
  description: string | null    // column COMMENT / description, if any
  tags: string[]                // governance tags (populated for warehouses in Phase 2)
  classification: string | null // PII/semantic class if the catalog exposes it (Phase 3)
  source: 'catalog'
}

// A column draft row carrying provenance, produced by mergeCatalogColumns. Mirrors the
// StructuredDraftItem shape plus source + tags.
export interface DraftColumn {
  object_type: 'column'
  object_key: string
  description: string
  role: string | null
  data_type: string | null
  unit: string | null
  default_aggregation: string | null
  accumulation: string | null
  confidence: number
  evidence: string | null
  status: 'proposed'
  source: 'catalog' | 'ai'
  tags: string[]
}

function str(v: unknown): string { return v == null ? '' : String(v) }
function nonEmpty(v: unknown): string | null { const s = str(v).trim(); return s ? s : null }

// Key a column exactly like extractSchemaFields in lib/tools.ts: schema-qualified unless
// the schema is Postgres' default 'public'. (MySQL/MSSQL schemas are never 'public', so
// they stay qualified — matching how introspectSchema keys those dialects.)
export function catalogKey(schema: string | null | undefined, table: string, column: string): string {
  const tn = schema && schema !== 'public' ? `${schema}.${table}` : table
  return `${tn}.${column}`
}

// Every Phase-1 dialect aliases its metadata query to tschema/tname/cname/dtype/descr,
// so one pure mapper covers them all. Exported for unit testing without a live DB.
export function rowsToFields(rows: Array<Record<string, unknown>>): CatalogField[] {
  const out: CatalogField[] = []
  for (const r of rows || []) {
    const tname = str(r.tname), cname = str(r.cname)
    if (!tname || !cname) continue
    const description = nonEmpty(r.descr)
    const tags: string[] = []  // populated by the warehouse harvesters in Phase 2
    // Only emit columns the catalog actually describes (a comment or a tag). Every column
    // is present in information_schema; without a comment/tag the catalog contributed
    // nothing, so it must NOT be marked catalog-sourced (that would mislabel LLM-inferred
    // fields as "from catalog"). Commentless columns still flow through the normal AI path.
    if (!description && tags.length === 0) continue
    out.push({
      object_key: catalogKey(r.tschema == null ? null : String(r.tschema), tname, cname),
      data_type: str(r.dtype),
      description,
      tags, classification: null, source: 'catalog',
    })
  }
  return out
}

// Postgres / Redshift — column comments live in pg_catalog.pg_description, joined to the
// table's relid via pg_statio_all_tables. information_schema supplies the authoritative
// schema/table/column/type and the ordinal that pg_description keys comments by.
export const POSTGRES_HARVEST_SQL = `
  SELECT c.table_schema AS tschema, c.table_name AS tname, c.column_name AS cname,
         c.data_type AS dtype, pgd.description AS descr
  FROM information_schema.columns c
  JOIN pg_catalog.pg_statio_all_tables st
    ON st.schemaname = c.table_schema AND st.relname = c.table_name
  LEFT JOIN pg_catalog.pg_description pgd
    ON pgd.objoid = st.relid AND pgd.objsubid = c.ordinal_position
  WHERE c.table_schema NOT IN ('pg_catalog','information_schema')
  ORDER BY c.table_schema, c.table_name, c.ordinal_position`

// MySQL — the comment is column_comment on information_schema.columns. Scope to the
// connection's own database via DATABASE() (so we don't pull columns from other schemas
// the user can see); table_schema is then the database name, matching introspectSchema,
// which keys MySQL tables by database.
export const MYSQL_HARVEST_SQL = `
  SELECT c.table_schema AS tschema, c.table_name AS tname, c.column_name AS cname,
         c.data_type AS dtype, NULLIF(c.column_comment, '') AS descr
  FROM information_schema.columns c
  WHERE c.table_schema = DATABASE()
  ORDER BY c.table_schema, c.table_name, c.ordinal_position`

// SQL Server — descriptions are MS_Description extended properties keyed by object/column id.
export const MSSQL_HARVEST_SQL = `
  SELECT s.name AS tschema, t.name AS tname, col.name AS cname,
         ty.name AS dtype, CAST(ep.value AS NVARCHAR(4000)) AS descr
  FROM sys.columns col
  JOIN sys.tables t  ON t.object_id = col.object_id
  JOIN sys.schemas s ON s.schema_id = t.schema_id
  JOIN sys.types ty  ON ty.user_type_id = col.user_type_id
  LEFT JOIN sys.extended_properties ep
    ON ep.major_id = col.object_id AND ep.minor_id = col.column_id
       AND ep.class = 1 AND ep.name = 'MS_Description'
  ORDER BY s.name, t.name, col.column_id`

const HARVEST_MAX = 10000 // one row per column; plenty for very wide schemas

async function harvestVia(connectionId: string, sql: string): Promise<CatalogField[]> {
  const res = await queryDatabase(connectionId, sql, { maxRows: HARVEST_MAX }) as { rows?: Array<Record<string, unknown>> }
  return rowsToFields(res.rows || [])
}

// Harvest the catalog for a connection. Best-effort: returns [] when the engine/catalog
// has nothing, the dialect isn't supported yet, or the metadata query fails (older
// server, permissions) — callers treat an empty harvest as "no catalog metadata".
export async function harvestCatalog(connectionId: string): Promise<CatalogField[]> {
  let dialect = 'postgres'
  try {
    const sql = getDb()
    const rows = await sql`SELECT dialect FROM db_connections WHERE id=${connectionId}` as Array<{ dialect: string }>
    if (!rows.length) return []
    dialect = rows[0]?.dialect || 'postgres'
  } catch { return [] }
  try {
    switch (dialect) {
      case 'postgres':
      case 'redshift':
        return await harvestVia(connectionId, POSTGRES_HARVEST_SQL)
      case 'mysql':
        return await harvestVia(connectionId, MYSQL_HARVEST_SQL)
      case 'mssql':
        return await harvestVia(connectionId, MSSQL_HARVEST_SQL)
      // TODO(phase2): Snowflake (INFORMATION_SCHEMA.COLUMNS.COMMENT + TAG_REFERENCES),
      // Databricks Unity (system.information_schema.columns.comment + column_tags),
      // BigQuery (INFORMATION_SCHEMA.COLUMN_FIELD_PATHS.description + policy tags).
      case 'snowflake':
      case 'databricks':
      case 'bigquery':
        return []
      default:
        return []
    }
  } catch {
    return []
  }
}

// Merge AI-proposed columns with harvested catalog fields. Pure (unit-tested without a DB):
//  - catalog WINS on description (its comment is authoritative, human/AI-curated);
//  - catalog columns the AI pass missed are ADDED, so coverage no longer depends on the
//    LLM completing (a truncated structured pass can't drop a catalog-known column);
//  - every column is tagged with provenance ('catalog' when harvested, else 'ai') + tags.
// The semantic data_type (number/string/…) and role/unit/aggregation stay the LLM's — the
// catalog's raw SQL type is informational and not force-overwritten here.
export function mergeCatalogColumns(
  aiColumns: Array<Omit<DraftColumn, 'source' | 'tags'>>,
  catalog: CatalogField[],
): DraftColumn[] {
  // A column is "catalog-sourced" only when the catalog actually contributed meaning —
  // a description or a governance tag. Merely existing in information_schema is not it.
  const contributes = (c: CatalogField | undefined): c is CatalogField => !!c && (!!c.description || c.tags.length > 0)
  const catByKey = new Map(catalog.map(c => [c.object_key, c]))
  const out: DraftColumn[] = aiColumns.map(c => {
    const cat = catByKey.get(c.object_key)
    return {
      ...c,
      description: cat?.description || c.description || '',
      source: (contributes(cat) ? 'catalog' : 'ai') as 'catalog' | 'ai',
      tags: cat?.tags ?? [],
    }
  })
  const seen = new Set(out.map(c => c.object_key))
  for (const cat of catalog) {
    if (seen.has(cat.object_key) || !contributes(cat)) continue
    out.push({
      object_type: 'column', object_key: cat.object_key, description: cat.description || '',
      role: null, data_type: null, unit: null, default_aggregation: null, accumulation: null,
      confidence: 0, evidence: null, status: 'proposed', source: 'catalog', tags: cat.tags,
    })
  }
  return out
}
