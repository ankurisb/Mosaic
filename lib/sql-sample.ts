// lib/sql-sample.ts
// "Give me a few rows of this table" in each engine's own dialect. Used by Describe
// (semantic model drafting), which samples rows so the model sees real values. A
// `LIMIT n` query fails on SQL Server / Fabric / Synapse (T-SQL has TOP), and a failed
// sample is skipped silently — so the draft was written blind for those engines.

const SQL_IDENT = /^[A-Za-z_][A-Za-z0-9_$#@]*$/

function quoteParts(name: string, open: string, close: string): string {
  return name.split('.').map(p => SQL_IDENT.test(p) ? p : `${open}${p.split(close).join(close + close)}${close}`).join('.')
}

/** SQL that returns up to n rows of `table` (optionally schema-qualified) for the dialect. */
export function sampleRowsSql(dialect: string | null | undefined, table: string, n = 3): string {
  const k = Math.max(1, Math.floor(n))
  switch (String(dialect || '').toLowerCase()) {
    case 'mssql': case 'sqlserver': case 'fabric': case 'synapse':
      return `SELECT TOP ${k} * FROM ${quoteParts(table, '[', ']')}`
    case 'mysql': case 'mariadb': case 'databricks': case 'bigquery':
      return `SELECT * FROM ${quoteParts(table, '`', '`')} LIMIT ${k}`
    case 'oracle':
      return `SELECT * FROM ${quoteParts(table, '"', '"')} FETCH FIRST ${k} ROWS ONLY`
    default:
      return `SELECT * FROM ${quoteParts(table, '"', '"')} LIMIT ${k}`
  }
}

/**
 * Which tables to sample when there are more than we can afford. Tables that describe
 * *things* (dimensions, masters: dim_asset, assets, equipment) tell the model most about
 * identifiers and hierarchy, so they go first; then facts; then the rest in schema order.
 * Obvious scratch/test tables go last.
 */
export function pickSampleTables<T extends { name: string }>(tables: T[], max: number): T[] {
  const score = (name: string): number => {
    const n = name.toLowerCase()
    if (/(^|_)(zz|tmp|temp|test|bak|backup|old)(_|$)|_v\d+_old$/.test(n)) return 9
    if (/^(dim|d)_|(^|_)(asset|assets|equipment|machine|machines|device|devices|site|sites|location|locations|line|lines|plant|plants)(_|$)/.test(n)) return 0
    if (/^(fact|f)_/.test(n)) return 1
    if (/^(meta|sys|audit|log)_/.test(n)) return 5
    return 2
  }
  return tables.map((t, i) => ({ t, i, s: score(t.name) })).sort((a, b) => a.s - b.s || a.i - b.i).slice(0, max).map(x => x.t)
}
