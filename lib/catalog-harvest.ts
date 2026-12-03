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
// properties). Phase 2: Snowflake, Databricks (Unity Catalog, incl. AI-generated
// comments), BigQuery — column comments/descriptions. Governance tags are Phase 3.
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

// --- Governance tags (Phase 3) ----------------------------------------------------
// Warehouse column tags are harvested with a SECOND metadata query, run independently of
// the comment query and failing closed to no-tags (a tag-permission error must never lose
// the comments). A tag renders as "name=value" (or just "name" when it has no value).
function fmtTag(name: unknown, value: unknown): string | null {
  const n = str(name).trim(); if (!n) return null
  const v = str(value).trim(); return v ? `${n}=${v}` : n
}
function addTag(map: Map<string, string[]>, key: string, name: unknown, value: unknown): void {
  const tag = fmtTag(name, value); if (!key || !tag) return
  const arr = map.get(key) || []; if (!arr.includes(tag)) arr.push(tag); map.set(key, arr)
}

// Overlay harvested tags onto the comment-derived fields, and append tag-only columns — a
// column with a governance tag but no comment is still catalog-sourced. Pure/testable.
export function applyTags(fields: CatalogField[], tagsByKey: Map<string, string[]>): CatalogField[] {
  const byKey = new Map(fields.map(f => [f.object_key, f]))
  for (const f of fields) {
    const t = tagsByKey.get(f.object_key)
    if (t && t.length) f.tags = Array.from(new Set([...f.tags, ...t]))
  }
  for (const [key, tags] of tagsByKey) {
    if (byKey.has(key) || !tags.length) continue
    const added: CatalogField = { object_key: key, data_type: '', description: null, tags: [...tags], classification: null, source: 'catalog' }
    byKey.set(key, added); fields.push(added)
  }
  return fields
}

// Snowflake column tags — the bulk source is SNOWFLAKE.ACCOUNT_USAGE.TAG_REFERENCES
// (INFORMATION_SCHEMA.TAG_REFERENCES is a per-object table function, not bulk-queryable).
// Needs IMPORTED PRIVILEGES on the SNOWFLAKE db; without it this fails closed to no tags
// (comments unaffected), and ACCOUNT_USAGE has refresh latency — so tags are best-effort.
export function snowflakeTagSQL(db: string, schemas: string[]): string {
  const inList = schemas.map(s => `'${s}'`).join(',')
  return `SELECT object_schema, object_name, column_name, tag_name, tag_value`
    + ` FROM SNOWFLAKE.ACCOUNT_USAGE.TAG_REFERENCES`
    + ` WHERE object_database = '${db}' AND object_schema IN (${inList}) AND column_name IS NOT NULL`
}

// Databricks (Unity) column tags — system-standard, no extra grant beyond catalog read.
export function databricksTagSQL(cat: string, schemas: string[] | null): string {
  const where = schemas && schemas.length ? `WHERE schema_name IN (${schemas.map(s => `'${s}'`).join(',')})` : ''
  return `SELECT schema_name, table_name, column_name, tag_name, tag_value`
    + ` FROM ${cat ? `\`${cat}\`.` : ''}information_schema.column_tags ${where} ORDER BY schema_name, table_name`
}

// --- Warehouses (Phase 2) ---------------------------------------------------------
// Harvest column comments from the warehouse catalog. Each harvester mirrors the
// corresponding introspectSchema branch's scoping + label construction EXACTLY (same
// parse helpers, same per-group loop, same label), adding the catalog comment column —
// so the keys line up with the dictionary draft. Queries run through queryDatabase
// (read-only allowlist). Governance tags / policy tags are deferred to Phase 3: they
// need separate queries and extra grants, whereas comments (including Databricks'
// AI-generated column comments) are the high-value metadata and read with no extra privs.
// All build the aliased {tschema=label, tname, cname, dtype, descr} rows the shared
// rowsToFields() expects; warehouse labels are never 'public', so catalogKey keeps them
// fully qualified (DATABASE.SCHEMA.table.col / catalog.schema.table.col / dataset.table.col).

export function snowflakeHarvestSQL(db: string, schemas: string[]): string {
  const inList = schemas.map(s => `'${s}'`).join(',')
  return `SELECT table_schema, table_name, column_name, data_type, comment`
    + ` FROM ${db ? `"${db}".` : ''}INFORMATION_SCHEMA.COLUMNS`
    + ` WHERE table_schema IN (${inList}) ORDER BY table_schema, table_name, ordinal_position`
}

export function databricksHarvestSQL(cat: string, schemas: string[] | null): string {
  const where = schemas && schemas.length ? `WHERE table_schema IN (${schemas.map(s => `'${s}'`).join(',')})` : ''
  return `SELECT table_schema, table_name, column_name, data_type, comment`
    + ` FROM ${cat ? `\`${cat}\`.` : ''}information_schema.columns ${where} ORDER BY table_schema, table_name`
}

export function bigQueryHarvestSQL(project: string, dataset: string): string {
  // COLUMN_FIELD_PATHS carries column descriptions. Filter to top-level columns
  // (field_path = column_name) so keys match introspectSchema's column-level rows and
  // nested STRUCT sub-fields don't create keys the dictionary doesn't have.
  return `SELECT table_name, column_name, data_type, description`
    + ` FROM \`${project}.${dataset}.INFORMATION_SCHEMA.COLUMN_FIELD_PATHS\``
    + ` WHERE column_name = field_path ORDER BY table_name`
}

async function harvestSnowflake(connectionId: string, databaseName: string, schemaName: unknown): Promise<CatalogField[]> {
  const { parseSnowflakeSchemas } = await import('./snowflake')
  const defaultDb = String(databaseName || '').replace(/["';]/g, '')
  const targets = parseSnowflakeSchemas(schemaName, defaultDb)
  if (!targets.length) return []
  const byDb = new Map<string, typeof targets>()
  for (const t of targets) { const k = t.db || ''; if (!byDb.has(k)) byDb.set(k, []); byDb.get(k)!.push(t) }
  const rows: Array<Record<string, unknown>> = []
  for (const [db, schemas] of byDb) {
    const labelBySchema = new Map(schemas.map(s => [s.schema, s.label]))
    const res = await queryDatabase(connectionId, snowflakeHarvestSQL(db, schemas.map(s => s.schema)), { maxRows: HARVEST_MAX }) as { rows?: Array<Record<string, unknown>> }
    for (const rec of res.rows || []) {
      const ts = String(rec.TABLE_SCHEMA ?? rec.table_schema)
      rows.push({ tschema: labelBySchema.get(ts) || ts, tname: rec.TABLE_NAME ?? rec.table_name, cname: rec.COLUMN_NAME ?? rec.column_name, dtype: rec.DATA_TYPE ?? rec.data_type, descr: rec.COMMENT ?? rec.comment })
    }
  }
  const fields = rowsToFields(rows)
  const tagsByKey = new Map<string, string[]>()
  for (const [db, schemas] of byDb) {
    try {
      const labelBySchema = new Map(schemas.map(s => [s.schema, s.label]))
      const tr = await queryDatabase(connectionId, snowflakeTagSQL(db, schemas.map(s => s.schema)), { maxRows: HARVEST_MAX }) as { rows?: Array<Record<string, unknown>> }
      for (const rec of tr.rows || []) {
        const ts = String(rec.OBJECT_SCHEMA ?? rec.object_schema)
        const key = catalogKey(labelBySchema.get(ts) || ts, String(rec.OBJECT_NAME ?? rec.object_name), String(rec.COLUMN_NAME ?? rec.column_name))
        addTag(tagsByKey, key, rec.TAG_NAME ?? rec.tag_name, rec.TAG_VALUE ?? rec.tag_value)
      }
    } catch { /* tags best-effort — never lose comments */ }
  }
  return applyTags(fields, tagsByKey)
}

async function harvestDatabricks(connectionId: string, databaseName: string, schemaName: unknown): Promise<CatalogField[]> {
  const { parseDatabricksSchemas } = await import('./databricks')
  const defaultCatalog = String(databaseName || '').replace(/[`;]/g, '')
  const targets = parseDatabricksSchemas(schemaName, defaultCatalog)
  const byCat = new Map<string, string[]>()
  for (const t of targets) { const k = t.catalog || ''; if (!byCat.has(k)) byCat.set(k, []); byCat.get(k)!.push(t.schema) }
  const groups: Array<{ cat: string; schemas: string[] | null }> = targets.length
    ? [...byCat.entries()].map(([cat, schemas]) => ({ cat, schemas }))
    : [{ cat: defaultCatalog, schemas: null }]
  const rows: Array<Record<string, unknown>> = []
  for (const { cat, schemas } of groups) {
    const res = await queryDatabase(connectionId, databricksHarvestSQL(cat, schemas), { maxRows: HARVEST_MAX }) as { rows?: Array<Record<string, unknown>> }
    for (const rec of res.rows || []) {
      const ts = String(rec.table_schema ?? rec.TABLE_SCHEMA)
      rows.push({ tschema: cat ? `${cat}.${ts}` : ts, tname: rec.table_name ?? rec.TABLE_NAME, cname: rec.column_name ?? rec.COLUMN_NAME, dtype: rec.data_type ?? rec.DATA_TYPE, descr: rec.comment ?? rec.COMMENT })
    }
  }
  const fields = rowsToFields(rows)
  const tagsByKey = new Map<string, string[]>()
  for (const { cat, schemas } of groups) {
    try {
      const tr = await queryDatabase(connectionId, databricksTagSQL(cat, schemas), { maxRows: HARVEST_MAX }) as { rows?: Array<Record<string, unknown>> }
      for (const rec of tr.rows || []) {
        const ts = String(rec.schema_name ?? rec.SCHEMA_NAME)
        const key = catalogKey(cat ? `${cat}.${ts}` : ts, String(rec.table_name ?? rec.TABLE_NAME), String(rec.column_name ?? rec.COLUMN_NAME))
        addTag(tagsByKey, key, rec.tag_name ?? rec.TAG_NAME, rec.tag_value ?? rec.TAG_VALUE)
      }
    } catch { /* tags best-effort — never lose comments */ }
  }
  return applyTags(fields, tagsByKey)
}

async function harvestBigQuery(connectionId: string, databaseName: string, schemaName: unknown): Promise<CatalogField[]> {
  const { parseBigQueryDatasets } = await import('./bigquery')
  const billingProject = String(databaseName || '').replace(/[`;]/g, '')
  const targets = parseBigQueryDatasets(schemaName, billingProject)
  if (!targets.length) return []
  const rows: Array<Record<string, unknown>> = []
  for (const t of targets) {
    const res = await queryDatabase(connectionId, bigQueryHarvestSQL(t.project, t.dataset), { maxRows: HARVEST_MAX }) as { rows?: Array<Record<string, unknown>> }
    for (const rec of res.rows || []) {
      rows.push({ tschema: t.label, tname: rec.table_name, cname: rec.column_name, dtype: rec.data_type, descr: rec.description })
    }
  }
  return rowsToFields(rows)
}

// Harvest the catalog for a connection. Best-effort: returns [] when the engine/catalog
// has nothing, the dialect isn't supported yet, or the metadata query fails (older
// server, permissions) — callers treat an empty harvest as "no catalog metadata".
export async function harvestCatalog(connectionId: string): Promise<CatalogField[]> {
  let dialect = 'postgres', databaseName = '', schemaName: unknown = null
  try {
    const sql = getDb()
    const rows = await sql`SELECT dialect, database_name, schema_name FROM db_connections WHERE id=${connectionId}` as Array<{ dialect: string; database_name: string; schema_name: unknown }>
    if (!rows.length) return []
    dialect = rows[0]?.dialect || 'postgres'
    databaseName = rows[0]?.database_name || ''
    schemaName = rows[0]?.schema_name ?? null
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
      case 'snowflake':
        return await harvestSnowflake(connectionId, databaseName, schemaName)
      case 'databricks':
        return await harvestDatabricks(connectionId, databaseName, schemaName)
      case 'bigquery':
        // Comments only. BigQuery column POLICY TAGS are not exposed through a bulk
        // read-only INFORMATION_SCHEMA view (they live in the table schema / Data Catalog
        // and need extra APIs/grants), so they stay a TODO rather than a fragile harvest.
        return await harvestBigQuery(connectionId, databaseName, schemaName)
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
// knownKeys (optional): when given, catalog columns the AI pass missed are only ADDED if
// their key is in the introspected schema — so a harvest that reaches past
// introspectSchema's table cap can't inject fields the dictionary never saw. Enrichment of
// existing AI columns is unaffected.
export function mergeCatalogColumns(
  aiColumns: Array<Omit<DraftColumn, 'source' | 'tags'>>,
  catalog: CatalogField[],
  knownKeys?: Set<string>,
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
    if (knownKeys && !knownKeys.has(cat.object_key)) continue
    out.push({
      object_type: 'column', object_key: cat.object_key, description: cat.description || '',
      role: null, data_type: null, unit: null, default_aggregation: null, accumulation: null,
      confidence: 0, evidence: null, status: 'proposed', source: 'catalog', tags: cat.tags,
    })
  }
  return out
}
