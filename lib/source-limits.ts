// lib/source-limits.ts
// Every guardrail Mosaic applies to a data source, in one place and configurable.
//
// These are MOSAIC's limits (how hard Mosaic pushes a source, how much of it the model sees), not the
// source's. They used to be constants in code; now an admin sets them in Settings → Data sources →
// Limits, and a database connection can override the per-source ones.
//
// Resolution order, last wins:  built-in default  <  environment variable  <  global setting  <  connection override
// Every value is clamped to the definition's [min, max], so a typo can't turn a guardrail off or stall a
// source (e.g. 0 parallel queries).

import { getDb } from './db'

export type LimitKey =
  | 'queries_per_source' | 'query_timeout_s' | 'entra_connect_timeout_s'
  | 'chat_rows' | 'file_rows'
  | 'schema_max_tables' | 'schema_max_columns' | 'schema_refresh_hours'
  | 'describe_sample_tables' | 'describe_batch_columns' | 'describe_parallel'
  | 'graph_rows_per_table'

export interface LimitDef {
  key: LimitKey
  group: 'Load on the source' | 'What the AI sees' | 'Schema' | 'Describe' | 'Asset map'
  label: string
  help: string
  default: number
  min: number
  max: number
  unit: string
  /** Can a database connection override it? */
  perConnection: boolean
  /** Environment variable that overrides the default (kept for existing deployments). */
  env?: string
}

export const LIMIT_DEFS: LimitDef[] = [
  { key: 'queries_per_source', group: 'Load on the source', label: 'Queries at once per source', unit: 'queries',
    help: 'How many queries Mosaic runs on one source at the same time; the rest wait their turn. Shared by chat, agents, digests and dashboards. Raise it for a large warehouse or capacity; keep it low for a small capacity or a production OT database.',
    default: 3, min: 1, max: 32, perConnection: true, env: 'API_SOURCE_CONCURRENCY' },
  { key: 'query_timeout_s', group: 'Load on the source', label: 'Query timeout', unit: 's',
    help: 'How long one query may run before Mosaic stops it. A connection\'s own timeout, when set, wins.',
    default: 30, min: 5, max: 600, perConnection: true },
  { key: 'entra_connect_timeout_s', group: 'Load on the source', label: 'Connect timeout (Microsoft Entra sign-in)', unit: 's',
    help: 'Fabric, Synapse and Azure SQL: time to get a token and open the connection. A paused or cold capacity can take several seconds.',
    default: 15, min: 5, max: 120, perConnection: true },
  { key: 'chat_rows', group: 'What the AI sees', label: 'Rows returned to the AI per query', unit: 'rows',
    help: 'Rows the AI reads directly. Mosaic flags results that had more, so the AI aggregates in SQL or pulls a file instead. Higher values cost more tokens per answer.',
    default: 200, min: 10, max: 5000, perConnection: true },
  { key: 'file_rows', group: 'What the AI sees', label: 'Rows pulled into a data file', unit: 'rows',
    help: 'Rows the AI can pull into a file for analysis in code (to_file).',
    default: 100_000, min: 1000, max: 2_000_000, perConnection: true },
  { key: 'schema_max_tables', group: 'Schema', label: 'Tables read per source', unit: 'tables',
    help: 'Tables (and views) Mosaic reads from a source\'s schema for the AI and for Describe. A lakehouse or warehouse gold layer often has more than the default.',
    default: 40, min: 5, max: 2000, perConnection: true },
  { key: 'schema_max_columns', group: 'Schema', label: 'Columns read per table', unit: 'columns',
    help: 'Columns read per table; later columns are not seen by the AI.',
    default: 30, min: 5, max: 1000, perConnection: true },
  { key: 'schema_refresh_hours', group: 'Schema', label: 'Schema re-read interval', unit: 'h',
    help: 'How long a read schema is reused before Mosaic reads it again (and checks it for changes). "Refresh schema" always reads it now.',
    default: 24, min: 1, max: 720, perConnection: false },
  { key: 'describe_sample_tables', group: 'Describe', label: 'Tables sampled', unit: 'tables',
    help: 'Tables whose first rows are shown to the AI when drafting descriptions (dimension tables first).',
    default: 24, min: 1, max: 200, perConnection: false },
  { key: 'describe_batch_columns', group: 'Describe', label: 'Columns per AI call', unit: 'columns',
    help: 'A wide schema is drafted in batches of whole tables up to this many columns. Smaller batches are slower but less likely to be cut off.',
    default: 60, min: 10, max: 300, perConnection: false },
  { key: 'describe_parallel', group: 'Describe', label: 'AI calls at once', unit: 'calls',
    help: 'Batches drafted in parallel.',
    default: 3, min: 1, max: 10, perConnection: false },
  { key: 'graph_rows_per_table', group: 'Asset map', label: 'Assets read per table', unit: 'rows',
    help: 'Distinct rows read from each asset table when building the asset map.',
    default: 1000, min: 100, max: 100_000, perConnection: false },
]

export type Limits = Record<LimitKey, number>

const DEF_BY_KEY = new Map(LIMIT_DEFS.map(d => [d.key, d]))

export function clampLimit(key: LimitKey, v: unknown): number | null {
  const d = DEF_BY_KEY.get(key); if (!d) return null
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  if (!Number.isFinite(n)) return null
  return Math.min(d.max, Math.max(d.min, Math.round(n)))
}

/** Defaults with env overrides applied. Pure except for process.env. */
export function baseLimits(env: Record<string, string | undefined> = process.env): Limits {
  const out = {} as Limits
  for (const d of LIMIT_DEFS) {
    const e = d.env ? clampLimit(d.key, env[d.env]) : null
    out[d.key] = e ?? d.default
  }
  return out
}

/** Merge layers (pure, for tests): base < global < connection (connection only for perConnection keys). */
export function mergeLimits(base: Limits, global: Partial<Record<string, unknown>>, conn?: Partial<Record<string, unknown>> | null): Limits {
  const out = { ...base }
  for (const d of LIMIT_DEFS) {
    const g = clampLimit(d.key, global[d.key]); if (g != null) out[d.key] = g
    if (d.perConnection && conn) { const c = clampLimit(d.key, conn[d.key]); if (c != null) out[d.key] = c }
  }
  return out
}

export function parseLimitsJson(v: unknown): Record<string, unknown> {
  if (!v) return {}
  if (typeof v === 'object') return v as Record<string, unknown>
  try { const j = JSON.parse(String(v)); return j && typeof j === 'object' ? j : {} } catch { return {} }
}

// ---- storage (global settings table, 1-minute cache like guardrail settings) ----

let cache: { at: number; values: Record<string, string> } | null = null

export async function getGlobalLimitValues(): Promise<Record<string, string>> {
  if (cache && Date.now() - cache.at < 60_000) return cache.values
  try {
    const rows = await getDb()`SELECT key, value FROM source_limits` as Array<{ key: string; value: string }>
    cache = { at: Date.now(), values: Object.fromEntries(rows.map(r => [r.key, r.value])) }
  } catch { cache = { at: Date.now(), values: {} } }
  return cache.values
}

export function invalidateLimitsCache() { cache = null }

/** Effective limits for a source. Pass the connection row (or its limits_json) for per-connection overrides. */
export async function getLimits(conn?: { limits_json?: unknown } | null): Promise<Limits> {
  return mergeLimits(baseLimits(), await getGlobalLimitValues(), conn ? parseLimitsJson(conn.limits_json) : null)
}

/** Same, by database connection id (reads limits_json). */
export async function getLimitsForDb(connectionId: string): Promise<Limits> {
  let lj: unknown = null
  try { const r = await getDb()`SELECT limits_json FROM db_connections WHERE id = ${connectionId}` as Array<{ limits_json?: unknown }>; lj = r[0]?.limits_json ?? null } catch { /* column missing on an old DB */ }
  return getLimits({ limits_json: lj })
}

/** Validate and store global values (admin). Empty / null resets a key to its default. */
export async function saveGlobalLimits(values: Record<string, unknown>, by: string): Promise<{ saved: string[]; reset: string[]; rejected: string[] }> {
  const sql = getDb()
  const saved: string[] = [], reset: string[] = [], rejected: string[] = []
  for (const [k, v] of Object.entries(values || {})) {
    const d = DEF_BY_KEY.get(k as LimitKey)
    if (!d) { rejected.push(k); continue }
    if (v === null || v === '' || v === undefined) {
      await sql`DELETE FROM source_limits WHERE key = ${k}`; reset.push(k); continue
    }
    const n = clampLimit(d.key, v)
    if (n == null) { rejected.push(k); continue }
    await sql`DELETE FROM source_limits WHERE key = ${k}`
    await sql`INSERT INTO source_limits (key, value, updated_by) VALUES (${k}, ${String(n)}, ${by})`
    saved.push(k)
  }
  invalidateLimitsCache()
  return { saved, reset, rejected }
}

/** Clean a connection override object for storage: known per-connection keys only, clamped. */
export function cleanConnLimits(v: unknown): Record<string, number> | null {
  const src = parseLimitsJson(v)
  const out: Record<string, number> = {}
  for (const d of LIMIT_DEFS) {
    if (!d.perConnection) continue
    const n = clampLimit(d.key, src[d.key]); if (n != null) out[d.key] = n
  }
  return Object.keys(out).length ? out : null
}

/** Query timeout for a connection, in ms. Per-connection override (limits_json) first; then a
 *  query_timeout_ms column someone changed on purpose (30000 is the stored default every row gets);
 *  then the global setting. */
export function effectiveQueryTimeoutMs(conn: { query_timeout_ms?: unknown; limits_json?: unknown }, lim: Limits): number {
  const own = clampLimit('query_timeout_s', parseLimitsJson(conn.limits_json).query_timeout_s)
  if (own != null) return own * 1000
  const col = Number(conn.query_timeout_ms)
  if (Number.isFinite(col) && col > 0 && col !== 30000) return col
  return lim.query_timeout_s * 1000
}
