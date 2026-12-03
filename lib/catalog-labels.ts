// lib/catalog-labels.ts
// Client-safe (no server imports): maps a connection dialect to the friendly name of the
// catalog/governance system a field's comments + tags were reused from, for the dictionary
// provenance chip. Falls back to the generic "catalog" for anything unmapped.
export function catalogSystemLabel(dialect: string | null | undefined): string {
  switch ((dialect || '').toLowerCase()) {
    case 'postgres': return 'PostgreSQL'
    case 'redshift': return 'Redshift'
    case 'mysql': return 'MySQL'
    case 'mssql': return 'SQL Server'
    case 'snowflake': return 'Snowflake'
    case 'databricks': return 'Unity Catalog'
    case 'bigquery': return 'BigQuery'
    default: return 'catalog'
  }
}
