import type Anthropic from '@anthropic-ai/sdk'
import { jsonCol } from '@/lib/json-col'
import { annotateCompleteness, withIncomplete } from './completeness'
import { spillLargeResult, loadDataFileRows } from './data-spill'
import { log } from './logger'
import { getDb } from './db'
import { assertNoDangerousSql } from './sql-guard'
import { buildMssqlConfig, mssqlTop } from './mssql-config'
import { explainSqlError, fabricKind } from './fabric-check'
import { getKey } from './keys'
import { emitToolCall, type MeteringEventData } from './metering'
import { coerceArgs, usageHint } from './arg-coerce'
import { isUsageError } from './tool-breaker'
import {
  applyDataAccessRules,
  checkActionAllowed,
  isHITLRequired,
  wrapQueryResultsForSafety,
  stripBlockedColumnsFromResult,
  type GuardrailAuditCtx,
} from './guardrails'
import { decrypt } from './encrypt'
import { mcpConnect, type McpClient, type McpTransport } from './mcp-client'
export type { McpTransport } from './mcp-client'
import { annotateTableLine, columnGloss, type SchemaHints } from './semantic'
import { recordSchemaState, type SchemaField, type SchemaDiff } from './semantic-drift'
import { getPrismToken, invalidatePrismToken } from './api-auth'
import * as aws4 from 'aws4'

// Bug 4.13: S3 reader was sending unauthenticated requests against private
// buckets, and the legacy stub helper hard-coded "placeholder-sig". MinIO and
// real AWS S3 both reject this with 403. Use aws4 to compute proper SigV4
// auth headers. Works against AWS S3 (default region us-east-1) and any
// S3-compatible endpoint like MinIO when an explicit endpoint_url is set.
async function s3SignedFetch(
  method: string,
  url: string,
  accessKeyId: string,
  secretAccessKey: string,
  body?: Buffer,
): Promise<Response> {
  const u = new URL(url)
  // For S3-compatible servers (MinIO) the region defaults to 'us-east-1' and
  // the service is 's3'. Bucket lives in the path (path-style addressing),
  // matching the URLs we already construct.
  const opts: aws4.Request = {
    host:    u.host,
    method,
    path:    u.pathname + u.search,
    service: 's3',
    region:  'us-east-1',
    body,
  }
  aws4.sign(opts as any, { accessKeyId, secretAccessKey })
  return fetch(url, {
    method,
    headers: opts.headers as Record<string, string>,
    body: body as BodyInit,
    signal: AbortSignal.timeout(30000),
  })
}
import { Pool } from 'pg'
import type { Pool as MysqlPool } from 'mysql2/promise'
import { applyAuth, parseAuthConfig } from '@/lib/api-auth'
import { runCandidateProbe } from '@/lib/api-probe'
import { discoverEndpoints, filterCollectionsByBasePath, type DiscoverResult } from '@/lib/api-discover'
import { blockedGetReason, fieldGuide } from '@/lib/backend-profiles'
import { toPersistedOps, freshestPersisted, backendKey } from '@/lib/api-ops-cache'
import type { AuthConfig } from '@/lib/api-auth'
import { mapLimit, keyedLimiter, API_SOURCE_CONCURRENCY } from '@/lib/concurrency'
import { diagnoseApiConnection, mergeStoredSecrets, type AgentCandidate } from '@/lib/ai/api-agent'
import { getServiceConfigById, upsertApiSource, type ApiServiceConfig } from '@/lib/api-source-store'
import { generateApiCandidate } from '@/lib/ai/api-builder-prompt'
import { extractUrls, gatherMaterials } from '@/lib/doc-fetch'
import { condenseApiMaterials } from '@/lib/ai/api-materials'
import { callApiUrlVariants, looksLikeHtml } from '@/lib/api-path-variants'
import { mergeRecords, recordArray, totalPages, withPage } from '@/lib/api-paging'
import { expandDates, withQueryParam, filterByMatch, withoutPaging, type DateRange } from '@/lib/api-date-range'
import { putProposal, getProposal, dropProposal } from '@/lib/ai/fix-proposals'
import { audit, AUDIT } from '@/lib/audit'
import { saveGeneratedFile, getGeneratedFileForUser, readGeneratedFileBytes, type StoredFileMeta } from '@/lib/generated-files'
import { saveMemory, forgetMemory } from '@/lib/memory'
import { toolFetchTimeoutMs } from '@/lib/chat-resilience'

// list_operations cache. Discovering a service's real endpoints means fetching
// and parsing its OpenAPI spec (or scraping the server route map), which is
// slow — but the answer is stable. Three tiers (B-lazy write-through):
//   1. in-memory cache (per process, OPS_CACHE_TTL_MS) — repeated drill-ins in
//      one analysis never re-fetch;
//   2. the api_services.operations_json column — persisted from a prior
//      discovery, so a cold process / new session skips the spec fetch too;
//   3. live discoverEndpoints — only when neither cache has it; the result is
//      then written through to both (1) and (2).
// DB persistence is best-effort: a failed read or write never blocks discovery.
const OPS_CACHE_TTL_MS = 10 * 60_000
const OPS_DB_TTL_MS = 24 * 3600_000  // trust a persisted list for a day before re-discovering
const opsCache = new Map<string, { at: number; result: DiscoverResult }>()

async function discoverServiceOperations(serviceId: string, svc: ApiServiceConfig): Promise<DiscoverResult> {
  const hit = opsCache.get(serviceId)
  if (hit && Date.now() - hit.at < OPS_CACHE_TTL_MS) return hit.result

  // Tier 2: persisted column — this service's own, or a sibling tenant's on the
  // same backend (one catalogue per backend: tenants of one deployment expose the
  // same routes, so a tenant never needs its own discovery to get a catalogue).
  const bk = backendKey(String(svc.base_url || ''))
  try {
    const db = getDb()
    const rows = await db`SELECT id, base_url, operations_json FROM api_services WHERE operations_json IS NOT NULL` as Record<string, unknown>[]
    const same = rows.filter(r => String(r.id) === serviceId || (bk && backendKey(String(r.base_url || '')) === bk))
    const result = freshestPersisted(same.map(r => r.operations_json), Date.now(), OPS_DB_TTL_MS)
    if (result) {
      opsCache.set(serviceId, { at: Date.now(), result })
      return result
    }
  } catch { /* fall through to live discovery */ }

  // Tier 3: live discovery, then write through to both caches.
  const result = await discoverEndpoints({
    cacheKey: `ops:${serviceId}:${Date.now().toString(36)}`,
    baseUrl: String(svc.base_url || ''),
    authType: String(svc.auth_type || ''),
    authConfig: (svc.auth_config || {}) as unknown as AuthConfig,
    defaultHeaders: (svc.default_headers as Record<string, string>) || {},
    ssrf: 'lan',
  })
  opsCache.set(serviceId, { at: Date.now(), result })
  // Persist only a useful discovery — never cache an empty/failed probe, so a
  // transient outage doesn't poison the store for a day.
  if (result.source !== 'none' && result.collections.length > 0) {
    persistServiceOperations(serviceId, result).catch(() => {})
  }
  return result
}

/**
 * Write-through of a discovery to api_services.operations_json, for this service
 * and every other service on the same backend. Records what changed against the
 * previous catalogue. Best-effort.
 */
export async function persistServiceOperations(serviceId: string, result: DiscoverResult): Promise<void> {
  const db = getDb()
  const me = await db`SELECT base_url, operations_json FROM api_services WHERE id=${serviceId} LIMIT 1` as Record<string, unknown>[]
  const payload = JSON.stringify(toPersistedOps(result, Date.now(), me[0]?.operations_json))
  await db`UPDATE api_services SET operations_json=${payload} WHERE id=${serviceId}`
  const bk = backendKey(String(me[0]?.base_url || ''))
  if (!bk) return
  const rows = await db`SELECT id, base_url FROM api_services` as Record<string, unknown>[]
  for (const r of rows) {
    if (String(r.id) !== serviceId && backendKey(String(r.base_url || '')) === bk) {
      await db`UPDATE api_services SET operations_json=${payload} WHERE id=${String(r.id)}`
      opsCache.delete(String(r.id))
    }
  }
}

/** Forget the cached catalogue for a service (and its backend siblings) so the
 *  next list_operations re-discovers. Called when a call 404s: routes change. */
async function invalidateServiceOperations(serviceId: string): Promise<void> {
  opsCache.delete(serviceId)
  try {
    const db = getDb()
    const me = await db`SELECT base_url, operations_json FROM api_services WHERE id=${serviceId} LIMIT 1` as Record<string, unknown>[]
    const raw = me[0]?.operations_json
    if (!raw) return
    const p = { ...jsonCol<{ at?: number }>(raw, {}) }
    // Only once per hour: a burst of 404s from bad guesses must not trigger rediscovery storms.
    if (typeof p.at === 'number' && Date.now() - p.at < 3600_000) return
    p.at = 0
    await db`UPDATE api_services SET operations_json=${JSON.stringify(p)} WHERE id=${serviceId}`
  } catch { /* best-effort */ }
}

/** Compact, human-readable diff of a proposed connection fix vs the current config. */
function summariseApiFix(current: ApiServiceConfig, candidate: AgentCandidate): string {
  const cs = (candidate.service || {}) as Record<string, unknown>
  const lines: string[] = []
  const cur = (current || {}) as Record<string, unknown>
  for (const f of ['base_url', 'auth_type', 'api_version', 'version_header']) {
    const to = cs[f]
    if (to !== undefined && String(to ?? '') !== String((cur[f as keyof typeof cur] as unknown) ?? '')) {
      lines.push(`${f}: ${String((cur[f as keyof typeof cur] as unknown) ?? '(unset)')} → ${String(to ?? '(unset)')}`)
    }
  }
  const conns = candidate.connections || []
  if (conns.length) {
    const paths = conns.map(c => String((c as Record<string, unknown>).base_path ?? '')).filter(Boolean)
    lines.push(`connections: ${conns.length} (${paths.slice(0, 8).join(', ')}${paths.length > 8 ? ', …' : ''})`)
  }
  return lines.length ? lines.join('\n') : 'No structural changes (same base URL/auth); connections unchanged.'
}

// -- Tool definitions ------------------------------------------
export const TOOLS: Anthropic.Tool[] = [
  {
    name: 'web_search',
    description: 'Search the web for current information, news, or recent events.',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Search query' } },
      required: ['query']
    },
  },
  {
    name: 'check_data_sources',
    description: 'Health-check ALL configured data sources at once (databases, APIs, Prism, MCP servers, file servers) and report which are accessible. Use this for "list/check all my data sources", "are my connections working", "which sources are down/broken", or any request to verify connectivity across sources. Runs one bounded, de-duplicated probe per source (one login per service, not per connection) and returns each source\'s status (ok / auth_failed / degraded / down), latency and a short detail. Prefer this over firing a separate query per source — it is faster and will not overload the connections.',
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'list_endpoints',
    description: 'List all endpoint groups (connections) under ONE API service/catalog — their exact connection ids and base paths — so you can pass the right id to call_api. Use this when the catalog shows a service collapsed as "ServiceName — N endpoints (…)": call list_endpoints with that service to expand it and get the ids. Identify the service by service_id (preferred, shown in the collapsed catalog line) or by service_label.',
    input_schema: {
      type: 'object',
      properties: {
        service_id: { type: 'string', description: 'The API service id (shown in the collapsed catalog line, e.g. list_endpoints({service_id:"…"}))' },
        service_label: { type: 'string', description: 'The API service name, if the id is not known' },
      },
    },
  },
  {
    name: 'list_operations',
    description: 'Discover the REAL callable GET endpoints (resource paths) that ONE API service actually exposes, read live from its OpenAPI/Swagger spec or, when that is gated, the server\'s own route map. Use this BEFORE call_api whenever you are unsure of the exact sub-path under a connection\'s base_path — it stops you guessing paths that 404. list_endpoints gives you the connection GROUPS (base paths); list_operations gives you the concrete listable paths under them that you can pass straight to call_api. Identify the service by service_id (preferred) or service_label; optionally pass base_path to return only operations under one connection group (e.g. base_path:"/api/spc-analysis").',
    input_schema: {
      type: 'object',
      properties: {
        service_id: { type: 'string', description: 'The API service id (preferred; shown in the catalog line or from list_endpoints).' },
        service_label: { type: 'string', description: 'The API service name, if the id is not known.' },
        base_path: { type: 'string', description: 'Optional filter: only return operations whose path starts with this prefix (a connection base_path).' },
      },
    },
  },
  {
    name: 'query_database',
    description: 'Run a query against a configured database connection. For SQL databases use SELECT. For MongoDB use a JSON filter object.',
    input_schema: {
      type: 'object',
      properties: {
        connection_id: { type: 'string', description: 'The database connection ID from settings' },
        sql: { type: 'string', description: 'For SQL: a SELECT/WITH/EXPLAIN query. For MongoDB: JSON like {"collection":"users","filter":{"active":true},"limit":20}' },
        to_file: { type: 'boolean', description: 'Pull a large result (up to the source\'s file-row limit, 100,000 by default) and save it as a data file (you get a preview + data_file_id) for combine_sources / run_statistical_analysis / run_code. Use when the full detail is genuinely needed and can\'t be aggregated in SQL; otherwise GROUP BY in the query. Results are capped at 200 rows without it.' },
      },
      required: ['connection_id', 'sql']
    },
  },
  {
    name: 'call_api',
    description: 'Make an HTTP request to a configured API connection.',
    input_schema: {
      type: 'object',
      properties: {
        connection_id: { type: 'string', description: 'The API connection ID from settings' },
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], description: 'HTTP method' },
        path: { type: 'string', description: 'Path to append to the base path, e.g. /search or ?limit=10' },
        body: { type: 'object', description: 'Request body for POST/PUT/PATCH'},
        dates: { type: 'object', description: 'GET only. For endpoints that return ONE day per call (e.g. a daily summary taking ?date=YYYY-MM-DD): fetch every day in an inclusive range in this single call. { "param": "date", "from": "YYYY-MM-DD", "to": "YYYY-MM-DD" } (max 31 days). Returns { by_date: { "<date>": data } }. Use this for trends instead of calling day by day.', properties: { param: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } } },
        match: { type: 'string', description: 'Optional: keep only records that mention this text (e.g. one machine name such as "VMC-89") — cuts plant-wide responses down to the rows you need. Works with or without dates.' },
      },
      required: ['connection_id', 'method', 'path']
    },
  },
  {
    name: 'read_file_server',
    description: 'Read the content of ONE file from a configured file server / local folder (SMB/SFTP/local/S3). Picks the single best match for file_hint (scans subfolders too). Returns parsed rows for CSV/Excel, extracted text for PDF/Word/PowerPoint/XML/JSON. To read SEVERAL files (e.g. "summarise all my files"), first call list_files to see everything available, then call this once per file using each exact filename as the file_hint. The response also includes an available_files list so you know what else is there.',
    input_schema: {
      type: 'object',
      properties: {
        server_id:   { type: 'string', description: 'File server connection ID from settings' },
        file_hint:   { type: 'string', description: 'Natural language hint or exact filename, e.g. "latest OEE report for Line A" or "OEE_LineA_20260414.csv"' },
        file_type:   { type: 'string', description: 'Filter by extension: csv, xlsx, pdf, xml, json, jpeg, png. Leave blank to match any configured type.' },
        ts_strategy: { type: 'string', enum: ['auto', 'filename', 'modified', 'content'], description: 'Timestamp resolution strategy. auto tries all three in order.' },
        max_rows:    { type: 'number', description: 'Row limit for CSV/Excel/JSON (default: the whole file up to 100,000 rows; large files come back as a preview + a data file with every row).' },
        extract:     { type: 'string', description: 'For Excel: sheet name to read, e.g. "sheet=OEE". For JSON/XML: dot-path to array, e.g. "results.items"' },
      },
      required: ['server_id', 'file_hint']
    },
  },
  {
    name: 'list_files',
    description: 'List ALL files available on a file server / local folder connection (recursively, including subfolders), with their names, sizes and modified dates. Use this FIRST whenever the user asks about "all my files", "everything in the folder", "what files do I have", or wants a summary across multiple files — so you know the complete set before reading. Then call read_file_server once per file to read each one. Does NOT read file contents; it only lists them.',
    input_schema: {
      type: 'object',
      properties: {
        server_id: { type: 'string', description: 'File server connection ID from settings' },
        file_type: { type: 'string', description: 'Optional: filter to one extension, e.g. "pdf". Leave blank for all configured types.' },
      },
      required: ['server_id']
    },
  },
  {
    name: 'read_file_as_images',
    description: 'Read a PDF file as PAGE IMAGES so you can VISUALLY interpret charts, figures, diagrams and other graphics that text extraction (read_file_server) cannot parse. Use this ONLY after (a) read_file_server reported that content is embedded as images/charts, AND (b) the user has explicitly agreed to read the charts visually — always ask for that consent first, then call this. Give the same server_id + file_hint you used with read_file_server. Returns the pages as images for your vision analysis.',
    input_schema: {
      type: 'object',
      properties: {
        server_id: { type: 'string', description: 'File server / local folder connection ID (same as read_file_server)' },
        file_hint: { type: 'string', description: 'The file to read as images — same hint/filename you used with read_file_server' },
        max_pages: { type: 'number', description: 'Max pages to render (default 12)' },
      },
      required: ['server_id', 'file_hint']
    },
  },
  {
    name: 'read_attachment',
    description: 'Open a file the user attached in THIS conversation (in an earlier message or this one) again: its text, its pages as images (charts, figures, scans, screenshots), or both. Attached files are listed with their file_id in the user message. Use it for any follow-up about an attached file, e.g. to read a chart, a downtime breakdown or a scanned table from a report. as: "auto" (default: text plus images of the pages or pictures that hold charts/images), "text", or "images". pages: optional PDF page list such as "2" or "1-3,5".',
    input_schema: {
      type: 'object',
      properties: {
        file_id: { type: 'string', description: 'The file_id of the attached file' },
        as: { type: 'string', enum: ['auto', 'text', 'images'], description: 'What to return (default auto)' },
        pages: { type: 'string', description: 'PDF pages to render, e.g. "2" or "1-3,5" (default: the pages with charts or images, up to 10)' },
        whole_pages: { type: 'boolean', description: 'Render whole pages instead of the charts/pictures cropped from them (default false). Use when the page layout matters, e.g. a form or a table drawn as an image.' },
      },
      required: ['file_id']
    },
  },
  {
    name: 'query_airbyte',
    description: 'Query data from an Airbyte-synced source, check sync status, or trigger a sync job.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list_sources', 'list_connections', 'check_jobs', 'trigger_sync'] },
        instance_id: { type: 'string' },
        connection_id: { type: 'string' },
      },
      required: ['action']
    },
  },
  {
    name: 'run_statistical_analysis',
    description: `Run statistical analysis on data retrieved from a previous query_database call.
Use AFTER fetching data when the question requires mathematical computation beyond simple aggregation.
Available: control_chart, process_capability, trend, anomaly_detection, changepoint_detection, pareto, correlation, regression, weibull, mtbf, oee_decomposition, hypothesis_test.
Pass the rows array directly from the previous query result as the data parameter.
DATA SHAPE — most analyses take a flat array (numbers, or row objects). TWO EXCEPTIONS:
- hypothesis_test: data must be an ARRAY OF ARRAYS, one inner array of numbers per group, e.g. data=[[10,11,9],[14,15,13]] with params={group_labels:["Line A","Line B"]}. Do NOT pass a flat list of row objects — group the values yourself first.
- correlation/regression: pass row objects with the two fields, or params naming the x/y columns.
IMPORTANT: After running statistical analysis, present results as narrative or table — do NOT call render_chart unless the user explicitly asks for a chart. Exceptions: pareto benefits from a bar chart; control_chart benefits from a line chart showing UCL/LCL. All other types should be text/table only.`,
    input_schema: {
      type: 'object',
      properties: {
        analysis_type: {
          type: 'string',
          description: 'Type of analysis. One of: control_chart, process_capability, trend, anomaly_detection, changepoint_detection, pareto, correlation, regression, weibull, mtbf, oee_decomposition, hypothesis_test',
        },
        data: {
          type: 'array',
          description: 'Data from a previous query_database call. Flat array of numbers or row objects for most analyses. For hypothesis_test ONLY: an array of arrays (one number array per group).',
        },
        params: {
          type: 'object',
          description: 'Analysis-specific parameters e.g. {lsl:9.95, usl:10.05} for process_capability; {threshold:7.5} for trend; {group_labels:[...]} for hypothesis_test',
        },
        data_file_id: {
          type: 'string',
          description: 'Instead of data: the data_file_id / full_result_file_id of an earlier data tool result (query_mcp tag history, query_database, call_api, query_prism, read_file_server). Read in full — use this rather than copying values into data. For a table, name the column in params.column (and params.time_column to use from/to).',
        },
        from: { type: 'string', description: 'With data_file_id: only samples at or after this time (ISO).' },
        to: { type: 'string', description: 'With data_file_id: only samples before this time (ISO).' },
      },
      required: ['analysis_type'],
    },
  },
  {
    name: 'combine_sources',
    description: `Join / correlate data ACROSS different sources by running one SQL query over the results you already fetched. Use this when a question needs data from MORE THAN ONE source combined by a shared key — e.g. match SAP production orders (call_api) to plant-DB quality records (query_database) by order_id, or join a local CSV to a database table. Do NOT eyeball-match rows in your head — this does a real, correct SQL JOIN/GROUP BY in code.
Workflow: (1) fetch each source separately (query_database / call_api / read_file_server), (2) pass each result's rows as a named table here, (3) write standard SQL over those table names. Then run_statistical_analysis on the combined rows if needed.
Tables are the ROW ARRAYS from prior tool results. Column names in your SQL must match the fields in those rows. Full DuckDB SQL is supported (JOIN, LEFT JOIN, GROUP BY, HAVING, window functions, CASE, COALESCE).`,
    input_schema: {
      type: 'object',
      properties: {
        tables: {
          type: 'object',
          description: 'Map of table_name -> the rows array from a prior tool result, OR {"data_file_id": "<id>"} to load a saved result in full (any result marked incomplete_result with a data_file_id, or an MCP full_result_file_id). Prefer data_file_id whenever one exists — never retype rows. e.g. {"orders": {"data_file_id": "..."}, "quality": [...small inline rows...]}. Names must be valid SQL identifiers.',
          additionalProperties: true,
        },
        sql: { type: 'string', description: 'A single SQL SELECT over the named tables, e.g. "SELECT o.order_id, o.cycle_time_s, q.defect_count FROM orders o JOIN quality q ON o.order_id = q.order_id"' },
        max_rows: { type: 'number', description: 'Max rows to return (default 1000)' },
      },
      required: ['tables', 'sql']
    },
  },
  {
    name: 'render_chart',
    description: 'Render a chart inline in the chat to visualize data the user has asked about. Use this when the user asks for a chart, graph, visualization, breakdown, trend, or comparison; or when a visual summary would be more useful than a text response. Always fetch the underlying data first via call_api/query_database/etc., then summarise it into the right shape for the chart type below.',
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['bar', 'line', 'pie', 'kpi', 'table'], description: 'Chart type. bar = compare categories. line = trend over time. pie = parts of a whole. kpi = single headline number. table = formatted tabular data.' },
        title: { type: 'string', description: 'Short chart title, sentence case.' },
        subtitle: { type: 'string', description: 'Optional one-line context, e.g. units or total.' },
        data: { type: 'array', description: "For bar/pie: array of {label, value}. For line: array of {x, y}. Omit for kpi/table.", items: { type: 'object' } },
        value: { type: ['string', 'number'], description: 'For kpi only: the headline number or string.' },
        label: { type: 'string', description: 'For kpi only: short caption under the number.' },
        delta: { type: 'object', description: 'For kpi only: optional change indicator.', properties: { value: { type: 'number' }, direction: { type: 'string', enum: ['up', 'down'] }, label: { type: 'string' } } },
        columns: { type: 'array', description: 'For table only: column definitions.', items: { type: 'object', properties: { key: { type: 'string' }, label: { type: 'string' }, format: { type: 'string', enum: ['number', 'currency', 'percent', 'text'] } } } },
        rows: { type: 'array', description: 'For table only: array of row objects keyed by column key.', items: { type: 'object' } },
      },
      required: ['type', 'title']
    },
  },
  {
    name: 'query_prism',
    description: `Query a connected Prism IoT platform instance for device data, asset information, telemetry, alarms, or dashboards.
Use this tool when the user asks about IoT devices, sensors, real-time or historical telemetry, energy assets, alarms, or anything relating to a Prism instance.

Operations:
- telemetry_latest    — Latest values for one or more telemetry keys on a device. Use when user asks "what is the current X".
- telemetry_history   — Historical timeseries for keys over a time range. Use when user asks for trends, charts, or historical data.
- attributes          — Server-scope attributes for a device (configuration, rated capacity, tariffs, etc).
- devices             — List all devices, optionally filtered by customer or asset.
- assets              — List all assets in the platform.
- customers           — List all customers/tenants.
- alarms              — Active or recent alarms for a device or the whole instance.
- dashboards          — List available dashboards.

Always use telemetry_latest before telemetry_history when the user just wants the current value.
For time ranges use Unix ms timestamps (startTs/endTs). If not given, default to last 24 hours.`,
    input_schema: {
      type: 'object',
      properties: {
        instance_id: { type: 'string', description: 'Prism instance ID from settings. If only one is configured, omit this and the tool will use it automatically.' },
        operation: { type: 'string', enum: ['telemetry_latest', 'telemetry_history', 'keys', 'attributes', 'devices', 'assets', 'customers', 'alarms', 'dashboards'], description: 'What to fetch. "keys" lists the available telemetry key names for a device/asset.' },
        entity_id: { type: 'string', description: 'Device or asset UUID. Required for telemetry_latest, telemetry_history, attributes, alarms.' },
        entity_type: { type: 'string', enum: ['DEVICE', 'ASSET'], description: 'Entity type. Defaults to DEVICE for telemetry operations.' },
        keys: { type: 'array', items: { type: 'string' }, description: 'Telemetry keys to fetch, e.g. ["stack_soc", "stack_power"]. For telemetry_latest and telemetry_history.' },
        startTs: { type: 'number', description: 'Start timestamp in Unix ms. For telemetry_history.' },
        endTs: { type: 'number', description: 'End timestamp in Unix ms. For telemetry_history.' },
        limit: { type: 'number', description: 'Points per request page (1,000–10,000). telemetry_history pages through the WHOLE startTs–endTs window (up to 100,000 points per key); large series come back as a preview + series_stats + a data file with every point.' },
        agg: { type: 'string', enum: ['NONE', 'AVG', 'MIN', 'MAX', 'SUM', 'COUNT'], description: 'Aggregation for telemetry_history. Default NONE (raw points). For trends over days/weeks use AVG/SUM/MIN/MAX/COUNT with interval (3600000 hourly, 86400000 daily) — the server aggregates, so the full window fits.' },
        interval: { type: 'number', description: 'Aggregation interval in ms. Only used with agg != NONE.' },
        customer_id: { type: 'string', description: 'Filter devices/assets by customer ID.' },
        page_size: { type: 'number', description: 'Page size for list operations (devices, assets, customers). Default 100.' },
      },
      required: ['operation']
    },
  },
  {
    name: 'query_mcp',
    description: `Call a tool on a connected MCP (Model Context Protocol) server. Use this for bespoke/custom data sources registered under Settings → Data sources → MCP servers.

The system prompt lists each MCP server (by connection_id) and the tools it exposes. To use one:
1. Pick the connection_id of the server whose data you need.
2. Pick the tool_name from that server's listed tools.
3. Pass the tool's arguments as an object.

Only use tool names that are listed for that connection. If unsure what a server offers, the available tools are shown in the MCP servers section of the system prompt.`,
    input_schema: {
      type: 'object',
      properties: {
        connection_id: { type: 'string', description: 'The MCP connection id (from the MCP servers list in the system prompt).' },
        tool_name: { type: 'string', description: 'The name of the tool to call on that MCP server.' },
        arguments: { type: 'object', description: 'Arguments object for the tool, matching that tool\'s input schema. Use {} if the tool takes no arguments.' },
      },
      required: ['connection_id', 'tool_name']
    },
  },
  {
    name: 'create_alert',
    description: `Draft a monitoring alert from the user's natural-language request (e.g. "email me when scrap rate on line 3 goes above 5%"). This creates an Alert (the simple watch-and-notify tier): it checks one data source on a schedule and sends a message when a threshold condition is met.

IMPORTANT — this is a WRITE action, so it is a two-step, draft-then-confirm flow:
1. First call WITHOUT confirmed (or confirmed=false): the tool resolves the data source and notification channel, builds the alert definition, and returns it as a DRAFT for you to show the user. It does NOT create anything yet. Present the draft clearly (what it watches, the condition, the schedule, where it notifies) and ask the user to confirm.
2. Only after the user explicitly confirms, call again with the SAME fields plus confirmed=true to actually create the alert.

Never pass confirmed=true until the user has seen the draft and said yes. If the source or channel can't be resolved unambiguously, the tool returns the available options — relay them and ask the user to pick, rather than guessing.`,
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short human-readable name for the alert, e.g. "High scrap rate — Line 3".' },
        source_hint: { type: 'string', description: 'The data source to monitor, as the user referred to it (a connection label or name). The tool resolves it to a real connection.' },
        query: { type: 'string', description: 'A SQL query that returns the value to check (single value / first column of first row). E.g. "SELECT scrap_rate FROM line_metrics WHERE line=3 ORDER BY ts DESC LIMIT 1".' },
        column: { type: 'string', description: 'The column whose value is compared, if the query returns multiple columns. Optional if the query returns a single value.' },
        op: { type: 'string', enum: ['>', '>=', '<', '<=', '=', '!='], description: 'Comparison operator for the threshold.' },
        threshold: { type: 'number', description: 'The threshold value to compare against.' },
        interval_seconds: { type: 'number', description: 'How often to check, in seconds (e.g. 3600 = hourly). Default 3600 if unspecified.' },
        channel_hint: { type: 'string', description: 'Where to send the notification, as the user referred to it (a channel name, or a type like "email"/"slack"). The tool resolves it to a configured channel.' },
        message_template: { type: 'string', description: 'Optional message to send when the alert fires. A sensible default is generated if omitted.' },
        confirmed: { type: 'boolean', description: 'Leave false/omit on the first (draft) call. Set true ONLY after the user has seen the draft and explicitly confirmed, to actually create the alert.' },
      },
      required: ['name', 'source_hint', 'query', 'op', 'threshold', 'channel_hint']
    },
  },
  {
    name: 'build_digest',
    description: `Create a scheduled DIGEST — an AI-narrated report sent to a team on a schedule (the "Digests" section). Use it when the user asks for a recurring or scheduled summary, e.g. "send the plant team a daily OEE summary at 7am".

Two-step, like create_alert:
1. Call WITHOUT confirmed: the tool resolves any data source, drafts the digest (name, what it summarises, schedule, recipients) and returns it as a DRAFT — nothing is created yet. The panel shows a confirm card; present the draft briefly.
2. Do NOT pass confirmed=true yourself — the user confirms in the card.

For the schedule, produce a cron expression (e.g. "0 7 * * 1-5" = weekdays 07:00); omit it for a manual/on-demand digest. To give the digest content, pass source_hint + query (ONE read-only SQL SELECT) + summary_prompt and one AI-narrated section is added; otherwise it's created empty and sections can be added later. Admin only.`,
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Digest name.' },
        description: { type: 'string', description: 'Optional short description.' },
        schedule_cron: { type: 'string', description: 'Cron schedule, e.g. "0 7 * * 1-5" (weekdays 07:00). Omit for a manual digest.' },
        recipients: { type: 'array', items: { type: 'string' }, description: 'Recipient email addresses.' },
        source_hint: { type: 'string', description: 'Optional data source to summarise (resolved to a connection).' },
        query: { type: 'string', description: 'Optional read-only SQL SELECT whose results the digest narrates.' },
        summary_prompt: { type: 'string', description: 'Optional: what the AI should say about the results.' },
        type: { type: 'string', description: 'operational | maintenance | rca (default operational).' },
        confirmed: { type: 'boolean', description: 'Leave unset. The confirm card handles creation; do not pass true yourself.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'build_agent',
    description: `Draft a new Mosaic AGENT from the user's natural-language request (e.g. "an agent that watches OEE on the Ask Automotive line and summarises dips"). An agent is a goal-driven worker with a safe read-only default toolset; it can be run on demand or later put on a schedule from the Agents view.

SAFETY — a panel-created agent is ALWAYS drafted as INACTIVE with a MANUAL trigger. It will NOT run or be scheduled until a human opens it in the Agents view and activates it. Do not try to make it active or scheduled from here.

Two-step, like create_alert / build_digest:
1. Call WITHOUT confirmed: the tool (optionally) resolves a data source from source_hint, builds the agent definition, and returns it as a DRAFT — nothing is created yet. The panel shows a SENSITIVE confirm card; present the draft briefly (name, goal, which source, that it's created inactive/manual).
2. Do NOT pass confirmed=true yourself — the user confirms in the card.

Leave the toolset unset so the agent gets Mosaic's safe read-only default tools. Admin only.`,
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short human-readable agent name, e.g. "OEE watcher — Ask Automotive".' },
        goal: { type: 'string', description: 'What the agent should accomplish, in plain language. This drives the agent; be specific about what to look at and what to produce.' },
        source_hint: { type: 'string', description: 'Optional data source the agent should focus on, as the user referred to it (a connection label). Resolved to a real connection and scoped to the agent.' },
        confirmed: { type: 'boolean', description: 'Leave unset. The confirm card handles creation; do not pass true yourself.' },
      },
      required: ['name', 'goal'],
    },
  },
  {
    name: 'onboard_datasource',
    description: `Help the user ONBOARD (connect) a NEW data source to Mosaic — a database, a REST API, a file server, or a Prism instance. Use when the user asks to "connect / add a new data source / database / API / file server / Prism".

SECURITY — this NEVER collects or transmits credentials. It only drafts the NON-SECRET connection details (type, label, host, port, database, base URL, transport, etc.) from what the user tells you, and returns them as a DRAFT. The panel shows a confirm card; when the user clicks "Open form to finish", Mosaic opens the real, admin-gated Settings → Data sources add-form pre-filled with those non-secret fields, and the USER types the password / API key / token there and clicks Test then Save. Do NOT ask the user for a password or key, and never place one in any field here.

One step: call it with source_type + label + whatever non-secret details the user gave. There is no confirm step here — the user finishes in the form. Admin only.`,
    input_schema: {
      type: 'object',
      properties: {
        source_type: { type: 'string', enum: ['database', 'api', 'file', 'prism'], description: 'Which kind of data source to onboard.' },
        label: { type: 'string', description: 'A short human-readable name for the new data source.' },
        dialect: { type: 'string', description: 'database only: engine, e.g. postgres, mysql, sqlite, mssql, snowflake, bigquery, databricks, redshift, elasticsearch.' },
        environment: { type: 'string', description: 'database only: development | staging | production.' },
        host: { type: 'string', description: 'database/file only: server hostname or IP (NON-secret).' },
        port: { type: 'number', description: 'database/file only: port number.' },
        database_name: { type: 'string', description: 'database only: the database/catalog name.' },
        username: { type: 'string', description: 'database/file only: the login username (NON-secret; the password is entered by the user in the form).' },
        schema_name: { type: 'string', description: 'database only: default schema.' },
        ssl_mode: { type: 'string', description: 'database only: e.g. prefer, require, disable.' },
        read_only: { type: 'boolean', description: 'database only: whether the connection should be read-only.' },
        base_url: { type: 'string', description: 'api/prism only: the base URL of the API / Prism instance.' },
        auth_mode: { type: 'string', description: 'api only: the auth TYPE (e.g. none, api_key, bearer, basic) — never the key itself.' },
        transport: { type: 'string', description: 'file only: sftp, smb, s3, etc.' },
        share_path: { type: 'string', description: 'file only: the share or bucket path.' },
        sub_path: { type: 'string', description: 'file only: an optional sub-path within the share.' },
        file_types: { type: 'string', description: 'file only: comma-separated file types to ingest, e.g. "csv,xlsx,pdf".' },
      },
      required: ['source_type', 'label'],
    },
  },
  {
    name: 'build_connector',
    description: `Draft a NEW live REST API source for Mosaic with AI help, from the user's description. Use when the user wants to "connect / build / add an API", "write a connector for <API>", or describes a REST API they want Mosaic to query — the richer, AI-assisted alternative to onboard_datasource's plain API form.

SECURITY — this NEVER collects or transmits credentials. It only drafts the NON-SECRET candidate (base URL, auth TYPE, endpoints, pagination, record paths) from the description plus any docs URL. The panel shows a confirm card; when the user clicks "Save draft & open builder", Mosaic saves the non-secret draft and opens the API builder resumed on it, where the USER enters the key/token, tests it against the live API, refines, and publishes. Do NOT ask the user for a key or token, and never place one in any field.

Pass the user's description (include the base URL and endpoints if they gave them) and, if they pasted a docs link, docs_url. Admin only.`,
    input_schema: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'What the API is: base URL, the endpoint(s), what they return, the auth TYPE (never the key). Free text, as the user described it.' },
        docs_url: { type: 'string', description: 'Optional: a public API-docs URL the user gave (e.g. an OpenAPI/llms.txt link) — Mosaic fetches it as material to draft more accurately.' },
        materials: { type: 'string', description: 'Optional: a pasted sample response or API-docs excerpt to improve accuracy.' },
      },
      required: ['description'],
    },
  },
  {
    name: 'resolve_entity',
    description: `Look up a NAMED thing (a tenant, plant, line, machine/asset or sensor — e.g. "LMAT", "VMC-101", "Line 1") in Mosaic's catalog to find WHICH connected system holds it. Call this BEFORE querying any system about a named entity that the "Catalog routing" note doesn't already resolve. Returns the entity's home source(s) and, when nothing matches, the closest names Mosaic knows. If there is no match, tell the user plainly you don't know that name and offer the closest matches — never guess a system.`,
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The entity name exactly as the user wrote it.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'ask_user',
    description: `Ask the user ONE short clarifying question with up to 4 tappable answer chips, then stop and wait for their reply. Use ONLY when the request is genuinely ambiguous on what metric, which machine/line/tenant, what time window, or what form of answer — AND guessing would waste many tool calls or likely give the wrong answer. Never ask when the question is already specific. Phrase the question and every option in plant terms (machines, lines, tenants, metrics, time windows, a number vs a table vs a trend) — NEVER list data-source names, connection ids or endpoints as options. The user always also gets a "Use your best guess" chip.`,
    input_schema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'One short question in plain language.' },
        options: { type: 'array', items: { type: 'string' }, description: 'Up to 4 short answer chips (≤ 6 words each), in plant vocabulary.' },
        allow_best_guess: { type: 'boolean', description: 'Offer a "Use your best guess" chip (default true).' },
      },
      required: ['question', 'options'],
    },
  },
  {
    name: 'diagnose_api_connection',
    description: `Troubleshoot a configured API connection that is failing or behaving wrong (e.g. calls returning 404/401, wrong or empty data, auth errors). Give the connection_id and a clear symptom. An investigation agent reproduces the failure against the live API with the stored credentials, re-reads the API's spec, root-causes it, and returns a plain-language explanation plus — when it's a fixable configuration problem — a proposed fix with a fix_id.

Read-only: this NEVER changes the connection. To APPLY a proposed fix, show the user the diagnosis and the proposed change, and only if they explicitly confirm, call apply_api_fix with the fix_id. Use this when the user asks why a source isn't working, or when your own call_api to a connection fails and the cause isn't obvious.`,
    input_schema: {
      type: 'object',
      properties: {
        connection_id: { type: 'string', description: 'The API connection ID that is misbehaving (same id you would pass to call_api).' },
        symptom: { type: 'string', description: 'What is going wrong, as specifically as possible — e.g. "every endpoint returns 404", "login works but data calls are 401", "returns an empty list". Include the failing method/path and status if you have them.' },
      },
      required: ['connection_id', 'symptom']
    },
  },
  {
    name: 'apply_api_fix',
    description: `Apply a configuration fix that diagnose_api_connection proposed, identified by its fix_id. ADMIN ONLY and CONFIRM-GATED: only call this after (a) you showed the user the diagnosis and the specific proposed change, and (b) the user explicitly said to apply it. Pass confirm:true to actually apply; without it the tool only previews what would change. Applying re-publishes the connection and is audit-logged. Stored credentials are preserved automatically.`,
    input_schema: {
      type: 'object',
      properties: {
        fix_id: { type: 'string', description: 'The fix_id returned by diagnose_api_connection for the proposed fix.' },
        confirm: { type: 'boolean', description: 'Set true ONLY after the user explicitly confirms the specific change. Omit/false to preview the change without applying.' },
      },
      required: ['fix_id']
    },
  },
  {
    name: 'run_code',
    description: `Run Python (or Node.js) in a secure, network-isolated sandbox to PRODUCE FILES and do real computation the other tools can't: build a spreadsheet (xlsx/csv), a Word or PDF report, a chart/plot image, convert between formats, or run genuine data analysis on data you already fetched. Available Python libs: pandas, numpy, scipy, matplotlib, openpyxl, XlsxWriter, python-docx, python-pptx, reportlab, fpdf2, Pillow, tabulate, markdown.

How to use it well:
- Write SELF-CONTAINED code. The sandbox has NO internet and cannot reach any data source, so embed the data you already obtained from query_database / call_api / query_prism directly in the code (as a literal, list of dicts, or CSV string). Do NOT try to fetch inside the code.
- To hand the user a file, WRITE IT to the current working directory, e.g. df.to_excel("OEE_report.xlsx", index=False) or plt.savefig("trend.png"). EVERY new file you write to the working dir is captured and shown to the user as a download (images render inline). Save plots as .png.
- Use print() for values you want to inspect in your own reasoning — stdout is returned to you, not to the user.
Limits: ~30s wall clock, 1 GB memory, no network. For large datasets, aggregate in SQL first and pass the summarized rows.`,
    input_schema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'The complete program source to run.' },
        language: { type: 'string', enum: ['python', 'node'], description: 'Language to run. Defaults to python.' },
        input_file_ids: { type: 'array', items: { type: 'string' }, description: 'Optional ids of files produced earlier in this conversation to place in the working directory before running (e.g. to post-process a file you already generated).' },
      },
      required: ['code']
    },
  },
  {
    name: 'render_map',
    description: `Show locations on an interactive map in the right-side panel. Use when the answer is geographic — plant/site/device locations, where assets are, anything the user would want to SEE on a map. First get the coordinates from your data (e.g. a Prism/database query that returns lat/lng for devices or sites), then pass them here. Each point can carry a label and a short detail shown when clicked. Do NOT invent coordinates — only plot points you actually retrieved.`,
    input_schema: {
      type: 'object',
      properties: {
        points: {
          type: 'array',
          description: 'The locations to plot. At least one, each with numeric lat and lng.',
          items: {
            type: 'object',
            properties: {
              lat: { type: 'number', description: 'Latitude (-90..90).' },
              lng: { type: 'number', description: 'Longitude (-180..180).' },
              label: { type: 'string', description: 'Short name shown on the marker (e.g. device or site name).' },
              detail: { type: 'string', description: 'Optional one-line detail shown when the marker is clicked.' },
              value: { description: 'Optional metric associated with the point (number or short string).' },
            },
            required: ['lat', 'lng']
          }
        },
        title: { type: 'string', description: 'Short title for the map.' },
        center: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } }, description: 'Optional initial center; defaults to fitting all points.' },
        zoom: { type: 'number', description: 'Optional initial zoom (1–18); defaults to fitting all points.' },
      },
      required: ['points']
    },
  },
  {
    name: 'deep_research',
    description: `Run a multi-step research investigation with parallel sub-agents, then synthesise a cited briefing. Use for broad, comparative, or multi-part questions that need several angles and sources — e.g. "research the competitive landscape for X", "compare A vs B across price/features/support", "what's the state of Y and what should we do". The lead decomposes the question, each sub-agent researches one angle (web + your data), and you get back a synthesised report plus a numbered source list. Do NOT use it for a single fact or one lookup (use web_search or a data tool). When it returns, present the report to the user as your answer (you may add a one-line lead-in) followed by the Sources list, and you may offer to turn it into a PDF with run_code.`,
    input_schema: {
      type: 'object',
      properties: { question: { type: 'string', description: 'The full, self-contained research question to investigate.' } },
      required: ['question']
    },
  },
  {
    name: 'compute_oee',
    description: `Compute OEE (availability × performance × quality), run/down/idle minutes and the downtime Pareto for one machine — or a whole fleet in ONE call — over a time window, from raw machine tags on an MCP connection (OPC UA, Ignition, Litmus, historians). The arithmetic is done in code from the full tag history — use this instead of reading history and calculating yourself whenever the user asks for OEE, availability, downtime by reason or parts produced from MCP tag data.
The connection must have an asset map for the machine (saved by an administrator: part counter tag, state tag, reason tag, which state values mean running/down/idle, ideal cycle time). If none is saved you may pass "mapping" inline after confirming the tags with the user (browse the server first) — the result will say the mapping was not saved. Present the figures with the window, the data-quality notes and the provenance; never adjust the numbers.
TRENDS AND COMPARISONS: for "daily/weekly OEE over the month", "OEE by shift", "which shift/day is worst", MTBF/MTTR or energy per part over a period, make ONE call with group_by ("day" | "week" | "shift"; shifts in plant local time plus utc_offset_min) — the tool reads the history once and returns every group, the shift totals and the overall total. Do not loop over days or shifts and do not recompute OEE from raw history with run_code.
FLEETS (worst/best N machines, compare plants or lines, which machines are offline): make ONE call with "assets" — ["*"] for every mapped machine, or names / patterns like "CHE-*" or "*/Chennai/*" (patterns also match the tag path). Add rollup_by ("path:N" for the Nth folder of the tag path, e.g. the plant; or "name_prefix") for per-group totals. Never loop compute_oee over machines one by one. The result ranks the machines (sort_by, order, top), gives weighted totals per group, lists machines whose data stopped, and saves every row as a data file. If fleet.complete is false, call again with the SAME arguments (computed machines are cached) until it is true; only then present the ranking as final.
The result also carries downtime events per reason, MTBF/MTTR (pass failure_reasons — e.g. ["Hydraulic fault"] — to count only breakdowns; otherwise every stop counts and MTBF is understated, say so) and kWh per good part when an energy meter tag is mapped.`,
    input_schema: {
      type: 'object',
      properties: {
        connection_id: { type: 'string', description: 'MCP connection id' },
        asset: { type: 'string', description: 'Machine name as in the saved asset map, e.g. "PRESS-77"' },
        assets: { type: 'array', items: { type: 'string' }, description: 'Fleet mode: machine names or patterns ("*" = all mapped machines, "CHE-*", "*/Chennai/*"). One call ranks them all.' },
        sort_by: { type: 'string', enum: ['oee', 'availability', 'performance', 'quality'], description: 'Fleet mode: ranking metric (default oee).' },
        order: { type: 'string', enum: ['asc', 'desc'], description: 'Fleet mode: asc = worst first (default), desc = best first.' },
        top: { type: 'number', description: 'Fleet mode: rows in the ranking (default 10, max 100). All rows go to the data file.' },
        rollup_by: { type: 'string', description: 'Fleet mode: per-group totals — "path:N" (Nth segment of the tag path, e.g. "path:2" for Fleet/<plant>/…) or "name_prefix".' },
        budget_s: { type: 'number', description: 'Fleet mode: time budget in seconds before returning a partial result to continue (default 240, max 900).' },
        list_only: { type: 'boolean', description: 'Fleet mode: only count/list the mapped machines (with rollup_by: per group) — no history is read, from/to not needed. Use this for "how many machines / which machines are there" questions.' },
        from: { type: 'string', description: 'Window start, ISO-8601 with timezone' },
        to: { type: 'string', description: 'Window end, ISO-8601 with timezone' },
        mapping: { type: 'object', description: 'Optional inline asset map: { name, tags: { count, scrap?, good?, state, reason?, energy? }, states: { running: [...], down: [...], idle?: [...], planned_stop?: [...] }, ideal_cycle_s, failure_reasons? }' },
        group_by: { type: 'string', enum: ['day', 'week', 'shift'], description: 'Split the window into calendar days, ISO weeks or shifts (plant local time) and compute every group in one call.' },
        shifts: { type: 'array', description: 'For group_by "shift": [{ name: "A", start: "06:00", end: "14:00" }, …] in plant local time; a shift may cross midnight (22:00-06:00).', items: { type: 'object', properties: { name: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' } }, required: ['name', 'start', 'end'] } },
        utc_offset_min: { type: 'number', description: 'Plant local time offset east of UTC in minutes (IST = 330). Default 0 (UTC).' },
        failure_reasons: { type: 'array', items: { type: 'string' }, description: 'Downtime reasons that are breakdowns, for MTBF/MTTR. Omit to count every stop.' },
      },
      required: ['connection_id', 'from', 'to'],
    },
  },
  {
    name: 'screen_fleet_tags',
    description: `Screen ONE tag across every machine of a fleet on an MCP historian in one call — "which machines show rising vibration / spindle temperature / motor current over the last two weeks?", "which machines run hottest?", and with measure:"quality" "which machines lost communication / stopped reporting, when and for how long?". Mosaic reads the historian's bucketed averages for that tag on every mapped machine (the tag next to each machine's state tag, e.g. "Vibration"), fits a least-squares trend per machine and ranks them against the fleet (robust z-score of the slope), all in code.
CUMULATIVE COUNTERS (energy meter kWh, part / good-part counts): screen with aggregation "Maximum", start the window one bucket before the period, and use each row's change (raw last bucket − raw first bucket) as the amount used or produced — first/last are smoothed levels for trends and under-count a counter. Two-tag ratios (e.g. kWh per good part) = screen each tag, then join the two data files with run_code.
Use this instead of looping query_mcp over machines 20 tags at a time — that runs out of turn budget on large fleets and leaves machines unchecked. If screen.complete is false, call again with the SAME arguments (screened machines are cached) until it is true. Report the rising list with each machine's first→last level, slope per day and r²; say how many machines were screened and which had no data.`,
    input_schema: {
      type: 'object',
      properties: {
        connection_id: { type: 'string', description: 'MCP connection id' },
        tag: { type: 'string', description: 'Tag name next to each machine\'s state tag, e.g. "Vibration", "SpindleTemp". Templates: "{folder}/Vibration", "{folder}.Vibration".' },
        measure: { type: 'string', enum: ['trend', 'quality'], description: 'trend (default): bucketed averages + least-squares trend. quality: periods of Bad/Uncertain quality in each machine\'s raw history = lost communication / failed signal, with from-to, minutes and whether still bad now. Use quality for "which machines lost communication / stopped reporting / had bad sensors".' },
        when: { type: 'object', description: 'Condition: use only buckets in which a sibling tag stayed within [min, max] for the whole bucket — e.g. {"tag":"State","min":1,"max":1} = running only. Use it for wear/drift trends on machines that start and stop (otherwise idle readings and restart steps hide or fake a trend). Find the running value from the state tag first.', properties: { tag: { type: 'string' }, min: { type: 'number' }, max: { type: 'number' } }, required: ['tag'] },
        tag_pattern: { type: 'string', description: 'Use when the connection has no asset maps (a plain SCADA/historian server): the tag paths to screen, e.g. "[default]Plant/**/Vibration" (** = any folders, * = one folder). Mosaic browses the server for matching tags; each tag\'s parent folder is the machine.' },
        assets: { type: 'array', items: { type: 'string' }, description: 'Machines: ["*"] (default) for all mapped machines, names, or patterns like "CHE-*" or "*/Chennai/*".' },
        from: { type: 'string', description: 'Window start, ISO-8601' },
        to: { type: 'string', description: 'Window end, ISO-8601' },
        interval: { type: 'string', description: 'Bucket size: "day" (default), "week", "hour", or minutes like "15m" / "5m" / "minute". Use day for months up to a year in ONE call, hour for a few days, 5m–15m for the last hour or two. Window: up to 400 days and 3000 buckets.' },
        sort_by: { type: 'string', enum: ['z', 'slope', 'rise_pct', 'last', 'mean'], description: 'Ranking (default z: slope against the fleet). Use last or mean for "which run hottest".' },
        top: { type: 'number', description: 'Rows in the ranking (default 15, max 100). All rows go to the data file.' },
        rollup_by: { type: 'string', description: 'Label each machine with a group: "path:N" (Nth tag-path segment, e.g. the plant) or "name_prefix".' },
        aggregation: { type: 'string', description: 'Override the bucket aggregation (default: the server\'s simple average).' },
        budget_s: { type: 'number', description: 'Time budget before returning a partial result to continue (default 240, max 900).' },
      },
      required: ['connection_id', 'from', 'to'],
    },
  },
  {
    name: 'query_kepware',
    description: 'Read a PTC Kepware server\'s project through its Configuration API (read-only), for a connection added as PTC Kepware. Kepware covers every machine onboarded in it whatever the protocol (Modbus, Siemens S7, Rockwell, Mitsubishi, BACnet ...). action "inventory": channels, devices and tags with driver, address, data type, scan rate and the OPC UA node_id to read (filter with channel, device, match e.g. "*Temperature"; paged with limit/offset). action "read": the CURRENT VALUES of every tag matching channel/device/match (up to 5,000 tags, read by Mosaic in batches) with counts by quality and min/max/mean computed in code, all rows saved to a data file; use it for more than about 20 tags instead of paging inventory and calling ReadValues yourself. action "health": each device\'s communication error flag plus set-ups that give WRONG values with GOOD quality (Modbus device in server mode, simulated device, 32-bit word order), demo licences and recent communication errors; call it before trusting values and whenever values look zero, stale or odd. action "events": the Kepware event log, repeated messages folded with counts. Read values themselves with query_mcp ReadValues on the same connection.',
    input_schema: {
      type: 'object',
      properties: {
        connection_id: { type: 'string', description: 'The Kepware MCP connection id' },
        action: { type: 'string', enum: ['inventory', 'read', 'health', 'events'] },
        channel: { type: 'string', description: 'inventory/read: only this channel' },
        device: { type: 'string', description: 'inventory/read: only this device' },
        match: { type: 'string', description: 'inventory/read: text in Channel.Device.Group.Tag or the address, or a * pattern such as "*.Temperature"' },
        limit: { type: 'number', description: 'inventory: tags per page (default 200, max 1000); events: log entries to scan (default 200, max 1000)' },
        offset: { type: 'number', description: 'inventory: paging offset' },
        refresh: { type: 'boolean', description: 'inventory: re-read the project now instead of the 5-minute cache' },
        level: { type: 'string', enum: ['all', 'error', 'warning', 'information', 'security'], description: 'events: warning = warnings and errors' },
        source: { type: 'string', description: 'events: only entries whose source contains this (e.g. "Modbus")' },
        since: { type: 'string', description: 'events: ISO-8601 start' },
      },
      required: ['connection_id', 'action'],
    },
  },
  {
    name: 'run_digest',
    description: `Run a Digest template (for example the Daily Performance Summary of a FactoryOS plant) for a date, through the same engine and data mapping the scheduled Digest uses, and get its exact figures: line output against the previous day, production by machine and shift period, downtime by reason, the 24-hour split (cycle, downtime, setup hours) and per-machine availability and OEE.
Use it whenever the user asks for a Digest, a daily summary or performance summary, or the figures such a Digest shows (production by shift, downtime split, line output) for a plant that has one. It is faster, complete and identical to the Digest, unlike assembling the same numbers with many call_api calls. Call it with no arguments to list the Digests that can be run. Quote its figures as they are; use call_api only for follow-up questions the Digest does not cover (one stop, one hour, another endpoint).`,
    input_schema: {
      type: 'object',
      properties: {
        digest: { type: 'string', description: 'Name or id of a Digest that has a template section (e.g. "Plant A Daily Performance Summary"). Part of the name is enough when it is unique.' },
        service_id: { type: 'string', description: 'Instead of digest: the API service to run a template on (uses its recognised backend).' },
        template: { type: 'string', description: 'With service_id: template id (default "daily-performance-summary").' },
        date: { type: 'string', description: 'Report date YYYY-MM-DD (the plant day). Omitted: the Digest default (yesterday in the plant time zone).' },
        options: { type: 'object', description: 'Override Digest options, e.g. { "downtime_rule": "all" } to count every stop reason instead of the legacy last-reason-per-shift rule.' },
      },
    },
  },
  {
    name: 'draft_quality_report',
    description: `Draft a Nonconformance Report (NCR) or an 8D report as a Word document for the quality engineer to review and approve in Mosaic. Use when the user reports bad parts / a failed inspection ("we found bad parts", "raise an NCR", "write the 8D", "customer complaint on part X").

How to use it well (Inspection → NCR → 8D):
1. NCR: FIRST pull the facts from the data sources — inspection/measurement records for the part and lot, the specification limits, lot/work order, where the suspect parts are. Pass the RAW measurements and the spec limits; the tool counts out-of-spec parts, the nonconforming rate and checks earlier NCRs for recurrence in code. Do not compute these yourself. List every source in evidence_sources.
2. 8D: investigate first (deep_diagnose and/or the data tools) so each D4 cause carries real evidence for AND against, a confidence (0–1), its type (occurrence = why it happened, escape = why it wasn't caught) and the cheapest test that would confirm it. Each D5 action must name the cause it addresses. Pass ncr_id to carry the problem and containment over from the NCR. D6 (verification) and D8 (closure) are left for the engineer — never fill them.
3. Never invent measurements, causes or evidence. If data is missing, say what is missing instead of drafting.
The tool returns computed facts and review notes. Present the facts, the ranked causes and any "Must fix" notes. Always say it is a DRAFT that a person must approve in Mosaic — nothing is sent to any customer or supplier.`,
    input_schema: {
      type: 'object',
      properties: {
        report_type: { type: 'string', enum: ['ncr', '8d'] },
        ncr: {
          type: 'object', description: 'For report_type "ncr".',
          properties: {
            title: { type: 'string' }, part_number: { type: 'string' }, part_name: { type: 'string' }, lot: { type: 'string' }, work_order: { type: 'string' },
            customer: { type: 'string' }, supplier: { type: 'string' }, detected_at: { type: 'string', description: 'ISO date' },
            detected_where: { type: 'string', enum: ['incoming', 'in_process', 'final', 'customer', 'audit'] },
            requirement: { type: 'object', description: 'The requirement that was violated.', properties: { document: { type: 'string', description: 'Drawing / spec / standard number' }, revision: { type: 'string' }, clause: { type: 'string' }, characteristic: { type: 'string' }, nominal: { type: 'number' }, lower: { type: 'number' }, upper: { type: 'number' }, unit: { type: 'string' }, text: { type: 'string', description: 'For attribute requirements (e.g. "no burrs")' } }, required: ['document', 'characteristic'] },
            measurements: { type: 'array', items: { type: 'object', properties: { sample_id: { type: 'string' }, value: {}, pass: { type: 'boolean' }, note: { type: 'string' } } } },
            quantity_inspected: { type: 'number' }, quantity_nonconforming: { type: 'number', description: 'Only if stated by the source; it is checked against the measurements.' },
            suspect_scope: { type: 'object', properties: { lots: { type: 'array', items: { type: 'string' } }, quantity_at_risk: { type: 'number' }, locations: { type: 'array', items: { type: 'string' } }, shipped: { type: 'boolean' } } },
            description: { type: 'string' }, containment: { type: 'array', items: { type: 'string' } },
            disposition_proposed: { type: 'string', enum: ['use_as_is', 'rework', 'repair', 'scrap', 'return_to_supplier', 'pending'] },
            evidence_sources: { type: 'array', items: { type: 'string' } },
          },
          required: ['title', 'part_number', 'requirement', 'description'],
        },
        eight_d: {
          type: 'object', description: 'For report_type "8d".',
          properties: {
            title: { type: 'string' }, ncr_id: { type: 'string', description: 'id or ref (e.g. NCR-2026-0004) of the NCR this 8D addresses' },
            part_number: { type: 'string' }, characteristic: { type: 'string' },
            d1_team: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, role: { type: 'string' } } } },
            d2_problem: { type: 'object', properties: { what: { type: 'string' }, where: { type: 'string' }, when: { type: 'string' }, who_found: { type: 'string' }, how_many: { type: 'string' }, how_detected: { type: 'string' }, why_problem: { type: 'string' } } },
            d3_containment: { type: 'array', items: { type: 'string' } },
            d4_causes: { type: 'array', items: { type: 'object', properties: { cause: { type: 'string' }, category: { type: 'string', enum: ['man', 'machine', 'method', 'material', 'measurement', 'environment'] }, kind: { type: 'string', enum: ['occurrence', 'escape'] }, evidence_for: { type: 'array', items: { type: 'string' } }, evidence_against: { type: 'array', items: { type: 'string' } }, confidence: { type: 'number' }, cheapest_test: { type: 'string' } }, required: ['cause', 'evidence_for', 'confidence'] } },
            d5_actions: { type: 'array', items: { type: 'object', properties: { action: { type: 'string' }, addresses: { type: 'string', description: 'The D4 cause this action removes' }, owner: { type: 'string' }, due: { type: 'string' }, verification: { type: 'string' } }, required: ['action', 'addresses'] } },
            d7_prevention: { type: 'array', items: { type: 'object', properties: { action: { type: 'string' }, scope: { type: 'string', description: 'e.g. PFMEA, control plan, work instruction, similar parts' } } } },
            evidence_sources: { type: 'array', items: { type: 'string' } },
          },
          required: ['title', 'd4_causes', 'd5_actions'],
        },
      },
      required: ['report_type'],
    },
  },
  {
    name: 'deep_diagnose',
    description: `Run a multi-agent root-cause analysis (RCA) for an equipment fault or breakdown. Use when the user reports a machine/device/asset problem and wants to know WHY — "why did inverter X trip", "diagnose the breakdown of line 2", an RCA on a specific asset. The lead forms testable hypotheses (failure modes — telemetry, alarms, maintenance, neighbouring assets, setpoints, sensor quality), sub-agents each test one against your telemetry/alarms/history data, and you get back ranked probable causes with evidence, confidence, and recommended next checks. Prefer this over a one-shot answer for anything ambiguous or cross-system. For a single data lookup, use a data tool directly. When it returns, present the ranked causes, the confidence, the evidence, and the recommended checks.`,
    input_schema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'The asset/device/line to diagnose (name or id).' },
        symptom: { type: 'string', description: 'What went wrong — the observed fault or symptom.' },
        window: { type: 'string', description: 'Optional time window to focus on (e.g. "last night", "last 7 days").' },
      },
      required: ['target', 'symptom']
    },
  },
  {
    name: 'build_dashboard',
    description: `Build a multi-panel dashboard from a natural-language request (e.g. "a dashboard for plant performance: daily generation, availability by inverter, top 5 underperformers"). Produce a COMPLETE plan: for each panel pick the most relevant connected data source, write ONE read-only SQL SELECT using the real schema shown above, choose a chart_type, and give it a short title. For any time-series or date-filtered panel, add a WHERE clause using the bare placeholders {{time_from}} and {{time_to}} (write them UNQUOTED — Mosaic injects a quoted timestamp) so the panel obeys the dashboard's global time control; use {{interval}} for bucketing if needed. Do NOT run the queries yourself first — build_dashboard dry-runs every panel read-only (bounded row count), previews real sample data, and streams a proposal card for the user to confirm/edit before anything is saved. After it returns, tell the user the dashboard is proposed and summarise which panels returned data vs came back empty/error so they can fix those. Database sources only for now (SQL dialects). Use at most 12 panels.`,
    input_schema: {
      type: 'object',
      properties: {
        plan: {
          type: 'object',
          description: 'The dashboard plan.',
          properties: {
            title: { type: 'string', description: 'Short dashboard title.' },
            description: { type: 'string', description: 'Optional one-line description.' },
            panels: {
              type: 'array',
              description: '1–12 panels. One query per panel, in the form required by its source_type.',
              items: {
                type: 'object',
                properties: {
                  intent: { type: 'string', description: 'One line: what this panel shows and why (shown in the proposal card).' },
                  title: { type: 'string', description: 'Short panel title.' },
                  subtitle: { type: 'string', description: 'Optional subtitle.' },
                  source_type: { type: 'string', enum: ['database', 'prism', 'api'], description: 'Data source kind: "database" (SQL), "prism" (IoT telemetry), or "api" (REST/OData).' },
                  source_id: { type: 'string', description: 'For database: the connected DB source id. For prism: the PRISM instance_id. For api: the API connection id (from the list above).' },
                  query: { type: 'string', description: 'database: a single read-only SQL SELECT; use {{time_from}}/{{time_to}} for time filters. prism: a JSON string of query_prism params, e.g. {"operation":"telemetry_history","entity_type":"DEVICE","entity_id":"<uuid>","keys":["kWh"],"agg":"SUM","interval":3600000} for a time series, or {"operation":"telemetry_latest",...} for a current value — do NOT put {{time_from}} in a prism query (Mosaic injects startTs/endTs). api: the request path/query string to append to the connection base (e.g. /A_InspectionResult?$filter=InspDate ge {{time_from}}&$top=50&$format=json); use the BARE placeholders {{time_from}}/{{time_to}} UNQUOTED in an OData $filter (Mosaic injects an unquoted ISO timestamp).' },
                  chart_type: { type: 'string', enum: ['bar','line','area','table','stat','donut','gauge','heatmap','boxplot','sankey'], description: 'How to visualise the result.' },
                  chart_config: { type: 'object', description: 'Optional field mapping for the chart (x/y/series/value columns).' },
                  suggested_grid: { type: 'object', properties: { col: { type: 'number' }, row: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } }, description: 'Optional grid placement on a 12-column grid. w is the column span: 6 = half width (default), 12 = full width, 4 = one-third, 3 = one-quarter. h is row height: 1 = short (default), 2 = tall.' },
                  confidence: { type: 'number', description: 'Your confidence 0..1 that this panel is right.' },
                },
                required: ['title', 'source_type', 'source_id', 'query', 'chart_type']
              }
            },
            entity: {
              type: 'object',
              description: 'Optional device/entity-filter binding for a MULTI-ENTITY source (PRISM device fleet, a multi-device SQL table). When present, panels should use the placeholder {{entity_id}} instead of a baked id, and Mosaic adds a Device filter to the dashboard. Ask the user which device(s) first if unspecified; set default to their choice or the single richest/most-recent device.',
              properties: {
                source_type: { type: 'string', enum: ['prism', 'database', 'api'] },
                source_id: { type: 'string', description: 'The source the filter binds to.' },
                kind: { type: 'string', enum: ['prism', 'sql', 'api'] },
                key_field: { type: 'string', description: 'prism: "entity_id"; sql: the id column (e.g. device_id).' },
                label_field: { type: 'string', description: 'Optional display column (sql) / defaults to name (prism).' },
                table: { type: 'string', description: 'SQL only: table to list distinct entities from.' },
                default: { type: 'array', items: { type: 'string' }, description: 'Default selected entity id(s) — the device(s) the user chose, or the richest one.' },
              },
              required: ['source_type', 'source_id', 'kind'],
            },
          },
          required: ['title', 'panels']
        }
      },
      required: ['plan']
    },
  },
  {
    name: 'fetch_url',
    description: `Fetch the text content of a specific public web page by URL. Use this to read a named page you already know or found via web_search — docs, an article, a competitor/vendor page, a spec. Returns the page title and readable text (HTML stripped, truncated). For discovery use web_search; use fetch_url when you have a concrete URL to read. Public web only — internal/private addresses are refused.`,
    input_schema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Absolute http(s) URL of the page to read.' } },
      required: ['url']
    },
  },
  {
    name: 'save_memory',
    description: `Remember a short, durable fact about THIS user across conversations: a preference (how they like answers or formats), a fact (their terminology, which sites/APIs/devices matter to them), or project context. Use when the user says "remember…", "note that…", "from now on…", or clearly states a stable preference worth keeping for next time. Keep each memory to one concise sentence, one fact per call. NEVER store secrets, passwords, API keys, ID/card/account numbers, or health information.`,
    input_schema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'The fact to remember, as one concise sentence.' },
        category: { type: 'string', enum: ['preference', 'fact', 'project'], description: 'preference | fact | project. Defaults to fact.' },
        project: { type: 'string', description: 'Optional project/area tag this fact belongs to.' },
      },
      required: ['content']
    },
  },
  {
    name: 'forget_memory',
    description: `Forget previously remembered facts about this user that match the given text. Use when the user says "forget…", "that's no longer true", or asks you to remove something you remembered. All stored memories containing the match text are removed.`,
    input_schema: {
      type: 'object',
      properties: { match: { type: 'string', description: 'Text to match against stored memories; every entry containing it is removed.' } },
      required: ['match']
    },
  },
]

type RunToolCtx = { userId: string; userEmail: string; userRole: string; conversationId?: string; allowedSources?: string[]; strictSources?: boolean }

/**
 * Every tool call from every loop (chat, Deep Research, Diagnose, agents, Copilot) comes through
 * here. Data results get one completeness contract (lib/completeness.ts): a partial result —
 * row cap, page 1 of N, first 1,000 points — carries a top-level incomplete_result warning, so no
 * loop can mistake a slice for the whole set.
 */
export async function runTool(name: string, input: Record<string, unknown>, guardrailCtx?: RunToolCtx): Promise<unknown> {
  const out = await runToolCore(name, input, guardrailCtx)
  try { return annotateCompleteness(name, out) } catch { return out }
}

/**
 * For model-facing loops only (chat, Deep Research, Diagnose, agents, /api/v1). Large data results
 * are saved whole as a data file and the model sees a preview marked incomplete_result with the
 * file id. Programmatic callers (dashboards, reports, onboarding) keep using runTool and get the
 * real rows. Order matters: the core already applied data-access rules (blocked columns
 * stripped), so the saved file never holds anything the user may not see.
 */
export async function runToolForModel(name: string, input: Record<string, unknown>, guardrailCtx?: RunToolCtx): Promise<unknown> {
  let out = await runToolCore(name, input, guardrailCtx)
  try { out = await spillLargeResult(name, out, guardrailCtx) } catch { /* keep inline result */ }
  try { return annotateCompleteness(name, out) } catch { return out }
}

// Every built-in tool's arguments are repaired against its own schema first (lib/arg-coerce.ts), and a
// refused call says how to ask correctly and is marked error_kind:'usage', so the per-turn stop doesn't
// count it as the source failing.
const TOOL_SCHEMAS = new Map<string, unknown>()
function schemaFor(name: string): unknown {
  if (!TOOL_SCHEMAS.size) for (const t of TOOLS) TOOL_SCHEMAS.set(t.name, t.input_schema)
  return TOOL_SCHEMAS.get(name)
}

async function runToolCore(
  name: string,
  input: Record<string, unknown>,
  guardrailCtx?: RunToolCtx
): Promise<unknown> {
  const fixed = coerceArgs(schemaFor(name), input)
  const out = await runToolInner(name, fixed.args, guardrailCtx)
  if (out && typeof out === 'object' && !Array.isArray(out)) {
    const o = out as Record<string, unknown>
    if (typeof o.error === 'string' && !o.blocked && !o.error_kind && (fixed.misses.length || fixed.missingRequired.length || isUsageError(o.error))) {
      const hint = usageHint(fixed)
      return { ...o, error: hint ? `${o.error} Fix the call: ${hint}.` : o.error, error_kind: 'usage' }
    }
  }
  return out
}

async function runToolInner(
  name: string,
  input: Record<string, unknown>,
  guardrailCtx?: RunToolCtx
): Promise<unknown> {
  const role = guardrailCtx?.userRole || 'user'
  const auditCtx: GuardrailAuditCtx | undefined = guardrailCtx
    ? { userId: guardrailCtx.userId, userEmail: guardrailCtx.userEmail, userRole: role, conversationId: guardrailCtx.conversationId }
    : undefined

  // Source scoping — HARD enforcement of the user's data-source selection.
  // When the user pins specific sources in the chat picker, those ids arrive as
  // allowedSources and any source-touching tool call MUST target one of them.
  // Empty/undefined allowedSources means "no selection" => all sources allowed
  // (the flexible default). This turns the picker from a prompt-level preference
  // into an actual boundary, so a pinned scope cannot be silently escaped.
  if (guardrailCtx?.allowedSources && guardrailCtx.allowedSources.length > 0) {
    // MCP connections share the source-id namespace (the picker lists them), so a pinned scope
    // must bound query_mcp / compute_oee too.
    const SOURCE_TOOLS = new Set(['run_digest', 'query_database', 'call_api', 'read_file_server', 'query_airbyte', 'query_prism', 'diagnose_api_connection', 'query_mcp', 'compute_oee', 'screen_fleet_tags', 'query_kepware'])
    if (SOURCE_TOOLS.has(name)) {
      const targetId = String(
        input.connection_id || input.server_id || input.service_id || input.source_id || ''
      )
      // Only enforce when the tool actually names a source. (query_airbyte/prism
      // without an explicit id fall through — they resolve their own target and
      // are covered by the connection-level access rules below.)
      let inAllowed = !targetId || guardrailCtx.allowedSources.includes(targetId)
      // API scoping is by SERVICE: call_api/diagnose target a CONNECTION id, so when the
      // connection itself isn't listed, allow it if its parent service is in scope. This
      // lets an agent be pinned to a whole API source (e.g. one tenant) without listing
      // every one of its connections.
      if (!inAllowed && (name === 'call_api' || name === 'diagnose_api_connection')) {
        try {
          const svcRows = await getDb()`SELECT service_id FROM api_connections WHERE id=${targetId} LIMIT 1`
          const svcId = svcRows.length ? String((svcRows[0] as Record<string, unknown>).service_id) : ''
          if (svcId && guardrailCtx.allowedSources.includes(svcId)) inAllowed = true
        } catch { /* fall through to the block below */ }
      }
      if (targetId && !inAllowed) {
        return {
          error: `That data source is outside the sources you selected for this chat. To use it, add it to the selected sources (the + menu) or clear the selection to allow all sources.`,
          blocked: true,
          out_of_scope: true,
        }
      }
      // strictSources (used by Deep Diagnose sub-agents): when a scope is active,
      // a source tool MUST name an explicit, in-scope source — no implicit
      // "resolve your own target" fall-through. Closes the scoping gap for
      // automated sub-agents that shouldn't reach beyond the pinned sources.
      if (!targetId && guardrailCtx.strictSources) {
        return {
          error: `This source tool must target an explicit source id within the selected sources (${guardrailCtx.allowedSources.join(', ')}). Name one of them.`,
          blocked: true,
          out_of_scope: true,
        }
      }
    }
  }

  // Type 3 — Action controls: check before every tool call
  try {
    const method = name === 'call_api' ? String(input.method || 'GET') : undefined
    const sqlQ = name === 'query_database' ? String(input.sql || '') : undefined
    const srcId = String(input.connection_id || input.server_id || input.service_id || '')
    const actionCheck = await checkActionAllowed(name, method, sqlQ, srcId, role, auditCtx)
    if (!actionCheck.allowed) {
      return { error: actionCheck.reason, blocked: true }
    }
  } catch { /* non-blocking */ }

  // Per-tool metering: emit one tool_call event per invocation, so billing can
  // meter individual tool use (per database query, API call, etc.) — not just
  // the aggregate chat_completion. Fire-and-forget; no-op unless OPENMETER_URL
  // is set. Keyed on user_id (the billable subject).
  if (guardrailCtx?.userId) {
    const srcMap: Record<string, MeteringEventData['source_type']> = {
      query_database: 'database', call_api: 'api', read_file_server: 'file_server',
      query_prism: 'prism', web_search: 'web_search', run_statistical_analysis: 'stats',
    }
    emitToolCall(guardrailCtx.userId, name, srcMap[name], {
      conversation_id: guardrailCtx.conversationId,
      source_id: String(input.connection_id || input.server_id || input.service_id || '') || undefined,
    })
  }

  switch (name) {
    case 'web_search': return webSearch(String(input.query))

    case 'check_data_sources': return checkDataSources({ allowedSources: guardrailCtx?.allowedSources })

    case 'list_endpoints': {
      // Drill into one API service/catalog to expand its endpoint groups. Powers the
      // hierarchical catalog: the always-on prompt shows unpinned services collapsed,
      // and the model calls this to get the connection ids under one of them.
      const db = getDb()
      let svcId = String(input.service_id || '')
      const svcLabel = String(input.service_label || '')
      if (!svcId && svcLabel) {
        const r = await db`SELECT id FROM api_services WHERE label=${svcLabel} AND COALESCE(status,'published')='published' LIMIT 1`
        if (r.length) svcId = String((r[0] as Record<string, unknown>).id)
      }
      if (!svcId) return { error: 'Provide service_id (preferred) or service_label to list a service\'s endpoints.' }
      // Only PUBLISHED services are listable — mirrors the always-on catalog
      // (which filters status='published'), so a draft/unpublished service's
      // endpoint metadata isn't exposed even in an unscoped chat.
      const svc = await db`SELECT label FROM api_services WHERE id=${svcId} AND COALESCE(status,'published')='published' LIMIT 1`
      if (!svc.length) return { error: 'API service not found or not published.' }
      const conns = await db`SELECT id, base_path, label, description FROM api_connections WHERE service_id=${svcId} ORDER BY created_at ASC`
      // Scope: in a scoped chat the service must be in scope — its service id, or any
      // of its connection ids, present in allowedSources. Mirrors call_api's boundary
      // so drilling in can't reach a service outside the pinned selection. Unscoped
      // chat (no selection) can list any service.
      const allowed = guardrailCtx?.allowedSources
      if (allowed && allowed.length > 0) {
        const connIds = new Set((conns as Record<string, unknown>[]).map(c => String(c.id)))
        const inScope = allowed.includes(svcId) || allowed.some(a => connIds.has(String(a)))
        if (!inScope) {
          return { error: 'That API service is outside the sources you selected for this chat. Add it via the + menu or clear the selection.', blocked: true, out_of_scope: true }
        }
      }
      const svcName = String((svc[0] as Record<string, unknown>).label)
      return {
        service_id: svcId,
        service: svcName,
        count: (conns as unknown[]).length,
        endpoints: (conns as Record<string, unknown>[]).map(c => ({
          id: String(c.id), base_path: c.base_path, label: c.label, description: c.description,
        })),
      }
    }

    case 'list_operations': {
      // Discover the REAL callable GET paths a service exposes, read live from its
      // OpenAPI/Swagger spec or (when that is gated, as FactoryOS gates its
      // openapi.json) the server route map. Fixes the "agent guesses sub-paths and
      // 404s" failure: list_endpoints gives the connection GROUPS, this gives the
      // concrete paths under them. Published-only + scope-enforced exactly like
      // list_endpoints so it can't reach a service outside the pinned selection.
      const db = getDb()
      let svcId = String(input.service_id || '')
      const svcLabel = String(input.service_label || '')
      if (!svcId && svcLabel) {
        const r = await db`SELECT id FROM api_services WHERE label=${svcLabel} AND COALESCE(status,'published')='published' LIMIT 1`
        if (r.length) svcId = String((r[0] as Record<string, unknown>).id)
      }
      if (!svcId) return { error: 'Provide service_id (preferred) or service_label to list a service\'s operations.' }
      const svcRow = await db`SELECT label FROM api_services WHERE id=${svcId} AND COALESCE(status,'published')='published' LIMIT 1`
      if (!svcRow.length) return { error: 'API service not found or not published.' }
      const conns = await db`SELECT id FROM api_connections WHERE service_id=${svcId}`
      const allowed = guardrailCtx?.allowedSources
      if (allowed && allowed.length > 0) {
        const connIds = new Set((conns as Record<string, unknown>[]).map(c => String(c.id)))
        const inScope = allowed.includes(svcId) || allowed.some(a => connIds.has(String(a)))
        if (!inScope) {
          return { error: 'That API service is outside the sources you selected for this chat. Add it via the + menu or clear the selection.', blocked: true, out_of_scope: true }
        }
      }
      const cfg = await getServiceConfigById(svcId)
      if (!cfg) return { error: 'API service config not found.' }
      let disc: DiscoverResult
      try {
        disc = await discoverServiceOperations(svcId, cfg.service)
      } catch (e) {
        return { error: `Could not read this service's endpoints: ${e instanceof Error ? e.message : String(e)}. Fall back to list_endpoints and the connection base_paths.` }
      }
      const ops = filterCollectionsByBasePath(disc.collections, String(input.base_path || ''))
      const CAP = 500
      const capped = ops.length > CAP
      return {
        service_id: svcId,
        service: String((svcRow[0] as Record<string, unknown>).label),
        source: disc.source,          // 'spec' | 'metadata' | 'route-map' | 'none'
        count: ops.length,
        ...(disc.coverage ? { coverage: disc.coverage } : {}),
        operations: ops.slice(0, CAP).map(c => c.params?.length
          ? { path: c.path, label: c.label, params: c.params.map(p => `${p.name}:${p.type}`).join(', ') }
          : { path: c.path, label: c.label }),
        note: (disc.note ? disc.note + ' ' : '') +
          'These are callable GET paths. Pass one straight to call_api as the path; for a path with {placeholders}, replace each with a real value (ids from a listing call, dates as YYYY-MM-DD) and keep the trailing slash. Query params (e.g. ?date=, ?line_id=) are not listed; add them per the resource. Routes that write were left out.' +
          (capped ? ` Showing the first ${CAP} of ${ops.length}; pass base_path to narrow.` : ''),
      }
    }

    case 'query_database': {
      const srcId = String(input.connection_id || '')
      // Type 2 — data access rules (pre-query: table whitelist, column block, row filter)
      try {
        const accessCheck = await applyDataAccessRules(String(input.sql || ''), srcId, 'database', role, auditCtx)
        if (!accessCheck.allowed) return { error: accessCheck.reason, blocked: true }
        if (accessCheck.modified && accessCheck.modifiedQuery) input = { ...input, sql: accessCheck.modifiedQuery }
      } catch { }
      // Execute (dashboards pass a higher max_rows than the chat default of 200)
      // to_file: fetch up to 100k rows; runToolForModel saves them whole and shows the model a preview.
      const result = await queryDatabase(srcId, String(input.sql), { maxRows: input.to_file ? (await (await import('./source-limits')).getLimitsForDb(srcId)).file_rows : input.max_rows as number | undefined })
      // Post-query: strip any blocked columns from returned results (defence-in-depth)
      try { return await stripBlockedColumnsFromResult(result, srcId, 'database', role) } catch { return result }
    }

    case 'call_api': {
      const srcId = String(input.connection_id || input.service_id || '')
      // Type 2 — data access rules for API sources
      try {
        const accessCheck = await applyDataAccessRules(String(input.path || ''), srcId, 'api', role, auditCtx)
        if (!accessCheck.allowed) return { error: accessCheck.reason, blocked: true }
      } catch { }
      // Type 7 — HITL: require confirmation for write API calls
      try {
        if (guardrailCtx && await isHITLRequired('call_api', String(input.method || 'GET'))) {
          return {
            __hitl_required: true,
            pending_description: `API call: ${String(input.method || 'GET').toUpperCase()} ${String(input.path || '/')}`,
            tool_name: name,
            tool_input: input,
          }
        }
      } catch { }
      const match = typeof input.match === 'string' ? input.match : ''
      if (input.dates && String(input.method || 'GET').toUpperCase() === 'GET') {
        // Date fan-out: one tool call fetches every day of a range (≤31) server-side.
        const r = input.dates as DateRange
        const days = expandDates(r)
        if (typeof days === 'string') return { error: days }
        const by_date: Record<string, unknown> = {}
        let next = 0, failed = 0
        const worker = async () => {
          while (next < days.length) {
            const d = days[next++]
            const p = withQueryParam(withoutPaging(String(input.path || '')), r.param, d)
            let v: unknown, lastErr: unknown
            // Upstreams drop some of a burst ("fetch failed" on 8/30 days in replay) — retry once after a pause.
            for (let attempt = 0; attempt < 2 && v === undefined; attempt++) {
              try { v = await callApi(srcId, 'GET', p, undefined) }
              catch (e) { lastErr = e; if (attempt === 0) await new Promise(res => setTimeout(res, 600)) }
            }
            if (v !== undefined) by_date[d] = match ? filterByMatch(v, match) : v
            else { failed++; by_date[d] = { error: lastErr instanceof Error ? lastErr.message.slice(0, 160) : 'failed' } }
          }
        }
        await Promise.all(Array.from({ length: Math.min(3, days.length) }, worker))
        const ordered: Record<string, unknown> = {}
        for (const d of days) ordered[d] = by_date[d]
        return { by_date: ordered, days: days.length, failed, ...(match ? { filtered_to: match } : {}) }
      }
      const single = await callApi(srcId, String(input.method), String(input.path), input.body as Record<string, unknown> | undefined)
      return match ? filterByMatch(single, match) : single
    }

    case 'diagnose_api_connection': {
      const connId = String(input.connection_id || '')
      const symptom = String(input.symptom || '')
      if (!connId || !symptom.trim()) return { error: 'connection_id and symptom are required.' }
      const db = getDb()
      // The id may be an api_connections.id (what call_api uses) or a service id.
      let serviceId = connId
      try {
        const rows = await db`SELECT service_id FROM api_connections WHERE id=${connId}`
        if (rows.length) serviceId = String((rows[0] as Record<string, unknown>).service_id)
      } catch { /* treat connId as a service id */ }
      const cfg = await getServiceConfigById(serviceId)
      if (!cfg) return { error: `No API connection found for "${connId}".` }
      const r = await diagnoseApiConnection({
        service: cfg.service as unknown as Record<string, unknown>,
        connections: cfg.connections as unknown as Array<Record<string, unknown>>,
        symptom,
      })
      let proposed_fix: { fix_id: string; summary: string } | undefined
      if (r.candidate && (r.candidate.service || (r.candidate.connections && r.candidate.connections.length))) {
        const fix_id = putProposal({ serviceId, candidate: r.candidate, diagnosis: r.diagnosis })
        proposed_fix = { fix_id, summary: summariseApiFix(cfg.service, r.candidate) }
      }
      return {
        diagnosis: r.diagnosis || r.reason || 'Could not determine a root cause within the step budget.',
        steps: r.transcript,
        probe: r.probe ? { ok: r.probe.ok, status: r.probe.status, url: r.probe.url } : undefined,
        fixable: !!proposed_fix,
        proposed_fix,
        note: proposed_fix
          ? 'This is read-only. To apply the fix, show the user the diagnosis + proposed change above and, only if they confirm, call apply_api_fix with the fix_id.'
          : 'No config fix proposed — this looks external (see diagnosis). Nothing was changed.',
      }
    }

    case 'apply_api_fix': {
      if (role !== 'admin') return { error: 'Applying a connection fix requires an admin. An admin can apply it here, or in Settings → APIs → Diagnose.' }
      const fixId = String(input.fix_id || '')
      const prop = getProposal(fixId)
      if (!prop) return { error: 'That proposed fix has expired or was not found. Run diagnose_api_connection again to get a fresh one.' }
      const existing = await getServiceConfigById(prop.serviceId)
      if (!existing) return { error: 'That connection no longer exists.' }
      const diff = summariseApiFix(existing.service, prop.candidate)
      if (!input.confirm) {
        return { preview: true, would_change: diff, note: 'Nothing applied yet. Confirm this specific change with the user, then call apply_api_fix again with confirm:true.' }
      }
      const mergedAuth = mergeStoredSecrets(prop.candidate.service?.auth_config as Record<string, unknown>, existing.service.auth_config)
      const svc: ApiServiceConfig = { ...((prop.candidate.service || {}) as ApiServiceConfig), auth_config: mergedAuth }
      const r = await upsertApiSource({ id: prop.serviceId, service: svc, connections: (prop.candidate.connections || []) as Array<Record<string, unknown>>, status: 'published' })
      dropProposal(fixId)
      try {
        await audit(null, { id: guardrailCtx?.userId, email: guardrailCtx?.userEmail, role }, AUDIT.CONNECTION_UPDATE, `api_service:${prop.serviceId}`, 'success', { via: 'chat_diagnose', base_url: svc.base_url, connections: (prop.candidate.connections || []).length })
      } catch { /* audit is best-effort */ }
      return { ok: true, applied: true, id: r.id, changed: diff, note: 'Connection updated and re-published. Try the call again.' }
    }

    case 'read_file_server': {
      const srcId = String(input.server_id || '')
      // Type 2 — data access rules for file server sources
      try {
        const accessCheck = await applyDataAccessRules(String(input.file_hint || ''), srcId, 'file_server', role, auditCtx)
        if (!accessCheck.allowed) return { error: accessCheck.reason, blocked: true }
      } catch { }
      // Model calls read the whole file (≤100k rows); runToolForModel keeps it in a data file and
      // shows a preview. Programmatic callers (dashboards) pass their own max_rows.
      const result = await readFileServer(srcId, String(input.file_hint), { ts_strategy: input.ts_strategy, extract: input.extract, max_rows: input.max_rows ?? 100_000, file_type: input.file_type } as Record<string, unknown>)
      // Post-read: strip blocked columns from file results
      try { return await stripBlockedColumnsFromResult(result, srcId, 'file_server', role) } catch { return result }
    }

    case 'list_files': {
      const srcId = String(input.server_id || '')
      return await listAllFiles(srcId, input.file_type ? String(input.file_type) : undefined)
    }

    case 'read_attachment': {
      return await readAttachment(input, auditCtx, role)
    }

    case 'read_file_as_images': {
      const srcId = String(input.server_id || '')
      // Data-access rules still apply (same as reading the file's text).
      try {
        const accessCheck = await applyDataAccessRules(String(input.file_hint || ''), srcId, 'file_server', role, auditCtx)
        if (!accessCheck.allowed) return { error: accessCheck.reason, blocked: true }
      } catch { }
      return await readFileAsImages(srcId, String(input.file_hint), Number(input.max_pages) || 12, auditCtx)
    }

    case 'query_prism': {
      const srcId = String((input as Record<string, unknown>).instance_id || '')
      // Type 2 — data access rules for Prism IoT sources
      try {
        const accessCheck = await applyDataAccessRules(String(input.query || JSON.stringify(input)), srcId, 'api', role, auditCtx)
        if (!accessCheck.allowed) return { error: accessCheck.reason, blocked: true }
      } catch { }
      const result = await queryPrism(input)
      try { return await stripBlockedColumnsFromResult(result, srcId, 'api', role) } catch { return result }
    }

    case 'query_airbyte': return queryAirbyte(String(input.action), input.instance_id as string | undefined, input.connection_id as string | undefined)
    case 'query_mcp': {
      const srcId = String(input.connection_id || '')
      // Data-access rules apply to MCP sources too (governance parity with other types).
      try {
        const accessCheck = await applyDataAccessRules(JSON.stringify(input.arguments || {}), srcId, 'api', role, auditCtx)
        if (!accessCheck.allowed) return { error: accessCheck.reason, blocked: true }
      } catch { }
      return queryMcpConnection(srcId, String(input.tool_name), (input.arguments as Record<string, unknown>) || {},
        guardrailCtx ? { userId: guardrailCtx.userId, userEmail: guardrailCtx.userEmail, userRole: guardrailCtx.userRole, conversationId: guardrailCtx.conversationId } : undefined)
    }
    case 'run_statistical_analysis': {
      let data = input.data as unknown[] | undefined
      let fromFile: Record<string, unknown> | undefined
      if (input.data_file_id) {
        // Read a saved MCP result in full (Good-quality samples only) — the model never retypes values.
        if (!guardrailCtx?.userId) return { error: 'No user context to read the data file.' }
        const row = await getGeneratedFileForUser(String(input.data_file_id), guardrailCtx.userId, guardrailCtx.userRole || 'user')
        if (!row) return { error: `Data file ${input.data_file_id} not found.` }
        const { extractSeries, parseTime } = await import('./oee')
        let raw: unknown
        try { raw = JSON.parse((await readGeneratedFileBytes(row)).toString('utf8')) } catch { return { error: 'The data file is not JSON data.' } }
        const a = input.from ? parseTime(input.from) : -Infinity, b = input.to ? parseTime(input.to) : Infinity
        const prm = (input.params || {}) as Record<string, unknown>
        const column = prm.column ?? prm.value_column ?? prm.field
        if (column) {
          // Tabular file (a query / API / file result): the named column, optional time column for from/to.
          const loaded = await loadDataFileRows(String(input.data_file_id), { userId: guardrailCtx.userId, userRole: guardrailCtx.userRole })
          if ('error' in loaded) return { error: loaded.error }
          const tcol = prm.time_column ? String(prm.time_column) : null
          const inRange = (r: Record<string, unknown>) => !tcol || (() => { const t = parseTime(String(r[tcol] ?? '')); return Number.isFinite(t) && t >= a && t < b })()
          const sel = loaded.rows.filter(inRange)
          const nums = sel.map(r => Number(r[String(column)])).filter(Number.isFinite)
          if (!nums.length) return { error: `No numeric values in column "${column}"${tcol ? ' in that time range' : ''}.` }
          data = ['correlation', 'regression', 'hypothesis_test', 'pareto', 'oee_decomposition', 'mtbf', 'weibull'].includes(String(input.analysis_type)) ? sel : nums
          fromFile = { data_file: loaded.name, rows_in_file: loaded.rows.length, used: Array.isArray(data) ? data.length : 0, column }
        } else {
          const all = extractSeries(raw)
          const good = all.filter(x => (!x.q || /^good/i.test(String(x.q))) && x.t >= a && x.t < b)
          const nums = good.map(x => Number(x.v)).filter(Number.isFinite)
          if (!nums.length) {
            // Not tag history: a table without a column named → say which columns exist.
            const loaded = await loadDataFileRows(String(input.data_file_id), { userId: guardrailCtx.userId, userRole: guardrailCtx.userRole })
            const cols = 'rows' in loaded && loaded.rows[0] ? Object.keys(loaded.rows[0]).slice(0, 30) : []
            return { error: cols.length ? `This file is a table — name the column in params.column (and params.time_column for from/to). Columns: ${cols.join(', ')}` : 'No numeric Good-quality samples in that file/time range.' }
          }
          data = nums
          fromFile = { data_file: row.name, samples_in_file: all.length, used: nums.length, excluded_bad_or_out_of_range: all.length - nums.length, ...(input.from || input.to ? { from: input.from || null, to: input.to || null } : {}) }
        }
      }
      if (!Array.isArray(data)) return { error: 'Pass data, or data_file_id from a query_mcp result.' }
      const out = await runStatisticalAnalysis(input.analysis_type as string, data, input.params as Record<string,unknown> | undefined)
      return fromFile && out && typeof out === 'object' ? { ...(out as Record<string, unknown>), input: fromFile } : out
    }
    case 'combine_sources': {
      const { combineSources } = await import('./combine-sources')
      // A table may be { data_file_id } — the full saved result of an earlier data tool call —
      // so a month of records is joined/aggregated whole instead of being retyped by the model.
      const tables: Record<string, unknown> = { ...((input.tables as Record<string, unknown>) || {}) }
      const files: Record<string, string> = {}
      for (const [tn, tv] of Object.entries(tables)) {
        const fid = tv && typeof tv === 'object' && !Array.isArray(tv) ? (tv as Record<string, unknown>).data_file_id : undefined
        if (!fid) continue
        if (!guardrailCtx?.userId) return { error: 'No user context to read data files.' }
        const loaded = await loadDataFileRows(String(fid), { userId: guardrailCtx.userId, userRole: guardrailCtx.userRole })
        if ('error' in loaded) return { error: `Table "${tn}": ${loaded.error}` }
        tables[tn] = loaded.rows
        files[tn] = `${loaded.name} (${loaded.rows.length} rows)`
      }
      const res = await combineSources({ tables, sql: String(input.sql || ''), max_rows: input.max_rows as number | undefined })
      return Object.keys(files).length && res && typeof res === 'object' ? { ...(res as Record<string, unknown>), tables_from_files: files } : res
    }
    case 'render_chart': return renderChart(input)
    case 'render_map': return renderMap(input)
    case 'fetch_url': return fetchUrl(input)
    case 'create_alert': return createAlertTool(input, guardrailCtx)
    case 'build_digest': return buildDigestTool(input, guardrailCtx)
    case 'build_agent': return buildAgentTool(input, guardrailCtx)
    case 'onboard_datasource': return onboardDatasourceTool(input, guardrailCtx)
    case 'build_connector': return buildConnectorTool(input, guardrailCtx)
    case 'resolve_entity': {
      const nm = String(input.name || '').trim()
      if (!nm) return { error: 'Provide the entity name to look up.' }
      const { loadResolvableNodes, resolveEntities, suggestEntities } = await import('./entity-resolve')
      const { nodes, labels } = await loadResolvableNodes(guardrailCtx?.allowedSources)
      const r = resolveEntities(nm, nodes, labels)
      if (r.matches.length || r.ambiguous.length) {
        return {
          found: true,
          matches: r.matches,
          ambiguous: r.ambiguous,
          note: r.ambiguous.length
            ? 'This name exists in more than one place — if the user\'s message doesn\'t make clear which, ask them with ask_user (describe each option by what it is, not by system name).'
            : r.matches.some(m => m.linked?.length)
              ? 'A match lists linked: the same physical asset in other systems (confirmed by an administrator). Use each system for what it holds (maintenance history, purchasing and work in the maintenance system; signals, OEE and downtime in the machine-data system) and join them by this link. possible_links are unconfirmed: say so if you rely on one.'
              : 'Query the matched home source for this entity; do not use other systems for it.' + (r.matches.some(m => m.possible_links?.length) ? ' possible_links are suggested matches in other systems that nobody has confirmed: use one only if needed, and say it is unconfirmed.' : ''),
        }
      }
      // Systems that keep their own sites, assets and locations outside Mosaic's catalogue (gate run 31 Dec 2026:
      // "BEDFORD" is a Maximo site; the answer was "I don't know a plant or site called BEDFORD").
      let ownNames: string[] = []
      try {
        const rows = await getDb()`SELECT label, catalog_id FROM mcp_connections WHERE enabled=1` as Array<{ label: string; catalog_id?: string | null }>
        ownNames = rows.filter(c => ['maximo', 'ignition', 'kepware', 'litmus', 'litmus-official', 'opcua', 'opcua-official'].includes(String(c.catalog_id || ''))).map(c => c.label)
      } catch { /* no MCP table: catalogue only */ }
      return {
        found: false,
        suggestions: suggestEntities(nm, nodes, labels),
        ...(ownNames.length ? { systems_with_own_sites: ownNames } : {}),
        note: ownNames.length
          ? `"${nm}" is not in Mosaic's plant catalogue. These connected systems keep their own sites, assets, locations and tags, which the catalogue does not list: ${ownNames.join(', ')}. If the question is about that kind of data (work orders, purchasing, labour, safety, downtime, meters, tags …) or names a site or asset from one of them, query that system with "${nm}" as the site, asset or location; if it is not found there either, say so plainly. Otherwise tell the user Mosaic does not know "${nm}" and offer the closest names above.`
          : `Mosaic doesn't know anything called "${nm}". Tell the user so plainly and offer the closest names above (if any). Do NOT guess a system to query. If they believe it exists, they can name the system or ask you to list its entities (e.g. "list tenants in FactoryOS").`,
      }
    }
    case 'ask_user':
      // Handled by the interactive chat loop (it streams a clarify card and ends
      // the turn). Reaching here means a non-interactive runner (e.g. an agent).
      return { note: 'ask_user is only available in an interactive chat. Proceed with your best interpretation and state your assumptions.' }
    case 'run_code': return runCode(input, guardrailCtx)
    case 'compute_oee': {
      const oeeCtx = guardrailCtx ? { userId: guardrailCtx.userId, userEmail: guardrailCtx.userEmail, userRole: guardrailCtx.userRole, conversationId: guardrailCtx.conversationId } : undefined
      if ((Array.isArray(input.assets) && input.assets.length) || input.list_only === true) {
        const { computeOeeFleet } = await import('./mcp-oee')
        return computeOeeFleet({ connection_id: String(input.connection_id || ''), assets: Array.isArray(input.assets) ? (input.assets as unknown[]).map(String) : ['*'], from: String(input.from || ''), to: String(input.to || ''),
          sort_by: input.sort_by ? String(input.sort_by) : undefined, order: input.order ? String(input.order) : undefined, top: input.top == null ? undefined : Number(input.top),
          rollup_by: input.rollup_by ? String(input.rollup_by) : undefined, failure_reasons: input.failure_reasons, budget_s: input.budget_s == null ? undefined : Number(input.budget_s), list_only: input.list_only === true }, oeeCtx)
      }
      const { computeOeeFromMcp } = await import('./mcp-oee')
      return computeOeeFromMcp({ connection_id: String(input.connection_id || ''), asset: input.asset ? String(input.asset) : undefined, from: String(input.from || ''), to: String(input.to || ''), mapping: input.mapping,
        group_by: input.group_by ? String(input.group_by) : undefined, shifts: input.shifts, utc_offset_min: input.utc_offset_min, failure_reasons: input.failure_reasons },
        guardrailCtx ? { userId: guardrailCtx.userId, userEmail: guardrailCtx.userEmail, userRole: guardrailCtx.userRole, conversationId: guardrailCtx.conversationId } : undefined)
    }
    case 'screen_fleet_tags': {
      const { screenFleetTags } = await import('./mcp-fleet-screen')
      return screenFleetTags({ connection_id: String(input.connection_id || ''), tag: String(input.tag || ''), tag_pattern: input.tag_pattern ? String(input.tag_pattern) : undefined, measure: input.measure ? String(input.measure) : undefined, assets: Array.isArray(input.assets) ? (input.assets as unknown[]).map(String) : undefined,
        from: String(input.from || ''), to: String(input.to || ''), interval: input.interval ? String(input.interval) : undefined, aggregation: input.aggregation ? String(input.aggregation) : undefined,
        sort_by: input.sort_by ? String(input.sort_by) : undefined, top: input.top == null ? undefined : Number(input.top), rollup_by: input.rollup_by ? String(input.rollup_by) : undefined, budget_s: input.budget_s == null ? undefined : Number(input.budget_s),
          when: input.when && typeof input.when === 'object' ? input.when as { tag: string; min?: number; max?: number } : undefined },
        guardrailCtx ? { userId: guardrailCtx.userId, userEmail: guardrailCtx.userEmail, userRole: guardrailCtx.userRole, conversationId: guardrailCtx.conversationId } : undefined)
    }
    case 'query_kepware': {
      // Data-access rules apply as for every other source (same check as query_mcp).
      try {
        const accessCheck = await applyDataAccessRules(JSON.stringify(input || {}), String(input.connection_id || ''), 'api', role, auditCtx)
        if (!accessCheck.allowed) return { error: accessCheck.reason, blocked: true }
      } catch { }
      const { queryKepware } = await import('./kepware-tools')
      return queryKepware(input, guardrailCtx ? { userId: guardrailCtx.userId, userEmail: guardrailCtx.userEmail, userRole: guardrailCtx.userRole, conversationId: guardrailCtx.conversationId } : undefined)
    }
    case 'run_digest': {
      const { runDigestTool } = await import('./digest-tool')
      return runDigestTool(input, { allowedSources: guardrailCtx?.allowedSources })
    }
    case 'draft_quality_report': {
      const { draftQualityReport } = await import('./quality-report')
      return draftQualityReport(input, { userId: guardrailCtx?.userId, userEmail: guardrailCtx?.userEmail, userRole: guardrailCtx?.userRole, conversationId: guardrailCtx?.conversationId })
    }
    case 'save_memory': {
      if (!guardrailCtx?.userId) return { error: 'No user context for memory.' }
      const r = await saveMemory({ userId: guardrailCtx.userId, content: String(input.content || ''), category: input.category ? String(input.category) : undefined, project: input.project ? String(input.project) : null, source: 'chat' })
      try { await audit(null, { id: guardrailCtx.userId, email: guardrailCtx.userEmail, role: guardrailCtx.userRole }, AUDIT.TOOL_CALL, 'memory:save', r.ok ? 'success' : 'failure', { category: input.category || 'fact' }) } catch {}
      return r.ok ? { ok: true, saved: true, note: 'Saved to memory.' } : { ok: false, error: r.reason }
    }
    case 'forget_memory': {
      if (!guardrailCtx?.userId) return { error: 'No user context for memory.' }
      const n = await forgetMemory(guardrailCtx.userId, String(input.match || ''))
      try { await audit(null, { id: guardrailCtx.userId, email: guardrailCtx.userEmail, role: guardrailCtx.userRole }, AUDIT.TOOL_CALL, 'memory:forget', 'success', { removed: n }) } catch {}
      return { ok: true, removed: n, note: n ? `Forgot ${n} item(s).` : 'Nothing matched.' }
    }
    default: {
      // Models sometimes call an MCP server's own tool name (read_tag_values, list_tags) directly.
      // Say how to call it instead of a bare "Unknown tool", naming the connections that offer it.
      try {
        const rows = await getDb()`SELECT id, label, tools_snapshot FROM mcp_connections WHERE enabled=1` as Array<{ id: string; label: string; tools_snapshot?: string | null }>
        const scope = guardrailCtx?.allowedSources?.length ? new Set(guardrailCtx.allowedSources) : null
        const offering = rows.filter(r => (!scope || scope.has(String(r.id))) && (() => { try { const snap = jsonCol<Record<string, unknown>>(r.tools_snapshot, {}); return !!snap && typeof snap === 'object' && Object.prototype.hasOwnProperty.call(snap, name) } catch { return false } })())
        if (offering.length) return { error: `"${name}" is a tool of an MCP server, not a Mosaic tool. Call query_mcp({ connection_id, tool_name: "${name}", arguments }) instead — offered by: ${offering.map(o => `"${o.label}" (connection_id "${o.id}")`).join(', ')}.` }
      } catch { /* fall through */ }
      throw new Error(`Unknown tool: ${name}`)
    }
  }
}

// -- run_code --------------------------------------------------
// Execute untrusted code in the isolated sandbox sidecar (services/sandbox,
// network-cut Docker net). Resolves any requested input files to bytes, POSTs
// the job, stores every produced file via saveGeneratedFile so the chat can
// offer them as downloads, audits the run, and returns a compact result (file
// ids/names/sizes + stdout/stderr) — never the file bytes, which go to disk.
async function runCode(
  input: Record<string, unknown>,
  guardrailCtx?: { userId: string; userEmail: string; userRole: string; conversationId?: string },
): Promise<unknown> {
  const code = String(input.code || '')
  if (!code.trim()) return { error: 'code is required.' }
  const language = input.language === 'node' ? 'node' : 'python'
  const sandboxUrl = process.env.SANDBOX_URL || 'http://localhost:8002'

  // Resolve requested input files (owner-checked) into base64 for the sandbox.
  const inputFiles: Array<{ name: string; b64: string }> = []
  const ids = Array.isArray(input.input_file_ids) ? (input.input_file_ids as unknown[]).slice(0, 10) : []
  if (ids.length && guardrailCtx?.userId) {
    for (const fid of ids) {
      try {
        const row = await getGeneratedFileForUser(String(fid), guardrailCtx.userId, guardrailCtx.userRole || 'user')
        if (row) {
          const b = await readGeneratedFileBytes(row)
          inputFiles.push({ name: row.name, b64: b.toString('base64') })
        }
      } catch { /* skip unreadable input */ }
    }
  }

  let data: {
    ok?: boolean; error?: string; exit_code?: number; timed_out?: boolean
    stdout?: string; stderr?: string; stdout_truncated?: boolean
    files?: Array<{ name?: string; mime?: string; b64?: string }>
  }
  try {
    const res = await fetch(`${sandboxUrl}/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, language, timeout_s: 30, input_files: inputFiles }),
      signal: AbortSignal.timeout(75_000),
    })
    data = await res.json()
  } catch (e) {
    return { error: `Code sandbox is unavailable: ${e instanceof Error ? e.message : 'request failed'}. The sandbox container may not be running.` }
  }
  if (data.error) return { error: data.error }

  // Persist produced files so the UI can serve them from /api/files/<id>.
  const stored: StoredFileMeta[] = []
  for (const f of data.files || []) {
    try {
      const bytes = Buffer.from(String(f.b64 || ''), 'base64')
      if (!bytes.length) continue
      const meta = await saveGeneratedFile({
        conversationId: guardrailCtx?.conversationId || null,
        userId: guardrailCtx?.userId || null,
        name: String(f.name || 'output'),
        mime: String(f.mime || 'application/octet-stream'),
        bytes,
      })
      stored.push(meta)
    } catch { /* skip a file that failed to store */ }
  }

  try {
    await audit(null, { id: guardrailCtx?.userId, email: guardrailCtx?.userEmail, role: guardrailCtx?.userRole || 'user' },
      AUDIT.TOOL_CALL, 'sandbox:run_code', data.ok ? 'success' : 'failure',
      { language, files: stored.length, timed_out: !!data.timed_out, exit_code: data.exit_code })
  } catch { /* audit is best-effort */ }

  return {
    ok: !!data.ok,
    timed_out: !!data.timed_out,
    stdout: data.stdout || '',
    stdout_truncated: !!data.stdout_truncated,
    stderr: data.stderr || '',
    files: stored,
    note: stored.length
      ? `${stored.length} file(s) produced and shown to the user as downloads.`
      : (data.ok ? 'Ran successfully (no files written).' : 'Run failed — see stderr.'),
  }
}

// -- create_alert ----------------------------------------------
// Chat-to-automation bridge: turns a natural-language "alert me when X" into a
// real Alert (integration_rules row). Two-step draft-then-confirm — the first
// call resolves the source + channel and returns a DRAFT (creates nothing);
// only confirmed=true actually writes the alert. Admin-only, mirroring the
// RulesPage (alerts are configured by admins).
async function createAlertTool(
  input: Record<string, unknown>,
  guardrailCtx?: { userId: string; userEmail: string; userRole: string; conversationId?: string },
): Promise<unknown> {
  if ((guardrailCtx?.userRole || 'user') !== 'admin') {
    return { error: 'Creating alerts requires an admin role. Ask an administrator to set this up, or configure it in Settings → Rules → Alerts.' }
  }
  const { getDb } = await import('@/lib/db')
  const sql = getDb()

  const name = String(input.name || '').trim()
  const query = String(input.query || '').trim()
  const op = String(input.op || '')
  const threshold = input.threshold
  const column = input.column ? String(input.column) : ''
  const interval = Number(input.interval_seconds) > 0 ? Math.floor(Number(input.interval_seconds)) : 3600
  const sourceHint = String(input.source_hint || '').trim()
  const channelHint = String(input.channel_hint || '').trim()
  const confirmed = input.confirmed === true

  if (!name || !query || !op || threshold === undefined || threshold === null) {
    return { error: 'Missing required fields. Need at least: name, source_hint, query, op, threshold, channel_hint.' }
  }

  // -- Resolve the data source (connection) from the hint --
  const conns = await sql`SELECT id, label, dialect FROM db_connections` as Array<{ id: string; label: string; dialect: string }>
  if (!conns.length) return { error: 'No data connections are configured yet. Add one under Settings → Data sources first.' }
  const hintLower = sourceHint.toLowerCase()
  let srcMatches = conns.filter(c => c.label.toLowerCase() === hintLower)
  if (!srcMatches.length) srcMatches = conns.filter(c => c.label.toLowerCase().includes(hintLower) || hintLower.includes(c.label.toLowerCase()))
  if (!srcMatches.length) {
    return { needs_clarification: 'source', message: `Couldn't match a data source to "${sourceHint}".`, available_sources: conns.map(c => c.label) }
  }
  if (srcMatches.length > 1) {
    return { needs_clarification: 'source', message: `"${sourceHint}" matches multiple sources — which one?`, matching_sources: srcMatches.map(c => c.label) }
  }
  const source = srcMatches[0]

  // -- Resolve the notification channel from the hint --
  const channels = await sql`SELECT id, name, type FROM integration_channels WHERE active = true` as Array<{ id: string; name: string; type: string }>
  if (!channels.length) return { error: 'No notification channels are configured yet. Add one under Settings → Rules (email, Slack, Teams, or webhook) before creating an alert.' }
  const chLower = channelHint.toLowerCase()
  let chMatches = channels.filter(c => c.name.toLowerCase() === chLower || c.type.toLowerCase() === chLower)
  if (!chMatches.length) chMatches = channels.filter(c => c.name.toLowerCase().includes(chLower) || c.type.toLowerCase().includes(chLower))
  if (!chMatches.length) {
    return { needs_clarification: 'channel', message: `Couldn't match a notification channel to "${channelHint}".`, available_channels: channels.map(c => `${c.name} (${c.type})`) }
  }
  if (chMatches.length > 1) {
    return { needs_clarification: 'channel', message: `"${channelHint}" matches multiple channels — which one?`, matching_channels: chMatches.map(c => `${c.name} (${c.type})`) }
  }
  const channel = chMatches[0]

  const condition = JSON.stringify({ op, threshold, column: column || undefined, interval })
  const messageTemplate = String(input.message_template || '').trim()
    || `Alert "${name}": ${column || 'value'} ${op} ${threshold} on ${source.label}.`

  // -- Draft (no write) unless explicitly confirmed --
  if (!confirmed) {
    return {
      __draft: true,
      message: 'This is a DRAFT — nothing has been created yet. Show the user this summary and ask them to confirm. Only if they say yes, call create_alert again with confirmed=true and the identical fields.',
      draft: {
        name,
        watches: `${source.label} — runs: ${query}`,
        condition: `${column || 'result'} ${op} ${threshold}`,
        checks_every: interval >= 3600 ? `${interval / 3600}h` : `${interval / 60}m`,
        notifies: `${channel.name} (${channel.type})`,
        message_on_fire: messageTemplate,
      },
      // Exact fields the Copilot panel's confirm card POSTs to the real
      // endpoints (same paths + admin gate as the Rules UI). Keeps the panel's
      // commit off the model, mirroring dashboards. New threshold/schedule alerts
      // must reference a saved query (Step 3b: inline SQL no longer accepted by
      // /api/integrations/rules create), so the panel first creates the saved
      // query below, then passes its id into the rule create.
      commit: {
        saved_query: {
          name: `${name} — alert query`,
          connection_id: source.id,
          connection_label: source.label,
          connection_type: 'db',
          query,
        },
        name,
        trigger_type: 'threshold',
        source_type: 'query',
        source_id: source.id,
        query,
        condition: { op, threshold, column: column || undefined, interval },
        channel_id: channel.id,
        message_template: messageTemplate,
      },
    }
  }

  // -- Confirmed: create the alert --
  try {
    const nextRun = new Date(Date.now() + interval * 1000).toISOString()
    const rows = await sql`
      INSERT INTO integration_rules
        (name, active, trigger_type, source_type, source_id, query, condition, channel_id, message_template, next_run_at, created_by)
      VALUES (${name}, true, ${'threshold'}, ${'database'}, ${source.id}, ${query}, ${condition}, ${channel.id}, ${messageTemplate}, ${nextRun}, ${guardrailCtx?.userId || null})
      RETURNING id` as Array<{ id: string }>
    return {
      created: true,
      alert_id: rows[0]?.id,
      message: `Alert "${name}" created and active. It will check ${source.label} every ${interval >= 3600 ? interval / 3600 + 'h' : interval / 60 + 'm'} and notify ${channel.name} when ${column || 'the value'} ${op} ${threshold}. You can manage it under Settings → Rules → Alerts.`,
    }
  } catch (e) {
    return { error: `Failed to create the alert: ${(e as Error).message}` }
  }
}

// -- Digest builder (scheduled AI report) ----------------------
// Mirrors createAlertTool: draft (no write) → confirm card → the panel POSTs to
// the real /api/reports create_template endpoint; a confirmed=true call writes
// directly (main-chat parity). Admin-gated, matching /api/reports.
async function buildDigestTool(
  input: Record<string, unknown>,
  guardrailCtx?: { userId: string; userEmail: string; userRole: string; conversationId?: string },
): Promise<unknown> {
  if ((guardrailCtx?.userRole || 'user') !== 'admin') {
    return { error: 'Creating a digest requires an admin role. Ask an administrator, or set it up in Digests → New digest.' }
  }
  const { getDb } = await import('@/lib/db')
  const sql = getDb()

  const name = String(input.name || '').trim()
  if (!name) return { error: 'A digest needs a name.' }
  const description = String(input.description || '').trim()
  const type = ['operational', 'maintenance', 'rca'].includes(String(input.type)) ? String(input.type) : 'operational'
  const scheduleCron = String(input.schedule_cron || '').trim() || null
  const summaryPrompt = String(input.summary_prompt || '').trim()
  const query = String(input.query || '').trim()
  const sourceHint = String(input.source_hint || '').trim()
  const confirmed = input.confirmed === true

  let recipients: string[] = []
  if (Array.isArray(input.recipients)) recipients = (input.recipients as unknown[]).map(r => String(r).trim()).filter(Boolean)
  else if (input.recipients) recipients = String(input.recipients).split(',').map(r => r.trim()).filter(Boolean)

  // Optional: resolve a source and build ONE AI-narrated section (else empty).
  let sections: unknown[] = []
  let sectionSourceLabel = ''
  if (sourceHint && query) {
    const conns = await sql`SELECT id, label, dialect FROM db_connections` as Array<{ id: string; label: string; dialect: string }>
    const hintLower = sourceHint.toLowerCase()
    let m = conns.filter(c => c.label.toLowerCase() === hintLower)
    if (!m.length) m = conns.filter(c => c.label.toLowerCase().includes(hintLower) || hintLower.includes(c.label.toLowerCase()))
    if (!m.length) return { needs_clarification: 'source', message: `Couldn't match a data source to "${sourceHint}".`, available_sources: conns.map(c => c.label) }
    if (m.length > 1) return { needs_clarification: 'source', message: `"${sourceHint}" matches multiple sources — which one?`, matching_sources: m.map(c => c.label) }
    const src = m[0]
    sectionSourceLabel = src.label
    sections = [{
      id: (globalThis.crypto?.randomUUID?.() ?? Math.random().toString(16).slice(2) + Date.now().toString(16)),
      type: 'ai_narrative', title: name,
      source_type: 'database', source_id: src.id, saved_query_id: '',
      query,
      ai_prompt: summaryPrompt || `Summarise these results for a ${type} digest. Call out anything notable.`,
      content: '', width: 'full',
    }]
  }

  const scheduleHuman = scheduleCron ? `cron: ${scheduleCron}` : 'Manual (run on demand)'
  const deliversTo = recipients.length ? recipients.join(', ') : 'No recipients yet (add later)'

  if (!confirmed) {
    return {
      __draft: true,
      message: 'This is a DRAFT digest — nothing has been created yet. Show the user the summary; the panel shows a confirm card. Do not pass confirmed=true yourself.',
      draft: {
        name,
        summarises: sectionSourceLabel ? `${sectionSourceLabel} — ${summaryPrompt || 'AI narrative over the query results'}` : (description || 'No sections yet (add them after creating)'),
        schedule: scheduleHuman,
        delivers_to: deliversTo,
        kind: type,
      },
      // Exact fields the Copilot panel's confirm card POSTs to the real
      // /api/reports create_template endpoint (admin-gated, same as the Digests UI).
      commit: { name, description, type, schedule: scheduleCron, recipients, sections },
    }
  }

  try {
    const rows = await sql`
      INSERT INTO report_templates (name, description, type, sections, schedule, recipients, created_by)
      VALUES (${name}, ${description}, ${type}, ${JSON.stringify(sections)}, ${scheduleCron}, ${JSON.stringify(recipients)}, ${guardrailCtx?.userId || null})
      RETURNING id` as Array<{ id: string }>
    return {
      created: true,
      digest_id: rows[0]?.id,
      message: `Digest "${name}" created${scheduleCron ? ` (schedule ${scheduleCron})` : ' (manual)'}. Manage it under Digests.`,
    }
  } catch (e) {
    return { error: `Failed to create the digest: ${(e as Error).message}` }
  }
}

// -- Agent builder ---------------------------------------------
// Mirrors createAlertTool / buildDigestTool: draft (no write) → SENSITIVE confirm
// card → the panel POSTs to the real /api/agents endpoint (admin-gated, same as
// the Agents UI). SAFETY: a panel-built agent is ALWAYS created INACTIVE
// (status:'paused') with a MANUAL trigger (trigger_type:'manual') — it cannot run
// or be scheduled until a human activates it in the Agents view. The toolset is
// left unset so /api/agents assigns Mosaic's safe read-only DEFAULT_AGENT_TOOLS.
async function buildAgentTool(
  input: Record<string, unknown>,
  guardrailCtx?: { userId: string; userEmail: string; userRole: string; conversationId?: string },
): Promise<unknown> {
  if ((guardrailCtx?.userRole || 'user') !== 'admin') {
    return { error: 'Creating an agent requires an admin role. Ask an administrator, or build it in Agents → New agent.' }
  }
  const { getDb } = await import('@/lib/db')
  const sql = getDb()

  const name = String(input.name || '').trim()
  if (!name) return { error: 'An agent needs a name.' }
  const goal = String(input.goal || '').trim()
  if (!goal) return { error: 'An agent needs a goal — what should it do?' }
  const sourceHint = String(input.source_hint || '').trim()
  const confirmed = input.confirmed === true

  // Optional: resolve ONE data source from the hint and scope the agent to it.
  let sources: string[] = []
  let sourceLabel = ''
  if (sourceHint) {
    const conns = await sql`SELECT id, label FROM db_connections` as Array<{ id: string; label: string }>
    const hintLower = sourceHint.toLowerCase()
    let m = conns.filter(c => c.label.toLowerCase() === hintLower)
    if (!m.length) m = conns.filter(c => c.label.toLowerCase().includes(hintLower) || hintLower.includes(c.label.toLowerCase()))
    if (!m.length) return { needs_clarification: 'source', message: `Couldn't match a data source to "${sourceHint}".`, available_sources: conns.map(c => c.label) }
    if (m.length > 1) return { needs_clarification: 'source', message: `"${sourceHint}" matches multiple sources — which one?`, matching_sources: m.map(c => c.label) }
    sources = [m[0].id]
    sourceLabel = m[0].label
  }

  if (!confirmed) {
    return {
      __draft: true,
      sensitive: true,
      message: 'This is a DRAFT agent — nothing has been created yet. The panel shows a SENSITIVE confirm card. Tell the user it will be created INACTIVE with a manual trigger (it will not run or be scheduled until they activate it in the Agents view). Do not pass confirmed=true yourself.',
      draft: {
        name,
        goal,
        focus_source: sourceLabel || 'None (the agent discovers its own read-only sources)',
        tools: 'Mosaic safe read-only default toolset',
        status: 'Inactive (created paused)',
        trigger: 'Manual — runs only when a human activates and runs it',
      },
      // Exact fields the Copilot panel's SENSITIVE confirm card POSTs to the real
      // /api/agents create endpoint (admin-gated, same as the Agents UI). The
      // guardrail: status 'paused' + trigger_type 'manual' force inactive/manual;
      // tools is intentionally omitted so the endpoint assigns DEFAULT_AGENT_TOOLS.
      commit: {
        name,
        goal,
        sources,
        trigger_type: 'manual',
        status: 'paused',
        execution: 'single',
      },
    }
  }

  // Confirmed path (parity with create_alert's direct-write path for main chat).
  // Still forced inactive + manual, toolset defaulted by the endpoint.
  try {
    const { DEFAULT_AGENT_TOOLS, DEFAULT_ORCHESTRATION, clampGuardrails } = await import('@/lib/agent-runner')
    const { snapshotVersion, snapshotFromRow } = await import('@/lib/agent-versions')
    const { nowExpr } = await import('@/lib/db')
    const rows = await sql`INSERT INTO agents (name, goal, tools, trigger_type, schedule, event_condition, outputs, guardrails, status, sources, learnings, execution, max_subagents, custom_tool_ids, created_by, updated_at)
      VALUES (${name.slice(0, 120)}, ${goal}, ${JSON.stringify(DEFAULT_AGENT_TOOLS)}, ${'manual'}, ${null}, ${null}, ${JSON.stringify([])}, ${JSON.stringify(clampGuardrails(undefined))}, ${'paused'}, ${JSON.stringify(sources)}, ${''}, ${'single'}, ${DEFAULT_ORCHESTRATION.max_subagents}, ${JSON.stringify([])}, ${guardrailCtx?.userId || null}, ${nowExpr()})
      RETURNING *`
    const agent = (rows as Record<string, unknown>[])[0]
    if (agent?.id) await snapshotVersion(String(agent.id), snapshotFromRow(agent), { source: 'human', note: 'Created from Copilot', createdBy: guardrailCtx?.userId }).catch(() => {})
    return {
      created: true,
      agent_id: agent?.id,
      message: `Agent "${name}" created INACTIVE with a manual trigger. Open it under Agents to review and activate it before it will run.`,
    }
  } catch (e) {
    return { error: `Failed to create the agent: ${(e as Error).message}` }
  }
}

// -- Data-source onboarding ------------------------------------
// Drives the panel to help the user connect a NEW data source (database / api /
// file / prism). SECURITY: this collects and transmits NO credentials. It only
// drafts the NON-SECRET connection metadata and returns a {commit:{category,seed}}
// the panel uses to open the real, admin-gated Settings → Data sources add-form
// pre-filled (secret fields blank), where the USER enters the password/key and
// clicks Test + Save. There is no create path here — onboarding a source always
// needs a secret the assistant must never handle.
async function onboardDatasourceTool(
  input: Record<string, unknown>,
  guardrailCtx?: { userId: string; userEmail: string; userRole: string; conversationId?: string },
): Promise<unknown> {
  if ((guardrailCtx?.userRole || 'user') !== 'admin') {
    return { error: 'Onboarding a data source requires an admin role. Ask an administrator, or add it under Settings → Data sources.' }
  }
  const category = String(input.source_type || '').trim().toLowerCase()
  const valid = ['database', 'api', 'file', 'prism']
  if (!valid.includes(category)) return { error: `source_type must be one of: ${valid.join(', ')}.` }
  const label = String(input.label || '').trim()
  if (!label) return { error: 'A data source needs a label (a short name for it).' }

  const str = (k: string) => { const v = input[k]; const s = v === undefined || v === null ? '' : String(v).trim(); return s || undefined }
  const num = (k: string) => { const v = input[k]; const n = Number(v); return v === undefined || v === null || v === '' || Number.isNaN(n) ? undefined : n }
  const bool = (k: string) => (typeof input[k] === 'boolean' ? (input[k] as boolean) : undefined)

  // NON-SECRET seed only. No password / connection_string / key / token / secret
  // is ever read here, so none can reach the model, the transcript, or the panel.
  let seed: Record<string, unknown>
  let draft: Record<string, unknown>
  if (category === 'database') {
    seed = { label, dialect: str('dialect') || 'postgres', environment: str('environment') || 'development', host: str('host'), port: num('port'), database_name: str('database_name'), username: str('username'), schema_name: str('schema_name'), ssl_mode: str('ssl_mode'), read_only: bool('read_only') }
    draft = { type: 'Database', label, engine: seed.dialect, server: [seed.host, seed.port].filter(Boolean).join(':') || '—', database: seed.database_name || '—', username: seed.username || '—' }
  } else if (category === 'api') {
    seed = { label, base_url: str('base_url'), auth_mode: str('auth_mode') }
    draft = { type: 'REST API', label, base_url: seed.base_url || '—', auth: seed.auth_mode || 'choose in the form' }
  } else if (category === 'file') {
    seed = { label, transport: str('transport') || 'sftp', host: str('host'), port: num('port'), share_path: str('share_path'), sub_path: str('sub_path'), username: str('username'), file_types: str('file_types') }
    draft = { type: 'File server', label, transport: seed.transport, server: [seed.host, seed.port].filter(Boolean).join(':') || '—', path: seed.share_path || '—' }
  } else {
    seed = { label, base_url: str('base_url') || str('host') }
    draft = { type: 'Prism', label, base_url: seed.base_url || '—' }
  }
  seed = Object.fromEntries(Object.entries(seed).filter(([, v]) => v !== undefined))

  return {
    __draft: true,
    message: 'This is a DRAFT data-source config — NOTHING is connected yet and NO credentials have been collected. The panel shows a confirm card. Tell the user that "Open form to finish" takes them to the pre-filled Settings → Data sources form where THEY enter the password / API key / token and click Test, then Save — credentials are never sent to the assistant. Do not ask the user for a password or key.',
    draft,
    // The panel's card emits { ui_action:'open_onboard', category, seed }; it does
    // NOT POST anywhere. seed carries non-secret fields only.
    commit: { category, seed },
  }
}

// build_connector — AI-assisted authoring of a live REST API source, driven from
// the Copilot panel. Mirrors onboarding's credential-safe seam: this drafts the
// candidate (endpoints, auth TYPE, record paths) from the user's description +
// any docs URL, using the SAME credential-free `generate` step as the Settings
// API builder. It NEVER collects a key. The panel card saves the candidate as a
// DRAFT (secret-free) via the real admin-gated /api/services endpoint, then opens
// the API builder resumed on that draft, where the USER enters the key, probes
// the live API, refines, and publishes.
// Known secret fields per auth type — pruned from the drafted auth_config so no
// credential can ever be persisted through the panel (defence in depth; `generate`
// does not fill them, but a model could echo one from pasted docs).
const CONNECTOR_SECRET_FIELDS = new Set([
  'token', 'key', 'password', 'client_secret', 'refresh_token',
  'client_key', 'client_key_passphrase',
])
async function buildConnectorTool(
  input: Record<string, unknown>,
  guardrailCtx?: { userId: string; userEmail: string; userRole: string; conversationId?: string },
): Promise<unknown> {
  if ((guardrailCtx?.userRole || 'user') !== 'admin') {
    return { error: 'Building an API connector requires an admin role. Ask an administrator, or use Settings → Data sources → APIs.' }
  }
  const description = String(input.description || '').trim()
  if (!description) return { error: 'Describe the API to connect: base URL, the endpoint(s), what they return, and the auth type.' }
  const docsUrl = String(input.docs_url || '').trim()
  const materials = String(input.materials || '').trim()

  // Fold any URLs in the description plus an explicit docs_url into materials —
  // same credential-free enrichment as /api/api-builder's generate action.
  const urls = Array.from(new Set([...extractUrls(description), ...(docsUrl ? [docsUrl] : [])]))
  let fetchedText = ''
  if (urls.length) { try { fetchedText = (await gatherMaterials(urls)).text } catch { /* docs fetch best-effort */ } }
  const combined = condenseApiMaterials([materials, fetchedText].filter(Boolean).join('\n\n'))

  const r = await generateApiCandidate(description, combined || undefined)
  if (!r.ok || !r.candidate) return { error: r.reason || 'Could not draft the connector from that description.' }

  const cand = r.candidate as {
    service?: Record<string, unknown>
    connections?: Array<Record<string, unknown>>
    missing?: Array<{ field?: string; label?: string; secret?: boolean }>
    message?: string
  }
  const service = { ...(cand.service || {}) }
  // Strip any secret the draft may carry — only non-secret structural auth stays.
  const authConfig: Record<string, unknown> = { ...((service.auth_config as Record<string, unknown>) || {}) }
  for (const k of Object.keys(authConfig)) if (CONNECTOR_SECRET_FIELDS.has(k)) delete authConfig[k]
  service.auth_config = authConfig
  const connections = Array.isArray(cand.connections) ? cand.connections : []

  const endpointLabels = connections.map(c => String(c.label || c.base_path || '')).filter(Boolean)
  const draft = {
    label: service.label || 'API source',
    base_url: service.base_url || '—',
    auth_type: service.auth_type || 'none',
    endpoints: endpointLabels.length ? endpointLabels : ['(none drafted yet — add in the builder)'],
  }

  return {
    __draft: true,
    message: 'This is a DRAFT API connector — NOTHING is connected yet and NO credentials have been collected. The panel shows a confirm card. Tell the user that "Save draft & open builder" saves this non-secret draft and opens the API builder resumed on it, where THEY enter the key, test it against the live API, refine, and publish — credentials are never sent to the assistant. Do not ask the user for a key or token.',
    draft,
    // The panel card POSTs { action:'saveApiSource', service, connections, status:'draft' }
    // to /api/services (admin-gated), then emits { ui_action:'open_connector_builder',
    // service_id }. service.auth_config carries NO secret.
    commit: { service, connections },
  }
}

// -- Web search ------------------------------------------------
// Provider-aware. SEARCH_PROVIDER selects the backend; each provider's key is
// read via getKey so it can be set at runtime in Settings -> API Keys (not just
// .env). Both providers are normalised to the same {title, url, snippet} shape
// the tool caller expects, even though their raw responses differ: Tavily
// returns ranked result snippets; Perplexity (Sonar) returns a synthesised
// answer plus source citations.
type SearchHit = { title: string; url: string; snippet: string }

async function tavilySearch(query: string, apiKey: string): Promise<SearchHit[]> {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: apiKey, query, max_results: 5 }),
    signal: AbortSignal.timeout(toolFetchTimeoutMs()),
  })
  if (!res.ok) throw new Error(`Tavily error ${res.status}`)
  const data = await res.json()
  return (data.results || []).map((r: { title: string; url: string; content: string }) => ({
    title: r.title, url: r.url, snippet: String(r.content || '').slice(0, 400),
  }))
}

async function perplexitySearch(query: string, apiKey: string): Promise<SearchHit[]> {
  // Sonar is an OpenAI-compatible chat endpoint with built-in web grounding;
  // the answer comes back as message content and the sources as citations.
  const res = await fetch('https://api.perplexity.ai/chat/completions', {
    method: 'POST',
    signal: AbortSignal.timeout(toolFetchTimeoutMs()),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: 'sonar',
      messages: [
        { role: 'system', content: 'Answer concisely using current web information.' },
        { role: 'user', content: query },
      ],
    }),
  })
  if (!res.ok) throw new Error(`Perplexity error ${res.status}`)
  const data = await res.json()
  const answer = String(data.choices?.[0]?.message?.content || '').trim()
  // search_results (title+url) is richer than the bare citations array; fall
  // back to citations if only those are present.
  const results: SearchHit[] = Array.isArray(data.search_results)
    ? data.search_results.slice(0, 5).map((r: { title?: string; url: string }) => ({
        title: r.title || r.url, url: r.url, snippet: '',
      }))
    : (data.citations || []).slice(0, 5).map((url: string) => ({ title: url, url, snippet: '' }))
  // Lead with the synthesised answer as the first "hit" so the model gets the
  // grounded summary, then the sources for attribution.
  return [{ title: 'Answer', url: '', snippet: answer.slice(0, 800) }, ...results]
}

async function webSearch(query: string): Promise<SearchHit[]> {
  const provider = ((await getKey('SEARCH_PROVIDER')) || 'tavily').toLowerCase()

  if (provider === 'perplexity') {
    const key = await getKey('PERPLEXITY_API_KEY')
    if (key) return perplexitySearch(query, key)
    return [{ title: 'Search not configured', url: '', snippet: 'Perplexity is selected as the search provider but no PERPLEXITY_API_KEY is set. Add one in Settings → API Keys, or switch the provider to Tavily.' }]
  }

  // Default: Tavily
  const key = await getKey('TAVILY_API_KEY')
  if (key) return tavilySearch(query, key)
  return [{ title: 'Search not configured', url: '', snippet: 'No web search key is set. Add a Tavily or Perplexity key in Settings → API Keys.' }]
}

// -- DB helpers ------------------------------------------------
function getSslConfig(conn: Record<string, unknown>) {
  const mode = conn.ssl_mode as string
  if (mode === 'disable') return false
  if (mode === 'verify-full') return { rejectUnauthorized: true, ca: (conn.ssl_ca as string) || undefined }
  return { rejectUnauthorized: false }
}

function decryptConnStr(conn: Record<string, unknown>): string | null {
  return conn.connection_string ? decrypt(conn.connection_string as string) : null
}

// -- Fix #2: Postgres pool with cleanup on delete --------------
const pgPools = new Map<string, { pool: Pool; lastUsed: number }>()

// Evict pools for connections that no longer exist (run every 10 min)
setInterval(() => {
  const now = Date.now()
  for (const [id, entry] of pgPools.entries()) {
    if (now - entry.lastUsed > 10 * 60 * 1000) {
      entry.pool.end().catch(() => {})
      pgPools.delete(id)
    }
  }
}, 10 * 60 * 1000)

/**
 * InfluxQL JSON → rows. A GROUP BY returns ONE SERIES PER GROUP (tags in series.tags), and a
 * multi-statement query returns several results. Only the first series used to be read, so
 * "GROUP BY machine" silently came back as one machine's numbers with no machine column.
 */
export function parseInfluxQlResult(json: unknown): { rows: Record<string, unknown>[]; rowCount: number; fields: string[] } {
  const rows: Record<string, unknown>[] = []
  const fieldSet = new Set<string>()
  const results = ((json as { results?: Array<{ series?: Array<{ name?: string; tags?: Record<string, string>; columns?: string[]; values?: unknown[][] }>; error?: string }> })?.results) || []
  const err = results.find(r => r?.error)?.error
  if (err) throw new Error(`InfluxDB query error: ${String(err).slice(0, 200)}`)
  const multiMeasure = new Set(results.flatMap(r => (r.series || []).map(x => x.name))).size > 1
  for (const r of results) for (const sr of r.series || []) {
    const cols = sr.columns || []
    for (const v of sr.values || []) {
      const row: Record<string, unknown> = {}
      if (multiMeasure && sr.name) row.measurement = sr.name
      for (const [k, tv] of Object.entries(sr.tags || {})) row[k] = tv
      cols.forEach((c, i) => { row[c] = v[i] })
      for (const k of Object.keys(row)) fieldSet.add(k)
      rows.push(row)
    }
  }
  return { rows, rowCount: rows.length, fields: [...fieldSet] }
}

// -- MSSQL and MongoDB: one long-lived pool/client per connection ----------------
// mssql.connect() returns the driver's single GLOBAL pool; closing it after each query
// tore it down under any query running in parallel (sub-agents, parallel tool calls),
// which showed up as connect timeouts that "worked on retry". Mongo opened a fresh
// client per query. Both are now cached per connection (keyed with the settings, so an
// edited connection gets a new pool) and evicted when idle.
type PoolEntry<T> = { client: T; lastUsed: number; close: () => Promise<unknown> }
const mssqlPools = new Map<string, Promise<PoolEntry<import('mssql').ConnectionPool>>>()
const mongoClients = new Map<string, Promise<PoolEntry<import('mongodb').MongoClient>>>()
const poolKey = (id: string, conn: Record<string, unknown>) =>
  `${id}|${conn.host ?? ''}|${conn.port ?? ''}|${conn.database_name ?? ''}|${conn.username ?? ''}|${String(conn.password_enc ?? '').slice(-16)}|${String(conn.connection_string ?? '').slice(-16)}`
async function cachedPool<T>(map: Map<string, Promise<PoolEntry<T>>>, key: string, make: () => Promise<PoolEntry<T>>): Promise<T> {
  let p = map.get(key)
  if (!p) { p = make(); map.set(key, p); p.catch(() => map.delete(key)) }
  const e = await p
  e.lastUsed = Date.now()
  return e.client
}
async function dropPool<T>(map: Map<string, Promise<PoolEntry<T>>>, key: string) {
  const p = map.get(key); map.delete(key)
  try { await (await p)?.close() } catch { /* already gone */ }
}
setInterval(() => {
  const now = Date.now()
  for (const m of [mssqlPools, mongoClients] as Array<Map<string, Promise<PoolEntry<unknown>>>>) {
    for (const [k, p] of m.entries()) p.then(e => { if (now - e.lastUsed > 10 * 60 * 1000) { m.delete(k); e.close().catch(() => {}) } }).catch(() => m.delete(k))
  }
}, 10 * 60 * 1000).unref?.()

// -- Fix #3: MySQL connection pool ----------------------------
const mysqlPools = new Map<string, MysqlPool>()

async function getMysqlPool(connectionId: string, conn: Record<string, unknown>): Promise<MysqlPool> {
  if (mysqlPools.has(connectionId)) return mysqlPools.get(connectionId)!
  const mysql = await import('mysql2/promise')

  // Fix #4: MySQL SSL -- pass ssl config regardless of how connection is specified
  const sslMode = conn.ssl_mode as string
  const sslConfig = sslMode === 'disable' ? false
    : sslMode === 'verify-full' ? { rejectUnauthorized: true, ca: (conn.ssl_ca as string) || undefined }
    : { rejectUnauthorized: false }

  const pool = mysql.createPool({
    uri: decryptConnStr(conn) || undefined,
    host: decryptConnStr(conn) ? undefined : conn.host as string,
    port: decryptConnStr(conn) ? undefined : (conn.port as number) || 3306,
    database: decryptConnStr(conn) ? undefined : conn.database_name as string,
    user: decryptConnStr(conn) ? undefined : conn.username as string,
    password: decryptConnStr(conn) ? undefined : decrypt(conn.password_enc as string || ''),
    ssl: sslConfig as object,
    connectionLimit: (conn.pool_max as number) || 5,
    connectTimeout: (conn.connect_timeout_ms as number) || 5000,
    waitForConnections: true,
  })
  mysqlPools.set(connectionId, pool)
  return pool
}

// -- Database query -- dialect-aware ---------------------------
// -- MCP query helper --------------------------------------------------------
// Sends a JSON-RPC 2.0 tools/call request to an MCP-compatible server.
// Tries tool name 'query' first (postgres-mcp, pg-mcp, MCP Toolbox),
// falls back to 'run_sql' (Neon) if the server returns method-not-found.
async function queryViaMcp(endpoint: string, token: string | undefined, sql: string, database?: string): Promise<unknown> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' }
  if (token) headers['Authorization'] = `Bearer ${token}`

  // Build args -- omit database key if not set (some servers reject unknown args)
  const args: Record<string, string> = { sql }
  if (database) args.database = database

  async function callTool(toolName: string) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: toolName, arguments: args }, id: 1 }),
      signal: AbortSignal.timeout(30000),
    })
    if (!res.ok) throw new Error(`MCP server returned HTTP ${res.status}`)
    return res.json()
  }

  // Try 'query' first, fall back to 'run_sql' on method-not-found (-32601)
  let body = await callTool('query')
  if (body.error?.code === -32601 || body.error?.message?.includes('not found')) {
    body = await callTool('run_sql')
  }
  if (body.error) throw new Error(`MCP error: ${body.error.message || JSON.stringify(body.error)}`)

  // Normalise result to {rows, rowCount, fields}
  const result = body.result
  if (!result) throw new Error('MCP server returned no result')

  // Standard MCP: result.content is an array of content blocks
  if (result.content) {
    const textBlock = (result.content as Array<{ type: string; text?: string }>).find(c => c.type === 'text')
    if (textBlock?.text) {
      try {
        const parsed = JSON.parse(textBlock.text)
        if (Array.isArray(parsed)) return { rows: parsed, rowCount: parsed.length, fields: parsed[0] ? Object.keys(parsed[0]) : [], via: 'mcp' }
        if (parsed.rows) return { ...parsed, via: 'mcp' }
        if (parsed.results) return { rows: parsed.results, rowCount: parsed.results.length, fields: parsed.results[0] ? Object.keys(parsed.results[0]) : [], via: 'mcp' }
        return { result: parsed, via: 'mcp' }
      } catch { return { result: textBlock.text, via: 'mcp' } }
    }
  }
  // Some servers return rows directly in result
  if (Array.isArray(result)) return { rows: result, rowCount: result.length, fields: result[0] ? Object.keys(result[0]) : [], via: 'mcp' }
  if (result.rows) return { ...result, via: 'mcp' }
  return { result, via: 'mcp' }
}


// -- Generic MCP connection executor -----------------------------------------
// Calls an arbitrary tool on a registered MCP connection (from the
// mcp_connections table). Unlike queryViaMcp above (which is SQL-over-MCP for
// database dialects), this is transport for ANY MCP server: the AI supplies a
// tool name and arguments, we call tools/call, and normalise the result.
// MCP transport clients live in lib/mcp-client.ts; policy + call gateway in lib/mcp-gateway.ts.

// -- Generic MCP connection executor -----------------------------------------
async function queryMcpConnection(connectionId: string, toolName: string, args: Record<string, unknown>, ctx?: { userId?: string; userEmail?: string; userRole?: string; conversationId?: string }): Promise<unknown> {
  // Every MCP call goes through the gateway: tool policy, write/OT blocking, kill switch,
  // read-only mode, drift checks, rate limits, audit, session reuse and large-result handling.
  const { callMcpTool } = await import('./mcp-gateway')
  return callMcpTool(connectionId, toolName, args || {}, ctx)
}

async function listMcpConnectionTools(endpoint: string, token?: string, transport: McpTransport = 'http'): Promise<Array<{ name: string; description?: string; input_schema?: unknown }>> {
  let client: McpClient | undefined
  try {
    client = await mcpConnect(endpoint, token, 10000, transport)
    const body = await client.rpc('tools/list', {}, false, 10000)
    const tools = ((body?.result as { tools?: Array<{ name: string; description?: string; inputSchema?: unknown }> })?.tools) || []
    return tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))
  } catch { return [] }
  finally { client?.close() }
}

export async function getMcpTools(connectionId: string, _endpoint: string): Promise<Array<{ name: string; description?: string; input_schema?: unknown; needs_approval?: boolean }>> {
  // Only tools an administrator approved are returned (blocked and OT-write tools are hidden),
  // with sanitised descriptions — this list is placed in the model's system prompt.
  try {
    const { listToolsForPrompt } = await import('./mcp-gateway')
    const r = await listToolsForPrompt(connectionId)
    return r.tools.map(t => ({ name: t.name, description: t.description, needs_approval: t.needs_approval }))
  } catch { return [] }
}

export async function testMcpEndpoint(endpoint: string, token?: string, transport: McpTransport = 'http'): Promise<{ ok: boolean; tools?: string[]; error?: string }> {
  let client: McpClient | undefined
  try {
    // Do the handshake directly (not via listMcpConnectionTools, which swallows
    // errors into []) so a 401/404/405/timeout surfaces as a real failure rather
    // than a misleading "ok, no tools".
    client = await mcpConnect(endpoint, token, 12000, transport)
    const body = await client.rpc('tools/list', {}, false, 12000)
    const tools = ((body?.result as { tools?: Array<{ name: string }> })?.tools) || []
    return { ok: true, tools: tools.map(t => t.name) }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  } finally { client?.close() }
}

// Truncate individual cell values that are excessively long (e.g. CLOB columns,
// base64 blobs, HTML bodies) to prevent single rows from blowing out context.
const MAX_CELL_CHARS = 500
const MAX_RESULT_ROWS = 200

function sanitiseRows(rows: Record<string, unknown>[], maxRows: number = MAX_RESULT_ROWS): Record<string, unknown>[] {
  if (!rows.length) return rows
  return rows.slice(0, maxRows).map(row => {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(row)) {
      if (typeof v === 'string' && v.length > MAX_CELL_CHARS) {
        out[k] = v.slice(0, MAX_CELL_CHARS) + `…[${v.length - MAX_CELL_CHARS} chars truncated]`
      } else {
        out[k] = v
      }
    }
    return out
  })
}

/**
 * Every engine, one contract: at most maxRows rows, and truncated:true (→ incomplete_result) when
 * the source had more. Engines that can't wrap the query in a LIMIT (Influx, ES|QL, raw GETs)
 * used to return everything or a silent first page; the cap and flag are enforced here.
 */
export async function queryDatabase(connectionId: string, queryInput: string, opts: { maxRows?: number } = {}) {
  // Configurable per source (Settings → Data sources → Limits, or the connection's own override).
  const { getLimitsForDb } = await import('./source-limits')
  const limits = await getLimitsForDb(connectionId)
  const cap = Math.max(1, opts.maxRows ?? limits.chat_rows)
  // Every engine takes a slot: at most queries_per_source queries on one source at a time, shared by
  // chat, agents, digests, dashboards and Describe (used to pace only SQL Server/Fabric and APIs).
  const release = await dbSourceSlots.acquire(`db:${String(connectionId)}`, limits.queries_per_source)
  let r: { rows?: Record<string, unknown>[]; rowCount?: number; fields?: string[]; truncated?: boolean; total?: number }
  try { r = await queryDatabaseEngine(connectionId, queryInput, { ...opts, maxRows: cap }, limits) as typeof r } finally { release() }
  if (r && Array.isArray(r.rows) && r.rows.length > cap) {
    return { ...r, rows: r.rows.slice(0, cap), rowCount: cap, truncated: true }
  }
  return r
}

async function queryDatabaseEngine(connectionId: string, queryInput: string, opts: { maxRows?: number } = {}, limits?: import('./source-limits').Limits) {
  // Row ceiling for the wrap. Default 200 (chat); dashboards pass a higher value so
  // multi-point charts aren't silently clipped. We fetch cap+1 to DETECT truncation
  // (more rows existed at the source) and report it, instead of capping invisibly.
  const cap = Math.max(1, opts.maxRows ?? 200)
  const fetchN = cap + 1
  // Bug 4.6: strip trailing semicolons (and any whitespace after them) so they
  // don't break the `SELECT * FROM (${q}) _q LIMIT N` wrap below.
  const trimmed = queryInput.trim().replace(/;+\s*$/, '')
  if (!trimmed) throw new Error('SQL query is empty. Please provide a valid SELECT statement.')
  // Slice to the cap and flag whether the source had more rows than we kept.
  const capResult = (raw: Record<string, unknown>[], fields: string[]) => {
    const truncated = raw.length > cap
    const rows = truncated ? raw.slice(0, cap) : raw
    return { rows, rowCount: rows.length, fields, truncated }
  }
  const db = getDb()
  const rows = await db`SELECT * FROM db_connections WHERE id=${connectionId}`
  if (!rows.length) throw new Error(`Database connection "${connectionId}" not found. Check Settings → Databases.`)

  const conn = { ...(rows[0] as Record<string, unknown>) }
  // The connection's own timeout wins; otherwise the configured one (every engine reads conn.query_timeout_ms).
  if (limits) conn.query_timeout_ms = (await import('./source-limits')).effectiveQueryTimeoutMs(conn, limits)
  if (limits) conn.entra_connect_timeout_ms = limits.entra_connect_timeout_s * 1000
  const dialect = (conn.dialect as string) || 'postgres'
  const upper = trimmed.toUpperCase()

  // SQL safety guard -- dialect-aware whitelist for read-only commands
  if (dialect !== 'mongodb' && dialect !== 'elasticsearch') {
    const baseAllowed = ['SELECT', 'WITH', 'EXPLAIN']
    const dialectExtras: Record<string, string[]> = {
      influxdb:  ['SHOW'],
      mysql:     ['SHOW', 'DESCRIBE', 'DESC'],
      mssql:     ['SHOW', 'DESCRIBE'],
      clickhouse:['SHOW', 'DESCRIBE', 'DESC'],
      sqlite:    ['PRAGMA'],
      postgres:  [],
      redshift:  [],
      bigquery:  [],
      snowflake: [],
      databricks:['SHOW', 'DESCRIBE', 'DESC'],
    }
    const allowed = [...baseAllowed, ...(dialectExtras[dialect] || [])]
    const ok = allowed.some(v => upper.startsWith(v))
    if (!ok) {
      throw new Error(`Only ${allowed.join(' / ')} queries are allowed for ${dialect}.`)
    }
    if (conn.read_only && (upper.includes('INSERT') || upper.includes('UPDATE') || upper.includes('DELETE'))) {
      throw new Error('This connection is read-only.')
    }
    // Defence in depth: a SELECT that passes the start-of-statement allowlist can still
    // reach the network/filesystem via ClickHouse table functions (url/s3/file/remote/…)
    // or MySQL INTO OUTFILE. Block those constructs (the authoritative control is a
    // locked-down DB user; see docs/CLICKHOUSE_HARDENING).
    assertNoDangerousSql(trimmed, dialect)
  }

  // -- MCP connector (Postgres / MySQL / SQL Server) -----------
  // If the connection has an mcp_endpoint configured, route through it.
  // Supports: Neon remote MCP, postgres-mcp, pg-mcp, Google MCP Toolbox,
  //           any server that implements the MCP tools/call JSON-RPC protocol.
  if (conn.mcp_endpoint && (dialect === 'postgres' || dialect === 'mysql' || dialect === 'mssql')) {
    return queryViaMcp(
      conn.mcp_endpoint as string,
      conn.mcp_token as string | undefined,
      trimmed,
      conn.database_name as string | undefined,
    )
  }

  // -- PostgreSQL ----------------------------------------------
  if (dialect === 'postgres' || dialect === 'redshift') {
    let entry = pgPools.get(connectionId)
    if (!entry) {
      const connStr = decryptConnStr(conn) ||
        `postgresql://${conn.username}:${decrypt(conn.password_enc as string)}@${conn.host}:${conn.port}/${conn.database_name}`
      const pool = new Pool({
        connectionString: connStr,
        max: (conn.pool_max as number) || 5,
        connectionTimeoutMillis: (conn.connect_timeout_ms as number) || 5000,
        statement_timeout: (conn.query_timeout_ms as number) || 30000,
        ssl: getSslConfig(conn),
      })
      entry = { pool, lastUsed: Date.now() }
      pgPools.set(connectionId, entry)
    }
    entry.lastUsed = Date.now()
    const result = await entry.pool.query(`SELECT * FROM (${trimmed}) _q LIMIT ${fetchN}`)
    return capResult(sanitiseRows(result.rows, fetchN), result.fields.map(f => f.name))
  }

  // -- MySQL ----------------------------------------------------
  if (dialect === 'mysql') {
    const pool = await getMysqlPool(connectionId, conn)
    const [results, fields] = await pool.execute(`SELECT * FROM (${trimmed}) _q LIMIT ${fetchN}`)
    return capResult(
      sanitiseRows(results as Record<string,unknown>[], fetchN),
      (fields as Array<{ name: string }>).map(f => f.name),
    )
  }

  // -- SQL Server family (SQL Server / Azure SQL / Synapse / Fabric) ----------
  if (dialect === 'mssql') {
    const mssql = await import('mssql')
    const config = buildMssqlConfig(conn)
    // Row cap as T-SQL TOP (no LIMIT): placed after SELECT [DISTINCT], and a query's own TOP is kept.
    const mssqlQuery = mssqlTop(trimmed, fetchN)
    const key = poolKey(connectionId, conn)
    const entra = conn.auth_mode === 'entra_sp'
    // Concurrency is paced in queryDatabase (queries_per_source), for this and every other engine.
    {
      let pool
      try {
        pool = await cachedPool(mssqlPools, key, async () => {
          const p = decryptConnStr(conn) ? new mssql.ConnectionPool(decryptConnStr(conn)!) : new mssql.ConnectionPool(config as any)
          await p.connect()
          return { client: p, lastUsed: Date.now(), close: () => p.close() }
        })
      } catch (e) { throw entra ? explainEntraSqlError(e, conn) : e }
      try {
        const result = await pool.request().query(mssqlQuery)
        return capResult(result.recordset as Record<string, unknown>[], Object.keys((result.recordset[0] as object) || {}))
      } catch (e) {
        // A broken pool (server restarted, network blip) is dropped so the next call reconnects.
        if (!pool.connected) await dropPool(mssqlPools, key)
        throw entra ? explainEntraSqlError(e, conn) : e
      }
    }
  }

  // -- SQLite ---------------------------------------------------
  if (dialect === 'sqlite') {
    const Database = (await import('better-sqlite3')).default
    const rawPath = (decryptConnStr(conn) || conn.database_name) as string
    const isSandbox = rawPath === '__sandbox__'

    const db2 = isSandbox
      ? (() => {
          const d = new Database(':memory:')
          d.exec(`
            CREATE TABLE machines(id INTEGER PRIMARY KEY, name TEXT, type TEXT, line TEXT, status TEXT);
            CREATE TABLE production_logs(id INTEGER PRIMARY KEY, machine_id INTEGER, shift_date TEXT, shift TEXT, units_produced INTEGER, units_target INTEGER, cycle_time_s REAL, oee_pct REAL);
            CREATE TABLE downtime_events(id INTEGER PRIMARY KEY, machine_id INTEGER, started_at TEXT, duration_min INTEGER, reason TEXT, category TEXT);
            CREATE TABLE quality_checks(id INTEGER PRIMARY KEY, machine_id INTEGER, check_date TEXT, defect_rate_pct REAL, inspector TEXT);

            INSERT INTO machines VALUES(1,'CNC-01','CNC','Line A','active'),(2,'CNC-02','CNC','Line A','active'),(3,'LATHE-01','Lathe','Line B','active'),(4,'PRESS-01','Press','Line B','maintenance'),(5,'MILL-01','Milling','Line C','active');
          `)
          // Deterministic demo data spanning the last SANDBOX_DAYS days ending TODAY,
          // so time windows (Today / 7d / 30d / custom) genuinely apply and trends
          // have one point per day. Each day uses the SAME fixed profile, so totals
          // are trivially checkable: N days in the window → N × the per-day value.
          const SANDBOX_DAYS = 14
          const prod: Array<[number, string, number, number, number, number]> = [
            [1, 'Shift 1', 58, 64, 36.4, 82.1], [1, 'Shift 2', 48, 64, 41.1, 71.2], [1, 'Shift 3', 36, 48, 37.2, 81.9],
            [2, 'Shift 1', 61, 64, 35.1, 88.4], [2, 'Shift 2', 59, 64, 36.0, 85.2], [2, 'Shift 3', 44, 48, 37.5, 84.1],
            [3, 'Shift 1', 42, 48, 52.1, 79.4], [3, 'Shift 2', 38, 48, 57.3, 71.8], [3, 'Shift 3', 31, 40, 54.2, 72.1],
            [5, 'Shift 1', 78, 80, 28.4, 91.2], [5, 'Shift 2', 74, 80, 29.1, 88.6], [5, 'Shift 3', 60, 64, 30.2, 87.4],
          ]
          const down: Array<[number, string, number, string, string]> = [
            [1, '09:14', 42, 'Tool change', 'Planned'], [1, '14:30', 28, 'Material shortage', 'Unplanned'],
            [2, '10:00', 15, 'Preventive maintenance', 'Planned'],
            [3, '08:45', 35, 'Conveyor jam', 'Unplanned'], [3, '15:20', 20, 'Tool breakage', 'Unplanned'],
            [4, '07:00', 480, 'Scheduled maintenance', 'Planned'],
          ]
          const qual: Array<[number, number, string]> = [
            [1, 1.8, 'Ravi Kumar'], [2, 0.9, 'Ravi Kumar'], [3, 2.4, 'Priya Singh'], [5, 0.6, 'Priya Singh'],
          ]
          const insP = d.prepare('INSERT INTO production_logs(machine_id,shift_date,shift,units_produced,units_target,cycle_time_s,oee_pct) VALUES (?,?,?,?,?,?,?)')
          const insD = d.prepare('INSERT INTO downtime_events(machine_id,started_at,duration_min,reason,category) VALUES (?,?,?,?,?)')
          const insQ = d.prepare('INSERT INTO quality_checks(machine_id,check_date,defect_rate_pct,inspector) VALUES (?,?,?,?)')
          const pad = (n: number) => String(n).padStart(2, '0')
          const now = new Date()
          for (let off = SANDBOX_DAYS - 1; off >= 0; off--) {
            const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - off)
            const ds = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`
            for (const [mid, sh, u, t, c, o] of prod) insP.run(mid, ds, sh, u, t, c, o)
            for (const [mid, hm, dur, rsn, cat] of down) insD.run(mid, `${ds} ${hm}`, dur, rsn, cat)
            for (const [mid, dr, insp] of qual) insQ.run(mid, ds, dr, insp)
          }
          return d
        })()
      : new Database(rawPath, { readonly: true })

    try {
      // Wrap SELECT/WITH in a bounded subquery so SQLite (previously uncapped) obeys
      // the same row ceiling as the server dialects. PRAGMA/EXPLAIN can't be wrapped,
      // so run those as-is (they return few rows anyway).
      const wrappable = upper.startsWith('SELECT') || upper.startsWith('WITH')
      const stmt = db2.prepare(wrappable ? `SELECT * FROM (${trimmed}) _q LIMIT ${fetchN}` : trimmed)
      const results = sanitiseRows(stmt.all() as Record<string,unknown>[], fetchN)
      const fields = results.length > 0 ? Object.keys(results[0]) : []
      return wrappable ? capResult(results, fields) : { rows: results, rowCount: results.length, fields, truncated: false }
    } finally {
      db2.close()
    }
  }

  // -- MongoDB --------------------------------------------------
  if (dialect === 'mongodb') {
    const { MongoClient } = await import('mongodb')
    const connStr = decryptConnStr(conn) ||
      `mongodb://${conn.username}:${decrypt((conn.password_enc as string) || '')}@${conn.host}:${conn.port}/${conn.database_name}`

    let query: Record<string, unknown>
    try { query = JSON.parse(trimmed) } catch {
      throw new Error('MongoDB queries must be JSON: {"collection":"name","filter":{},"limit":20}')
    }
    if (!query.collection) throw new Error('MongoDB query must include "collection" field.')

    const key = poolKey(connectionId, conn)
    const client = await cachedPool(mongoClients, key, async () => {
      const c = new MongoClient(connStr, { serverSelectionTimeoutMS: (conn.connect_timeout_ms as number) || 5000 })
      await c.connect()
      return { client: c, lastUsed: Date.now(), close: () => c.close() }
    })
    try {
      const db2 = client.db(conn.database_name as string)
      const col = db2.collection(query.collection as string)
      const cursor = col.find((query.filter as object) || {})
      if (query.sort) cursor.sort(query.sort as Record<string, 1 | -1>)
      if (query.projection) cursor.project(query.projection as object)
      const limit = Math.min((query.limit as number) || 20, cap)
      cursor.limit(limit + 1)   // one extra row tells us whether more exist
      const rawResults = await cursor.toArray()
      const more = rawResults.length > limit
      const results = sanitiseRows(rawResults.slice(0, limit) as Record<string,unknown>[], fetchN)
      const fields = results.length > 0 ? Object.keys(results[0]) : []
      return { rows: results, rowCount: results.length, fields, ...(more ? { truncated: true } : {}) }
    } catch (e) {
      // Topology/network errors: drop the cached client so the next call reconnects cleanly.
      if (/topology|server selection|network|closed/i.test(e instanceof Error ? e.message : String(e))) await dropPool(mongoClients, key)
      throw e
    }
  }

  // -- ClickHouse ----------------------------------------------
  if (dialect === 'clickhouse') {
    // ClickHouse exposes a plain HTTP API -- no driver needed
    const protocol = (conn.ssl_mode as string) === 'disable' ? 'http' : 'https'
    const base = decryptConnStr(conn) || `${protocol}://${conn.host}:${conn.port || 8123}`
    const url = new URL('/', base)
    url.searchParams.set('query', trimmed)
    url.searchParams.set('default_format', 'JSONEachRow')
    // Stop at cap+1 rows (break, don't throw) so the wrapper can flag truncation.
    url.searchParams.set('max_result_rows', String(fetchN))
    url.searchParams.set('result_overflow_mode', 'break')
    if (conn.database_name) url.searchParams.set('database', conn.database_name as string)

    const headers: Record<string, string> = { 'Accept': 'application/json' }
    if (conn.username) {
      headers['Authorization'] = 'Basic ' + Buffer.from(`${conn.username}:${decrypt((conn.password_enc as string) || '')}`).toString('base64')
    }

    const res = await fetch(url.toString(), {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout((conn.query_timeout_ms as number) || 30000),
    })

    if (!res.ok) {
      const err = await res.text()
      throw new Error(`ClickHouse error ${res.status}: ${err.slice(0, 200)}`)
    }

    const text = await res.text()
    const lines = text.trim().split('\n').filter(Boolean)
    const rows = lines.map(l => JSON.parse(l))
    const fields = rows.length > 0 ? Object.keys(rows[0]) : []
    return { rows, rowCount: rows.length, fields }
  }

  // -- InfluxDB -------------------------------------------------
  if (dialect === 'influxdb') {
    // Supports both InfluxDB v1 (InfluxQL) and v2 (Flux)
    // Detect version by query format: Flux queries start with 'from(' or 'import'
    const isFlux = trimmed.startsWith('from(') || trimmed.startsWith('import ')
    const protocol = (conn.ssl_mode as string) === 'disable' ? 'http' : 'https'
    const base = decryptConnStr(conn) || `${protocol}://${conn.host}:${conn.port || 8086}`
    const token = decrypt((conn.password_enc as string) || '')

    if (isFlux) {
      // InfluxDB v2 -- Flux query via POST /api/v2/query
      const url = new URL('/api/v2/query', base)
      if (conn.database_name) url.searchParams.set('org', conn.database_name as string)

      const res = await fetch(url.toString(), {
        method: 'POST',
        headers: {
          'Authorization': `Token ${token}`,
          'Content-Type': 'application/vnd.flux',
          'Accept': 'application/csv',
        },
        body: trimmed,
        signal: AbortSignal.timeout((conn.query_timeout_ms as number) || 30000),
      })
      if (!res.ok) throw new Error(`InfluxDB v2 error ${res.status}: ${(await res.text()).slice(0, 200)}`)

      // Parse annotated CSV -- skip # comment lines
      const csv = await res.text()
      // Annotated CSV holds one table per group, each starting with its own header line (often
      // after a blank line). Reading only the first header treated later headers as data and
      // mislabelled every later table's columns.
      const lines = csv.split(/\r?\n/).filter(l => !l.startsWith('#'))
      const rows: Record<string, string>[] = []
      let headers: string[] | null = null
      for (const line of lines) {
        if (!line.trim()) { headers = null; continue }
        const vals = line.split(',')
        if (!headers || (vals.includes('_value') && vals.includes('result')) || (vals[1]?.trim() === 'result' && vals[2]?.trim() === 'table')) { headers = vals.map(h => h.trim()); continue }
        const row: Record<string, string> = {}
        headers.forEach((h, i) => { if (h && h !== 'result' && h !== 'table') row[h] = vals[i]?.trim() || '' })
        if (Object.keys(row).length) rows.push(row)
      }
      if (!rows.length) return { rows: [], rowCount: 0, fields: [] }
      const fields = rows.length > 0 ? Object.keys(rows[0]) : []
      return { rows, rowCount: rows.length, fields }
    } else {
      // InfluxDB v1 -- InfluxQL via GET /query
      const url = new URL('/query', base)
      url.searchParams.set('db', (conn.database_name as string) || 'default')
      url.searchParams.set('q', trimmed)
      url.searchParams.set('epoch', 'ms')

      const authHeader = conn.username
        ? 'Basic ' + Buffer.from(`${conn.username}:${token}`).toString('base64')
        : token ? `Token ${token}` : ''

      const res = await fetch(url.toString(), {
        headers: { ...(authHeader ? { 'Authorization': authHeader } : {}), 'Accept': 'application/json' },
        signal: AbortSignal.timeout((conn.query_timeout_ms as number) || 30000),
      })
      if (!res.ok) throw new Error(`InfluxDB error ${res.status}: ${(await res.text()).slice(0, 200)}`)

      const json = await res.json()
      return parseInfluxQlResult(json)
    }
  }


  // -- Elasticsearch -------------------------------------------
  if (dialect === 'elasticsearch') {
    const protocol = (conn.ssl_mode as string) === 'disable' ? 'http' : 'https'
    const base = decryptConnStr(conn) || `${protocol}://${conn.host}:${conn.port || 9200}`

    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Accept': 'application/json' }

    // Auth: API key (sentinel: username === '__apikey__') or Basic
    if (conn.username === '__apikey__') {
      headers['Authorization'] = `ApiKey ${decrypt((conn.password_enc as string) || '')}`
    } else if (conn.username) {
      headers['Authorization'] = 'Basic ' + Buffer.from(`${conn.username}:${decrypt((conn.password_enc as string) || '')}`).toString('base64')
    }

    // GET requests: schema/index discovery
    // Claude uses these before querying:
    //   GET /_cat/indices?format=json       -> list all indices
    //   GET /{index}/_mapping               -> field structure
    //   GET /_cluster/health                -> cluster status
    if (trimmed.toUpperCase().startsWith('GET ')) {
      const path = trimmed.slice(4).trim()
      const res = await fetch(`${base}${path.startsWith('/') ? '' : '/'}${path}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout((conn.query_timeout_ms as number) || 30000),
      })
      if (!res.ok) {
        const err = await res.text()
        throw new Error(`Elasticsearch error ${res.status}: ${err.slice(0, 200)}`)
      }
      const data = await res.json()
      const rows = Array.isArray(data) ? data : [data]
      return { rows, rowCount: rows.length, fields: rows.length > 0 ? Object.keys(rows[0]) : [] }
    }

    // Query DSL: JSON body posted to /{index}/_search
    let queryBody: Record<string, unknown>
    try {
      queryBody = JSON.parse(trimmed)
    } catch {
      throw new Error('Elasticsearch queries must be JSON Query DSL, e.g. {"query":{"match_all":{}}} or start with GET for discovery.')
    }

    const index = (conn.database_name as string) || '_all'
    const searchUrl = `${base}/${index}/_search`

    const res = await fetch(searchUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ size: Math.min(fetchN, 10_000), track_total_hits: true, ...queryBody }),
      signal: AbortSignal.timeout((conn.query_timeout_ms as number) || 30000),
    })

    if (!res.ok) {
      const err = await res.text()
      throw new Error(`Elasticsearch error ${res.status}: ${err.slice(0, 200)}`)
    }

    const data = await res.json()

    if (data.error) {
      throw new Error(`Elasticsearch query error: ${data.error.reason || JSON.stringify(data.error).slice(0, 200)}`)
    }

    // Aggregations: return directly without hits
    if (data.aggregations) {
      const rows = [{ aggregations: data.aggregations, took_ms: data.took, total: data.hits?.total?.value }]
      return { rows, rowCount: 1, fields: ['aggregations', 'took_ms', 'total'] }
    }

    const hits = (data.hits?.hits || []).map((h: Record<string, unknown>) => ({
      _id: h._id,
      _score: h._score,
      ...(h._source as object),
    }))
    const fields = hits.length > 0 ? Object.keys(hits[0]) : []
    // rowCount is what was returned; total is what matched. More matched than returned → partial.
    const totalHits = Number(data.hits?.total?.value ?? hits.length)
    return { rows: hits, rowCount: hits.length, total: totalHits, fields, ...(totalHits > hits.length ? { truncated: true } : {}) }
  }

  // -- BigQuery -------------------------------------------------
  if (dialect === 'bigquery') {
    const { bigQueryQuery } = await import('./bigquery')
    const { rows, fields } = await bigQueryQuery(conn, trimmed, fetchN)
    return capResult(rows, fields)
  }

  // -- Snowflake ------------------------------------------------
  if (dialect === 'snowflake') {
    const { snowflakeQuery } = await import('./snowflake')
    const { rows, fields } = await snowflakeQuery(conn, trimmed, fetchN)
    return capResult(rows, fields)
  }

  // -- Databricks -----------------------------------------------
  if (dialect === 'databricks') {
    const { databricksQuery } = await import('./databricks')
    const { rows, fields } = await databricksQuery(conn, trimmed, fetchN)
    return capResult(rows, fields)
  }

  throw new Error(`Unsupported dialect: ${dialect}. Supported: postgres, redshift, mysql, mssql, sqlite, mongodb, clickhouse, influxdb, elasticsearch, bigquery, snowflake, databricks.`)
}

// -- Statistical Analysis ------------------------------------
async function runStatisticalAnalysis(
  analysisType: string,
  data: unknown[],
  params?: Record<string, unknown>
): Promise<Record<string, unknown>> {
  // Enforce the admin disable-list at EXECUTION, not just in the prompt. The
  // prompt filter (formatAnalyticsForPrompt) hides disabled analyses from the
  // model, but that's advisory — a prompt-injected or mistaken call could still
  // invoke one. This makes the gate authoritative, matching how MCP connections
  // check `enabled`. Stored plaintext JSON in kv_settings.DISABLED_ANALYSES.
  try {
    const db = getDb()
    const rows = await db`SELECT value_enc FROM kv_settings WHERE key = 'DISABLED_ANALYSES'`
    if (rows.length) {
      // The SQLite driver auto-parses JSON columns, so value_enc may already be
      // an array; handle both that and the raw-string case.
      const raw = (rows[0] as { value_enc: unknown }).value_enc
      const disabled: string[] = Array.isArray(raw)
        ? raw as string[]
        : (typeof raw === 'string' ? (JSON.parse(raw) as string[]) : [])
      if (Array.isArray(disabled) && disabled.includes(analysisType)) {
        throw new Error(`Analysis "${analysisType}" is disabled by the administrator.`)
      }
    }
  } catch (e) {
    // Re-throw our own disabled error; swallow only lookup/parse failures so a
    // missing or malformed setting never blocks a legitimate analysis.
    if (e instanceof Error && e.message.includes('disabled by the administrator')) throw e
  }

  const statsUrl = process.env.STATS_SIDECAR_URL || 'http://localhost:8001'
  const res = await fetch(`${statsUrl}/analyse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ analysis_type: analysisType, data, params: params || {} }),
    signal: AbortSignal.timeout(30000),
  })
  if (!res.ok) {
    const err = await res.text()
    throw new Error(`Stats sidecar error ${res.status}: ${err.slice(0, 200)}`)
  }
  const result = await res.json()
  if (!result.ok) {
    throw new Error(`Statistical analysis failed: ${result.error || 'unknown error'}`)
  }
  return result
}

// -- API call --------------------------------------------------
async function callApi(connectionId: string, method: string, path: string, body?: Record<string, unknown>) {
  const db = getDb()
  const connRows = await db`
    SELECT c.*, s.base_url, s.auth_type, s.auth_config, s.default_headers,
           s.api_version, s.version_header, s.request_timeout_ms,
           COALESCE(s.status,'published') AS service_status
    FROM api_connections c
    JOIN api_services s ON s.id = c.service_id
    WHERE c.id = ${connectionId}`
  if (!connRows.length) throw new Error(`API connection "${connectionId}" not found.`)
  const conn = connRows[0] as Record<string, unknown>
  // Draft sources are not live — refuse even if an id leaks through (defence in depth;
  // the chat tool list already excludes drafts).
  if (conn.service_status === 'draft') throw new Error(`API source for "${connectionId}" is a draft — publish it before using it in chat.`)
  return callApiWithRow(conn, method, path, body, { annotate: true })
}

/**
 * GET (or other method) a path on an API service itself, relative to its base
 * URL, with the service's auth — for callers that work in service-level paths
 * (template reports driven by a backend mapping) rather than a connection group.
 * Same client as call_api: auth, path recovery, GET-that-writes refusal, caps.
 */
export async function callServiceApi(serviceId: string, method: string, path: string, body?: Record<string, unknown>) {
  const db = getDb()
  const rows = await db`
    SELECT s.id AS service_id, s.base_url, s.auth_type, s.auth_config, s.default_headers,
           s.api_version, s.version_header, s.request_timeout_ms,
           COALESCE(s.status,'published') AS service_status
    FROM api_services s WHERE s.id = ${serviceId}`
  if (!rows.length) throw new Error(`API service "${serviceId}" not found.`)
  const conn: Record<string, unknown> = { ...(rows[0] as Record<string, unknown>), base_path: '', pagination_style: 'none' }
  if (conn.service_status === 'draft') throw new Error(`API service "${serviceId}" is a draft — publish it first.`)
  return callApiWithRow(conn, method, path, body)
}

/** Calls to one API service are paced (API_SOURCE_CONCURRENCY at a time, shared by chat, agents and
 *  Digests) and a GET that timed out is tried once more: a slow source then answers late instead of
 *  losing part of the data. Writes are never repeated. */
const apiSourceSlots = keyedLimiter(API_SOURCE_CONCURRENCY)
const dbSourceSlots = keyedLimiter(API_SOURCE_CONCURRENCY)
/** Entra-signed SQL (Fabric / Azure SQL / Synapse) errors with the cause and fix attached, so chat can tell the
 *  user "capacity paused" or "app not added to the workspace" instead of a bare driver message. */
function explainEntraSqlError(e: unknown, conn: Record<string, unknown>): Error {
  const kind = fabricKind(String(conn.host || ''))
  const x = explainSqlError(e, { database: String(conn.database_name || '') }, kind)
  const raw = (e as Error)?.message || String(e)
  const err = new Error(`${raw} | ${x.cause} What to do: ${x.fix}`)
  ;(err as { code?: string }).code = (e as { code?: string })?.code
  return err
}
async function callApiWithRow(conn: Record<string, unknown>, method: string, path: string, body?: Record<string, unknown>, opts: { annotate?: boolean } = {}) {
  const release = await apiSourceSlots.acquire(String(conn.service_id || conn.base_url || 'api'), (await (await import('./source-limits')).getLimits()).queries_per_source)
  try {
    let r: unknown
    try { r = await callApiWithRowOnce(conn, method, path, body) }
    catch (e) {
      if (method.toUpperCase() !== 'GET' || !/timed out/i.test((e as Error).message)) throw e
      r = await callApiWithRowOnce(conn, method, path, body)
      if (opts.annotate && r && typeof r === 'object' && !Array.isArray(r)) (r as Record<string, unknown>)._retried = 'The first request timed out; this is the answer to a second attempt.'
    }
    // Unlabelled rows (FactoryOS reporting endpoints): name the positions from the backend mapping Digests use.
    // Model-facing calls only: Digests walk these objects' keys as periods, so they get the raw response.
    if (opts.annotate && r && typeof r === 'object' && !Array.isArray(r)) {
      const g = fieldGuide(`${String(conn.base_path || '').split('?')[0].replace(/\/$/, '')}/${String(path || '').replace(/^\//, '')}`)
      if (g) (r as Record<string, unknown>)._columns = { meaning_of_row_positions: g.columns, ...(g.note ? { note: g.note } : {}), source: `${g.backend} field map (the same one Digests use)` }
    }
    return r
  } finally { release() }
}

async function callApiWithRowOnce(conn: Record<string, unknown>, method: string, path: string, body?: Record<string, unknown>) {
  const base = (conn.base_url as string).replace(/\/$/, '')
  const basePath = ((conn.base_path as string) || '').replace(/\/$/, '')

  // Split basePath into path-portion and query-portion so we can merge
  // query strings cleanly even if both basePath and the caller's path
  // contribute params (e.g. base_path "/invoices?organization_id=X" and
  // caller path "?per_page=10" -> "/invoices?organization_id=X&per_page=10").
  const [basePathOnly, basePathQuery = ''] = basePath.split('?', 2)
  let callerPath = path || ''
  let callerQuery = ''
  if (callerPath.startsWith('?')) {
    callerQuery = callerPath.slice(1)
    callerPath = ''
  } else {
    const qi = callerPath.indexOf('?')
    if (qi !== -1) { callerQuery = callerPath.slice(qi + 1); callerPath = callerPath.slice(0, qi) }
    if (callerPath && !callerPath.startsWith('/')) callerPath = '/' + callerPath
  }
  // Merge query strings, with caller's params overriding base_path's
  // (so APIs that bake mandatory params in base_path can still be overridden
  //  per-call, and we never send duplicate keys which some APIs reject).
  const mergedParams = new URLSearchParams()
  for (const qs of [basePathQuery, callerQuery]) {
    if (!qs) continue
    for (const [k, v] of new URLSearchParams(qs)) mergedParams.set(k, v)
  }
  const mergedQuery = mergedParams.toString()
  // Never send a GET that writes. Some legacy APIs recompute and store data on a
  // GET (see lib/backend-profiles). Enforced here so chat, reports and agents
  // are all covered, not just the model's tool layer.
  if (String(method || 'GET').toUpperCase() === 'GET') {
    const why = blockedGetReason(basePathOnly + callerPath)
    if (why) throw new Error(`Mosaic blocked this call: ${why} Use a read-only endpoint instead.`)
  }
  let url = base + basePathOnly + callerPath + (mergedQuery ? '?' + mergedQuery : '')
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  try { Object.assign(headers, JSON.parse((conn.default_headers as string) || '{}')) } catch {}
  const authConfig = parseAuthConfig(conn.auth_config as string)
  const authType = (conn.auth_type as string) || ''
  const authResult = await applyAuth(conn.service_id as string, authType, authConfig, headers, conn.base_url as string, (conn.request_timeout_ms as number) || undefined)
  if (!authResult.ok) throw new Error((authResult as { ok: false; error: string }).error)
  if (conn.api_version && conn.version_header) headers[conn.version_header as string] = conn.api_version as string
  // SAP OData: auto-inject correct format headers/params based on path
  const isSap = basePath.includes('/sap/opu/')
  const isSapV4 = isSap && (basePath.includes('odata4') || basePath.includes('srvd_a2x'))
  if (isSap) {
    if (isSapV4) {
      // V4: use Accept header, do not use $format param
      headers['Accept'] = 'application/json'
    } else {
      // V2: append $format=json to URL if not already present
      if (!url.includes('$format') && !url.includes('%24format')) {
        url += (url.includes('?') ? '&' : '?') + '%24format=json'
      }
    }
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), (conn.request_timeout_ms as number) || 30000)
  try {
    const doFetch = (u: string) => fetch(u, {
      method, headers,
      body: ['POST', 'PUT', 'PATCH'].includes(method) && body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
    let res = await doFetch(url)
    let text = await res.text()
    // Path recovery (GET, non-SAP): a 404 or the SPA's HTML fallback usually means
    // a missing trailing slash or prefix, not a wrong endpoint. Try the canonical
    // variants here instead of making the model guess (saves 3–4 calls per query).
    let resolvedUrl: string | null = null
    if (method === 'GET' && !isSap && (res.status === 404 || looksLikeHtml(text))) {
      for (const alt of callApiUrlVariants(base, basePathOnly, callerPath, mergedQuery).slice(1, 8)) {
        try {
          const r2 = await doFetch(alt)
          const t2 = await r2.text()
          if (r2.ok && !looksLikeHtml(t2)) { res = r2; text = t2; resolvedUrl = alt; break }
        } catch (e) { if ((e as Error).name === 'AbortError') throw e }
      }
    }
    let data: unknown
    try { data = JSON.parse(text) } catch { data = text }
    // Auto-pagination (GET, non-SAP): APIs like FactoryOS page at 10 rows and the
    // model rarely asks for page 2, so answers silently cover "4 of 12 machines".
    // When the response advertises more pages and the caller didn't pick a page,
    // follow them here (≤10 pages, ≤200 rows) and say how much was read.
    const pagedFrom = resolvedUrl ?? url
    // Limits for what call_api gathers in one call. The model sees a preview; the rest is kept
    // in a data file (runToolForModel), so these are about load on the API, not prompt size.
    const MAX_PAGES = 50, MAX_GATHER = 10_000
    if (res.ok && method === 'GET' && !isSap && data && typeof data === 'object' && !/[?&]page=/.test(pagedFrom)) {
      const pages = totalPages(data)
      if (pages <= 1 && recordArray(data).length) {
        // Response-driven paging (same detector as dashboards): OData nextLink, next URL, cursor
        // token, total+offset, has_more. Stops on a repeated page (API ignored the paging param).
        const { detectNext } = await import('./api-paginate')
        let fetched = 1, cur: unknown = data, curUrl = pagedFrom, stopped = 'complete'
        let lastSig = JSON.stringify(recordArray(data)[0] ?? null)
        try {
          while (fetched < MAX_PAGES && recordArray(data).length < MAX_GATHER) {
            const step = detectNext(cur, curUrl, { style: 'none' }, recordArray(data).length)
            if (step.kind !== 'next') break   // 'stop' or no paging metadata: nothing more to read
            const nextUrl = /^https?:\/\//.test(step.path) ? step.path : new URL(step.path, curUrl).toString()
            if (new URL(nextUrl).origin !== new URL(pagedFrom).origin) { stopped = 'next page is on another host — not followed'; break }
            const r = await doFetch(nextUrl)
            if (!r.ok) { stopped = `page ${fetched + 1} returned ${r.status}`; break }
            const t = await r.text()
            if (looksLikeHtml(t)) { stopped = `page ${fetched + 1} was not data`; break }
            const j = JSON.parse(t)
            const recs = recordArray(j)
            const sig = JSON.stringify(recs[0] ?? null)
            if (!recs.length) break
            if (sig === lastSig) { stopped = 'the API returned the same page again (it ignores the paging parameter)'; break }
            lastSig = sig
            mergeRecords(data, j); cur = j; curUrl = nextUrl; fetched++
          }
          if (fetched >= MAX_PAGES || recordArray(data).length >= MAX_GATHER) {
            const more = detectNext(cur, curUrl, { style: 'none' }, recordArray(data).length)
            if (more.kind === 'next') stopped = `stopped at the ${MAX_PAGES}-page / ${MAX_GATHER.toLocaleString()}-record limit`
          }
        } catch { stopped = 'paging failed part-way' }
        if (fetched > 1 || stopped !== 'complete') {
          const note = `Mosaic followed ${fetched} page(s) (${recordArray(data).length} records)` + (stopped === 'complete' ? ' — complete.' : ` — remaining pages not read: ${stopped}. Narrow the query (filters/date).`)
          if (!Array.isArray(data)) (data as Record<string, unknown>)._pagination_note = note
          else data = { data, _pagination_note: note }
        }
      }
      if (pages > 1) {
        let fetched = 1
        try {
          for (let pg = 2; pg <= Math.min(pages, MAX_PAGES) && recordArray(data).length < MAX_GATHER; pg++) {
            const r = await doFetch(withPage(pagedFrom, pg))
            if (!r.ok) break
            const t = await r.text()
            if (looksLikeHtml(t)) break
            mergeRecords(data, JSON.parse(t)); fetched = pg
          }
        } catch { /* keep what we have */ }
        if (!Array.isArray(data)) (data as Record<string, unknown>)._pagination_note =
          `Mosaic fetched ${fetched} of ${pages} pages (${recordArray(data).length} records)` + (fetched < pages ? ' — remaining pages not read; narrow the query (filters/date) or pass page=N.' : ' — complete.')
      }
    }
    clearTimeout(timeout)
    if (res.status === 404 && method === 'GET') invalidateServiceOperations(String(conn.service_id)).catch(() => {})
    if (!res.ok) throw new Error(`API returned ${res.status}: ${looksLikeHtml(text) ? 'not found (no such path on this API — check list_operations)' : text.slice(0, 200)}`)
    if (looksLikeHtml(text)) throw new Error('API returned an HTML page, not data — that path does not exist on this API (check list_operations)')
    if (resolvedUrl && data && typeof data === 'object' && !Array.isArray(data)) {
      // Tell the model which path actually worked so later calls go straight there.
      const p = resolvedUrl.replace(base, '')
      ;(data as Record<string, unknown>)._resolved_path = `Mosaic corrected the path to ${p.split('?')[0]} — use this form (relative to the service base) for further calls.`
    }
    // Hard cap on what one call returns. Model-facing loops get a preview and the full set as a
    // data file (lib/data-spill.ts); _capped marks a cut so it is reported as incomplete.
    const MAX_RECORDS = 10_000
    if (Array.isArray(data) && data.length > MAX_RECORDS) {
      return { _capped: true, _total: data.length, _returned: MAX_RECORDS, data: data.slice(0, MAX_RECORDS) }
    }
    if (data && typeof data === 'object') {
      const obj = data as Record<string, unknown>
      // Auto-detect the array key (handles any envelope: invoices, contacts, equipment, purchase_orders, etc.)
      const arrayKey = Object.keys(obj).find(k => Array.isArray(obj[k]) && (obj[k] as unknown[]).length > 0 && typeof (obj[k] as unknown[])[0] === 'object')
      if (arrayKey && (obj[arrayKey] as unknown[]).length > MAX_RECORDS) {
        return { ...obj, [arrayKey]: (obj[arrayKey] as unknown[]).slice(0, MAX_RECORDS), _capped: true, _total: (obj[arrayKey] as unknown[]).length, _returned: MAX_RECORDS }
      }
    }
    return data
  } catch (err) {
    clearTimeout(timeout)
    if ((err as Error).name === 'AbortError') throw new Error(`Request timed out after ${conn.request_timeout_ms || 30000}ms`)
    // Improve SAP-specific error messages
    if (err instanceof Error && isSap) {
      const msg = err.message
      if (msg.includes('401')) throw new Error('SAP auth failed (401) -- check username/password and role /IWFND/RT_GW_USER')
      if (msg.includes('403')) throw new Error('SAP forbidden (403) -- user lacks OData read authorization for this service')
      if (msg.includes('404')) throw new Error('SAP service not found (404) -- activate in /IWFND/MAINT_SERVICE (V2) or /IWFND/V4_ADMIN (V4)')
      if (msg.includes('400')) throw new Error('SAP bad request (400) -- check $filter syntax; field names are case-sensitive in SAP')
      if (msg.includes('500')) throw new Error('SAP Gateway error (500) -- check ICF service active and system reachable')
    }
    throw err
  }
}


// -- File server reader ----------------------------------------
// -- Local/mounted file reader ---------------------------------
async function readLocalFiles(
  server: Record<string, unknown>,
  fileHint: string,
  tsStrategy: string,
  extract: string | undefined,
  maxRows: number,
  fileTypes: string[],
) {
  const fs   = await import('fs/promises')
  const path = await import('path')

  // -- Path containment -------------------------------------------------
  // share_path is the granted root: everything this reader touches MUST stay
  // inside it. sub_path is joined onto it, and later a filename is selected by
  // hint; neither may escape the root (via '..', an absolute sub_path, or a
  // symlink pointing outside). We resolve to real absolute paths and assert
  // containment. This matters most for the desktop build, where a user grants a
  // specific local/network folder and Mosaic must not read beyond it.
  const shareRoot = path.resolve((server.share_path as string) || '/')
  // realpath the root so symlink comparisons are apples-to-apples; fall back to
  // the resolved path if the root itself can't be realpath'd yet.
  let rootReal = shareRoot
  try { rootReal = await fs.realpath(shareRoot) } catch { /* keep resolved */ }

  const withinRoot = (candidate: string): boolean => {
    const rel = path.relative(rootReal, candidate)
    // Inside iff the relative path doesn't start with '..' and isn't absolute
    // (path.relative returns '' for the root itself, which is fine).
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  }

  // Resolve the target directory (share_path + sub_path) and contain it.
  const joined = path.resolve(shareRoot, (server.sub_path as string) || '')
  let basePath = joined
  try { basePath = await fs.realpath(joined) } catch { /* dir may not exist yet; use resolved */ }
  if (!withinRoot(basePath)) {
    throw new Error(`Access denied: the requested path is outside the permitted share (${server.label || 'file server'}).`)
  }

  let entries: { name: string; relPath: string; mtime: Date; size: number }[] = []
  try {
    // Recursively walk basePath so a whole tree (e.g. the ~/Mosaic/files folder
    // with the user's subfolders) is searchable, not just the top level. Every
    // discovered path is re-contained via withinRoot, so a symlink can't escape
    // the granted root. Bounded depth + file count to stay responsive.
    const MAX_DEPTH = 8
    const MAX_FILES = Number(server.max_files) || 5000
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > MAX_DEPTH || entries.length >= MAX_FILES) return
      let dirEntries: import('fs').Dirent[]
      try { dirEntries = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
      for (const e of dirEntries) {
        if (entries.length >= MAX_FILES) break
        if (e.name.startsWith('.')) continue // skip dotfiles/dirs
        const full = path.join(dir, e.name)
        let real = full
        try { real = await fs.realpath(full) } catch { continue }
        if (!withinRoot(real)) continue // containment: never leave the granted root
        if (e.isDirectory()) {
          await walk(full, depth + 1)
        } else if (e.isFile() && fileTypes.some(t => e.name.toLowerCase().endsWith('.' + t))) {
          try {
            const stat = await fs.stat(full)
            entries.push({ name: e.name, relPath: path.relative(basePath, full), mtime: stat.mtime, size: stat.size })
          } catch { /* skip unreadable */ }
        }
      }
    }
    await walk(basePath, 0)
  } catch (err) {
    throw new Error(`Cannot read directory ${basePath}: ${(err as Error).message}`)
  }

  if (!entries.length) return { server: server.label, files: [], message: 'No matching files found' }

  // Sort by mtime desc, pick best match for fileHint. Match against the relative
  // path (so a hint can reference a subfolder, e.g. "line-a/oee"), then filename.
  entries.sort((a, b) => b.mtime.getTime() - a.mtime.getTime())
  const hint = fileHint.toLowerCase()
  const best = entries.find(e => e.relPath.toLowerCase().includes(hint))
    || entries.find(e => e.name.toLowerCase().includes(hint))
    || entries[0]

  const filePath = path.join(basePath, best.relPath)
  // Contain the selected file too: realpath it and assert it's still inside the
  // granted root, so a symlink within the directory (or an odd filename) can't
  // be used to read outside the share.
  let fileReal = filePath
  try { fileReal = await fs.realpath(filePath) } catch { /* missing -> read will fail naturally */ }
  if (!withinRoot(fileReal)) {
    throw new Error(`Access denied: the selected file resolves outside the permitted share (${server.label || 'file server'}).`)
  }
  // Read + parse the selected file with the SHARED parser (parseFileContent) so the
  // folder reader supports the same formats as chat upload — including PDF and Excel
  // (pdf-parse / xlsx), not just CSV/TXT. Previously PDFs returned a stub ("add
  // pdf-parse") and were effectively unreadable from a local folder.
  const buf = await fs.readFile(filePath)
  const parsed = await parseFileContent(buf, best.name, maxRows, undefined)
  return {
    server: server.label,
    file: best.relPath,               // full relative path so the user sees where it came from
    timestamp: best.mtime.toISOString(),
    ts_source: tsStrategy === 'filename' ? 'filename' : 'modified_at',
    ...parsed,
    available_files: entries.slice(0, 20).map(e => ({ name: e.relPath, mtime: e.mtime.toISOString(), size: e.size })),
  }
}


// -- File server reader ----------------------------------------
// -- Path containment for local/mounted file servers ------------------
// share_path is the granted root; nothing the local reader touches may escape
// it (via '..', an absolute sub_path, or a symlink pointing outside). Both the
// directory listing and the eventual file read run through assertWithinShare so
// a traversal or outward symlink is rejected. Matters most for the desktop
// build, where a user grants a specific local/network folder.
async function assertWithinShare(shareRoot: string, candidate: string): Promise<string> {
  const path = await import('path')
  const fsp  = await import('fs/promises')
  const rootAbs = path.resolve(shareRoot || '/')
  let rootReal = rootAbs
  try { rootReal = await fsp.realpath(rootAbs) } catch { /* root may not exist yet */ }
  const candAbs = path.resolve(candidate)
  let candReal = candAbs
  try { candReal = await fsp.realpath(candAbs) } catch { /* missing -> use resolved */ }
  const rel = path.relative(rootReal, candReal)
  const inside = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  if (!inside) {
    throw new Error('Access denied: the requested path is outside the permitted share.')
  }
  return candReal
}

// List ALL files on a file-server / local folder connection, recursively (subfolders
// included), returning just names/sizes/dates — no content. Backs the list_files tool
// so the AI can survey the whole folder before reading. Currently implemented for the
// 'local' transport (the ~/Mosaic/files use case); other transports fall back to the
// single-file reader's own listing.
async function readFileAsImages(serverId: string, fileHint: string, maxPages: number, auditCtx?: unknown): Promise<unknown> {
  const db = getDb()
  const rows = await db`SELECT * FROM file_servers WHERE id = ${serverId}`
  if (!rows.length) throw new Error(`File server "${serverId}" not found.`)
  const fs = rows[0] as Record<string, unknown>
  if ((fs.transport as string) !== 'local') {
    return { note: 'Reading a file as images is currently supported for local folders only.' }
  }
  const { readdir, stat, realpath, readFile } = await import('fs/promises')
  const path = await import('path')
  const basePath = [fs.share_path, fs.sub_path].filter(Boolean).join('/') as string
  const rootReal = await realpath(basePath).catch(() => basePath)
  const matches: { rel: string; full: string; mtime: Date }[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 8) return
    let entries: import('fs').Dirent[]
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const full = path.join(dir, e.name)
      let real = full
      try { real = await realpath(full) } catch { continue }
      if (path.relative(rootReal, real).startsWith('..')) continue
      if (e.isDirectory()) { await walk(full, depth + 1); continue }
      if (e.name.toLowerCase().endsWith('.pdf')) {
        try { const s = await stat(full); matches.push({ rel: path.relative(basePath, full), full, mtime: s.mtime }) } catch { /* skip */ }
      }
    }
  }
  await walk(basePath, 0)
  if (!matches.length) return { error: 'No PDF found matching that file. Reading as images is only for PDFs.' }
  matches.sort((a, b) => b.mtime.getTime() - a.mtime.getTime())
  const hint = fileHint.toLowerCase()
  const best = matches.find(m => m.rel.toLowerCase().includes(hint)) || matches.find(m => path.basename(m.rel).toLowerCase().includes(hint)) || matches[0]
  const buf = await readFile(best.full)

  const statsUrl = process.env.STATS_SIDECAR_URL || 'http://localhost:8001'
  let data: { ok?: boolean; images?: string[]; page_count?: number; rendered?: number; truncated?: boolean; error?: string }
  try {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(buf)]), best.rel)
    form.append('filename', best.rel)
    form.append('max_pages', String(maxPages))
    const res = await fetch(`${statsUrl}/rasterize`, { method: 'POST', body: form, signal: AbortSignal.timeout(60000) })
    if (!res.ok) return { error: `Could not render the PDF pages (rasteriser returned ${res.status}).` }
    data = await res.json()
  } catch (e) {
    return { error: `Could not render the PDF pages: ${(e as Error).message}. The visual reader may be unavailable.` }
  }
  if (!data.ok || !data.images?.length) return { error: data.error || 'The PDF produced no page images.' }

  // Audit: record that the user consented to visual (image) reading of this file.
  try {
    const { audit } = await import('./audit')
    const ctx = (auditCtx || {}) as { id?: string; userId?: string; email?: string; userEmail?: string; role?: string; userRole?: string }
    const actor = { id: ctx.id || ctx.userId || 'unknown', email: ctx.email || ctx.userEmail || 'unknown', role: ctx.role || ctx.userRole || 'user' }
    await audit(null, actor, 'file.read_as_images', `file_server:${serverId}`, 'success', { file: best.rel, pages_rendered: data.rendered, page_count: data.page_count, consent: 'user_approved_visual_read' })
  } catch { /* audit is best-effort */ }

  const images = data.images.map(b64 => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } }))
  return {
    content_type: 'images',
    file: best.rel,
    pages_rendered: data.rendered,
    page_count: data.page_count,
    truncated: data.truncated,
    note: `Rendered ${data.rendered} page(s) of ${best.rel} as images for visual analysis${data.truncated ? ` (first ${data.rendered} of ${data.page_count} pages)` : ''}. Interpret the charts and figures directly.`,
    images,
  }
}

// Re-open a file the user attached in this conversation (lib/attachments keeps each one as kind 'attachment').
async function readAttachment(input: Record<string, unknown>, auditCtx: GuardrailAuditCtx | undefined, role: string): Promise<unknown> {
  const id = String(input.file_id || '').trim()
  if (!id) return { error: 'file_id is required (see the attached files listed in the user message).' }
  if (!auditCtx?.userId) return { error: 'No user session for reading an attachment.' }
  const { getGeneratedFileForUser, readGeneratedFileBytes } = await import('./generated-files')
  const row = await getGeneratedFileForUser(id, auditCtx.userId, role)
  if (!row) return { error: `No attached file with id ${id} is available to you.` }
  const buf = await readGeneratedFileBytes(row)
  const ext = (row.name.split('.').pop() || '').toLowerCase()
  const mode = ['text', 'images'].includes(String(input.as)) ? String(input.as) : 'auto'
  const V = await import('./attachment-visuals')
  const audit = async (detail: Record<string, unknown>) => {
    try {
      const { audit } = await import('./audit')
      await audit(null, { id: auditCtx.userId!, email: auditCtx.userEmail || 'unknown', role }, 'file.read_attachment', `generated_file:${id}`, 'success', { file: row.name, mode, ...detail })
    } catch { /* best-effort */ }
  }
  const IMG: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
  if (IMG[ext]) {
    await audit({ kind: 'image' })
    return { content_type: 'images', file: row.name, pages_rendered: 1, note: `The attached image ${row.name}.`, images: [{ type: 'image', source: { type: 'base64', media_type: IMG[ext], data: buf.toString('base64') } }] }
  }
  const text = mode === 'images' ? '' : await extractFileText(buf, row.name, 60_000).catch(() => '')
  const images: Array<{ type: 'image'; source: { type: 'base64'; media_type: string; data: string } }> = []
  const parts: string[] = []
  if (ext === 'pdf' && mode !== 'text') {
    let pages: number[] = []
    const spec = String(input.pages || '').trim()
    if (spec) {
      for (const part of spec.split(',')) {
        const m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(part)
        if (m) { const a = Number(m[1]), b = Number(m[2] || m[1]); for (let n = a; n <= Math.min(b, a + 50); n++) pages.push(n) }
      }
    } else {
      const prof = await V.profilePdf(buf, row.name)
      const vis = prof ? V.visualPages(prof.pages).map(v => v.n) : []
      pages = vis.length ? vis : (mode === 'images' && prof ? Array.from({ length: Math.min(prof.page_count, 10) }, (_, i) => i + 1) : [])
    }
    pages = [...new Set(pages)].sort((a, b) => a - b).slice(0, 10)
    const r = pages.length ? await V.renderPdfVisuals(buf, row.name, pages, 12, { wholePages: input.whole_pages === true }) : null
    if (r) r.items.forEach(it => images.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: it.image } }))
    if (r?.items.length) {
      parts.push(`Images follow, in order: ${r.items.map(it => it.full_page ? `page ${it.page}` : `page ${it.page} figure ${it.region}/${it.regions}`).join('; ')} (of ${r.page_count} pages).${r.items.some(it => !it.full_page) ? ' Figures are cropped from their pages; whole_pages: true renders full pages.' : ''}`)
    } else if (pages.length) parts.push('The pages could not be rendered as images (the page renderer is unavailable).')
  } else if (['docx', 'pptx', 'xlsx'].includes(ext) && mode !== 'text') {
    const ov = await V.officeVisuals(buf, { maxImages: 10 })
    if (ov.charts.length) parts.push(`Chart data stored in the file (exact):\n${V.chartsMarkdown(ov.charts)}`)
    ov.images.forEach(im => images.push({ type: 'image', source: { type: 'base64', media_type: im.media_type, data: im.data } }))
    if (ov.images.length) parts.push(`${ov.images.length} embedded picture(s) follow, largest first.`)
  }
  await audit({ pages_rendered: images.length, text_chars: text.length })
  const textPart = text && text.trim() ? `Text of ${row.name}:\n${text}` : ''
  if (images.length) {
    return { content_type: 'images', file: row.name, pages_rendered: images.length, note: [textPart, ...parts].filter(Boolean).join('\n\n').slice(0, 80_000), images }
  }
  return { file: row.name, content_type: 'text', text: [textPart, ...parts].filter(Boolean).join('\n\n') || '(No text or images could be read from this file.)' }
}

async function listAllFiles(serverId: string, filterExt?: string): Promise<unknown> {
  const db = getDb()
  const rows = await db`SELECT * FROM file_servers WHERE id = ${serverId}`
  if (!rows.length) throw new Error(`File server "${serverId}" not found. Check Settings → File servers.`)
  const fs = rows[0] as Record<string, unknown>
  const configured = ((fs.file_types as string) || 'csv,xlsx,xls,pdf,txt,md,xml,json,docx,pptx').split(',').map(s => s.trim().toLowerCase())
  const allowed = filterExt ? [filterExt.toLowerCase().replace(/^\./, '')] : configured

  if ((fs.transport as string) !== 'local') {
    return { note: 'list_files currently supports local folders; for this connection use read_file_server which returns an available_files list.' }
  }

  const { readdir, stat, realpath } = await import('fs/promises')
  const path = await import('path')
  const basePath = [fs.share_path, fs.sub_path].filter(Boolean).join('/') as string
  const rootReal = await realpath(basePath).catch(() => basePath)
  const out: { name: string; size_kb: number; modified: string }[] = []
  const MAX_DEPTH = 8, MAX = Number(fs.max_files) || 5000

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || out.length >= MAX) return
    let entries: import('fs').Dirent[]
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (out.length >= MAX) break
      if (e.name.startsWith('.')) continue
      const full = path.join(dir, e.name)
      let real = full
      try { real = await realpath(full) } catch { continue }
      if (path.relative(rootReal, real).startsWith('..')) continue // containment
      if (e.isDirectory()) { await walk(full, depth + 1); continue }
      const ext = e.name.split('.').pop()?.toLowerCase() || ''
      if (!allowed.includes(ext)) continue
      try {
        const s = await stat(full)
        out.push({ name: path.relative(basePath, full), size_kb: Math.round(s.size / 102.4) / 10, modified: s.mtime.toISOString().slice(0, 10) })
      } catch { /* skip */ }
    }
  }
  await walk(basePath, 0)
  out.sort((a, b) => b.modified.localeCompare(a.modified))
  return { server: fs.label, folder: basePath, file_count: out.length, files: out }
}

async function readFileServer(
  serverId: string,
  fileHint: string,
  opts: Record<string, unknown>
): Promise<unknown> {
  const db = getDb()
  const rows = await db`SELECT * FROM file_servers WHERE id = ${serverId}`
  if (!rows.length) throw new Error(`File server "${serverId}" not found. Check Settings  File servers.`)

  const fs = rows[0] as Record<string, unknown>
  const transport   = fs.transport   as string
  const fileTypes   = ((fs.file_types as string) || 'csv,xlsx,xls,pdf,txt,md,xml,json,docx,pptx').split(',').map(s => s.trim())
  // An admin's per-server max_rows is a ceiling; the caller's max_rows applies beneath it.
  const capReq = Number(opts.max_rows) || Infinity, capAdmin = Number(fs.max_rows) || Infinity
  const maxRows     = Number.isFinite(Math.min(capReq, capAdmin)) ? Math.min(capReq, capAdmin) : 500
  const adminBound = Number.isFinite(capAdmin) && capAdmin <= capReq
  const tsStrategy  = (opts.ts_strategy as string) || (fs.ts_strategy as string) || 'auto'
  const filterExt   = opts.file_type as string | undefined

  // -- Step 1: Get file listing ----------------------------------
  const filelist = await listFiles(fs, transport, fileTypes, filterExt)
  if (!filelist.length) {
    throw new Error(`No matching files found on "${fs.label}". Connected path: ${fs.share_path || fs.bucket || fs.host}/${fs.sub_path || ''}`)
  }

  // -- Step 2: Resolve latest file via timestamp strategy --------
  const targetFile = await resolveLatestFile(filelist, fileHint, tsStrategy, fs.filename_date_pattern as string | null)

  // -- Step 3: Read and parse the file ---------------------------
  const content = await fetchFileContent(fs, transport, targetFile.path)
  const parsed   = await parseFileContent(content, targetFile.name, maxRows, opts.extract as string | undefined)
  if (adminBound && (parsed as Record<string, unknown>).truncated) (parsed as Record<string, unknown>).row_limit = `cut at this file server's "Max rows per file" setting (${capAdmin}) — an admin can raise it in Settings → File servers`

  return {
    file:         targetFile.name,
    path:         targetFile.path,
    size_bytes:   targetFile.size,
    modified_at:  targetFile.modified,
    timestamp:    targetFile.timestamp,
    ts_source:    targetFile.ts_source,
    ...parsed,
  }
}

// -- List files from the server --------------------------------
interface FileEntry {
  name: string
  path: string
  size: number
  modified: string
  timestamp?: Date
  ts_source?: string
}


// -- SharePoint / Microsoft Graph helpers ---------------------
async function getSharePointToken(fs: Record<string, unknown>): Promise<string> {
  const tenantId    = fs.tenant_id    as string
  const clientId    = fs.client_id    as string
  const clientSecret = fs.password_enc ? decrypt(fs.password_enc as string) : (fs.password as string || '')

  if (!tenantId || !clientId || !clientSecret) {
    throw new Error('SharePoint auth requires tenant_id, client_id, and client secret (password field)')
  }

  const tokenUrl = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`
  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type:    'client_credentials',
      client_id:     clientId,
      client_secret: clientSecret,
      scope:         'https://graph.microsoft.com/.default',
    }).toString(),
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) {
    const err = await res.text()
    throw new Error(`SharePoint auth failed (${res.status}): ${err.slice(0, 200)}`)
  }
  const data = await res.json() as { access_token: string }
  return data.access_token
}

// Resolve SharePoint site ID from a site URL like https://tenant.sharepoint.com/sites/MySite
async function getSharePointSiteId(token: string, siteUrl: string): Promise<string> {
  // Graph API: GET /v1.0/sites/{hostname}:/{server-relative-path}
  const url = new URL(siteUrl)
  const hostname = url.hostname
  const sitePath = url.pathname // e.g. /sites/MySite
  const graphUrl = `https://graph.microsoft.com/v1.0/sites/${hostname}:${sitePath}`
  const res = await fetch(graphUrl, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) throw new Error(`SharePoint site lookup failed (${res.status}) for ${siteUrl}`)
  const data = await res.json() as { id: string }
  return data.id
}

// List files in a SharePoint document library / folder path
async function listSharePointFiles(
  token: string, siteId: string, folderPath: string,
  allowedExts: string[], maxCount: number
): Promise<FileEntry[]> {
  // GET /v1.0/sites/{site-id}/drive/root:/{folder}:/children
  const encoded = folderPath ? encodeURIComponent(folderPath) : ''
  const graphUrl = encoded
    ? `https://graph.microsoft.com/v1.0/sites/${siteId}/drive/root:/${encoded}:/children`
    : `https://graph.microsoft.com/v1.0/sites/${siteId}/drive/root/children`

  const res = await fetch(`${graphUrl}?$top=${maxCount}&$select=name,size,lastModifiedDateTime,@microsoft.graph.downloadUrl,file`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) {
    const err = await res.text()
    throw new Error(`SharePoint list failed (${res.status}): ${err.slice(0, 200)}`)
  }

  const data = await res.json() as { value: Array<{ name: string; size: number; lastModifiedDateTime: string; file?: unknown; '@microsoft.graph.downloadUrl'?: string }> }
  const files: FileEntry[] = []

  for (const item of data.value || []) {
    if (!item.file) continue // skip folders
    const ext = '.' + (item.name.split('.').pop()?.toLowerCase() || '')
    if (allowedExts.length && !allowedExts.includes(ext)) continue
    files.push({
      name:      item.name,
      path:      item['@microsoft.graph.downloadUrl'] || item.name,
      size:      item.size || 0,
      modified:  item.lastModifiedDateTime || '',
      timestamp: item.lastModifiedDateTime ? new Date(item.lastModifiedDateTime) : undefined,
    })
    if (files.length >= maxCount) break
  }
  return files
}

async function listFiles(
  fs: Record<string, unknown>,
  transport: string,
  fileTypes: string[],
  filterExt?: string
): Promise<FileEntry[]> {
  const allowedExts = filterExt ? [filterExt.toLowerCase()] : fileTypes
  const basePath = [fs.share_path, fs.sub_path].filter(Boolean).join('/') as string

  if (transport === 'local') {
    const { readdir, stat } = await import('fs/promises')
    const { join } = await import('path')
    // Contain the listing directory within the granted share root.
    await assertWithinShare(fs.share_path as string, basePath)
    const entries = await readdir(basePath)
    const files: FileEntry[] = []
    for (const name of entries) {
      const ext = name.split('.').pop()?.toLowerCase() || ''
      if (!allowedExts.includes(ext)) continue
      const st = await stat(join(basePath, name))
      if (!st.isFile()) continue
      files.push({
        name,
        path: join(basePath, name),
        size: st.size,
        modified: st.mtime.toISOString(),
        timestamp: st.mtime,
        ts_source: 'modified',
      })
    }
    return files.sort((a, b) => (b.timestamp?.getTime() ?? 0) - (a.timestamp?.getTime() ?? 0))
  }

  if (transport === 'smb') {
    // SMB: use smbclient if available, fall back to mock for development
    try {
      // execFileSync with an argument array (no shell) — basePath/username/password
      // are config values and MUST NOT be interpolated into a shell string (that is
      // a command-injection / RCE path). stderr is discarded (the old `2>/dev/null`).
      const { execFileSync } = await import('child_process')
      const pwd = fs.password_enc ? decrypt(fs.password_enc as string) : ''
      const user = fs.username ? `${fs.username}%${pwd}` : ''
      const output = execFileSync('smbclient', [basePath, '-U', user, '-c', 'ls'], { timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      const files: FileEntry[] = []
      for (const line of output.split('\n')) {
        const m = line.match(/^\s+(.+?)\s+[ADRHS]+\s+(\d+)\s+(.+)$/)
        if (!m) continue
        const name = m[1].trim()
        const ext  = name.split('.').pop()?.toLowerCase() || ''
        if (!allowedExts.includes(ext)) continue
        files.push({ name, path: `${basePath}/${name}`, size: Number(m[2]), modified: m[3] })
      }
      return files
    } catch {
      // smbclient not available -- return empty; tool will report no files found
      return []
    }
  }

  if (transport === 'sftp') {
    // SFTP via ssh2 if installed, otherwise log and return empty
    try {
      const ssh2 = await import('ssh2').catch(() => null)
      if (!ssh2) return []
      const { Client } = ssh2
      const password = fs.password_enc ? decrypt(fs.password_enc as string) : ''
      return await new Promise<FileEntry[]>((resolve, reject) => {
        const conn = new Client()
        conn.on('ready', () => {
          conn.sftp((err, sftp) => {
            if (err) { conn.end(); return reject(err) }
            const share = (fs.share_path as string || '').replace(/^\/+|\/+$/g, '')
            const sub   = (fs.sub_path   as string || '').replace(/^\/+|\/+$/g, '')
            const dirPath = '/' + [share, sub].filter(Boolean).join('/')
            sftp.readdir(dirPath, (err2, list) => {
              conn.end()
              if (err2) return reject(err2)
              const files: FileEntry[] = (list || [])
                .filter(e => {
                  const ext = e.filename.split('.').pop()?.toLowerCase() || ''
                  return allowedExts.includes(ext)
                })
                .map(e => ({
                  name:     e.filename,
                  path:     `${dirPath}/${e.filename}`,
                  size:     e.attrs.size,
                  modified: new Date(e.attrs.mtime * 1000).toISOString(),
                  timestamp: new Date(e.attrs.mtime * 1000),
                  ts_source: 'modified',
                }))
                .sort((a, b) => (b.timestamp?.getTime() ?? 0) - (a.timestamp?.getTime() ?? 0))
              resolve(files)
            })
          })
        })
        .on('error', reject)
        .connect({
          host:     fs.host as string,
          port:     (fs.port as number) || 22,
          username: fs.username as string,
          password,
        })
      })
    } catch {
      return []
    }
  }

  if (transport === 's3') {
    // S3: list objects via REST API (works with AWS S3 and S3-compatible)
    const endpoint  = (fs.endpoint_url  as string) || 'https://s3.amazonaws.com'
    const bucket    = fs.bucket    as string
    const prefix    = (fs.sub_path as string) || ''
    const url       = `${endpoint.replace(/\/$/, '')}/${bucket}?list-type=2&prefix=${encodeURIComponent(prefix)}&max-keys=100`
    const accessKey = fs.access_key_id as string
    const secretKey = fs.secret_key_enc ? decrypt(fs.secret_key_enc as string) : ''
    if (!accessKey || !secretKey) throw new Error('S3 list failed: missing access_key_id or secret_key on file server')
    const res       = await s3SignedFetch('GET', url, accessKey, secretKey)
    if (!res.ok) throw new Error(`S3 list failed: ${res.status}`)
    const xml = await res.text()
    const files: FileEntry[] = []
    const matches = xml.matchAll(/<Key>([^<]+)<\/Key>[\s\S]*?<LastModified>([^<]+)<\/LastModified>[\s\S]*?<Size>([^<]+)<\/Size>/g)
    for (const m of matches) {
      const name = m[1].split('/').pop() || m[1]
      const ext  = name.split('.').pop()?.toLowerCase() || ''
      if (!allowedExts.includes(ext)) continue
      const ts = new Date(m[2])
      files.push({ name, path: m[1], size: Number(m[3]), modified: m[2], timestamp: ts, ts_source: 'modified' })
    }
    return files.sort((a, b) => (b.timestamp?.getTime() ?? 0) - (a.timestamp?.getTime() ?? 0))
  }


  if (transport === 'sharepoint') {
    try {
      const token   = await getSharePointToken(fs)
      const siteUrl = (fs.endpoint_url as string) || (fs.host as string) || ''
      if (!siteUrl) return []
      const siteId  = await getSharePointSiteId(token, siteUrl)
      const folder  = (fs.sub_path as string) || (fs.share_path as string) || ''
      const maxF = (fs.max_files as number) || 20
      const exts  = filterExt ? [filterExt.toLowerCase()] : fileTypes.map(t => '.' + t.replace(/^\./, ''))
      return await listSharePointFiles(token, siteId, folder, exts, maxF)
    } catch (e) {
      log.error({ service: 'tools', err: (e as Error).message }, 'sharepoint listFiles error')
      return []
    }
  }
  return []
}

// -- Resolve the best matching file ---------------------------
async function resolveLatestFile(
  files: FileEntry[],
  hint: string,
  strategy: string,
  datePattern: string | null
): Promise<FileEntry> {
  const hintLower = hint.toLowerCase()

  // Filter by hint keywords if hint looks specific
  const hintWords = hintLower.split(/[\s_\-./]+/).filter(w => w.length > 2)
  const scored = files.map(f => {
    const nameLower = f.name.toLowerCase()
    const score = hintWords.reduce((s, w) => s + (nameLower.includes(w) ? 1 : 0), 0)
    return { ...f, score }
  })
  const maxScore = Math.max(...scored.map(f => f.score))
  const candidates = maxScore > 0 ? scored.filter(f => f.score === maxScore) : scored

  // Strategy 1: filename date pattern
  if (strategy === 'auto' || strategy === 'filename') {
    const withDates = candidates.map(f => ({
      ...f,
      ts_source: 'filename' as const,
      timestamp: extractDateFromFilename(f.name, datePattern),
    })).filter(f => f.timestamp != null)
    if (withDates.length) {
      return withDates.sort((a, b) => b.timestamp!.getTime() - a.timestamp!.getTime())[0]
    }
  }

  // Strategy 2: file system modified-at
  if (strategy === 'auto' || strategy === 'modified') {
    const withMtime = candidates.filter(f => f.timestamp != null).sort(
      (a, b) => b.timestamp!.getTime() - a.timestamp!.getTime()
    )
    if (withMtime.length) return { ...withMtime[0], ts_source: 'modified' }
  }

  // Strategy 3 / fallback: just return most recent by list order (server already sorted)
  return { ...candidates[0], ts_source: 'content' }
}

function extractDateFromFilename(name: string, pattern: string | null): Date | null {
  // Bug 4.10: try user-supplied pattern first (from file_servers.
  // filename_date_pattern). Capture groups must be (YYYY)(MM)(DD), with
  // optional (HH)(MM) for time. Invalid regex / no match falls through to the
  // hardcoded fallbacks below — same behavior as before this fix.
  if (pattern && pattern.trim()) {
    try {
      const re = new RegExp(pattern)
      const m = name.match(re)
      if (m && m[1] && m[2] && m[3]) {
        const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4] || '00'}:${m[5] || '00'}:00Z`)
        if (!isNaN(d.getTime())) return d
      }
    } catch {
      // bad regex — fall through to hardcoded fallbacks
    }
  }

  // Hardcoded fallbacks: YYYYMMDD, YYYY-MM-DD, YYYYMMDD_HHmm, YYYYMMDDTHHMMSS
  const patterns = [
    /(\d{4})[_\-](\d{2})[_\-](\d{2})[_T](\d{2})(\d{2})/,  // 2026-04-14T0600
    /(\d{4})(\d{2})(\d{2})[_T](\d{2})(\d{2})/,              // 20260414_0600
    /(\d{4})[_\-](\d{2})[_\-](\d{2})/,                      // 2026-04-14
    /(\d{4})(\d{2})(\d{2})/,                                  // 20260414
  ]
  for (const re of patterns) {
    const m = name.match(re)
    if (m) {
      try {
        const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4] || '00'}:${m[5] || '00'}:00Z`)
        if (!isNaN(d.getTime())) return d
      } catch { continue }
    }
  }
  return null
}

// -- Fetch raw file content ------------------------------------
async function fetchFileContent(
  fs: Record<string, unknown>,
  transport: string,
  filePath: string
): Promise<Buffer> {
  if (transport === 'local') {
    const { readFile } = await import('fs/promises')
    // Re-assert containment on the actual file read: a symlink inside the share
    // (or a path smuggled via the file list) must not escape the granted root.
    const safe = await assertWithinShare(fs.share_path as string, filePath)
    return readFile(safe)
  }
  if (transport === 's3') {
    const endpoint  = (fs.endpoint_url as string) || 'https://s3.amazonaws.com'
    const url       = `${endpoint.replace(/\/$/, '')}/${fs.bucket}/${filePath}`
    const accessKey = fs.access_key_id as string
    const secretKey = fs.secret_key_enc ? decrypt(fs.secret_key_enc as string) : ''
    if (!accessKey || !secretKey) throw new Error('S3 read failed: missing access_key_id or secret_key on file server')
    const res = await s3SignedFetch('GET', url, accessKey, secretKey)
    if (!res.ok) throw new Error(`S3 read failed: ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  }
  if (transport === 'sftp') {
    const ssh2 = await import('ssh2').catch(() => null)
    if (!ssh2) throw new Error('SFTP read failed: ssh2 package not installed')
    const { Client } = ssh2
    const password = fs.password_enc ? decrypt(fs.password_enc as string) : ''
    return await new Promise<Buffer>((resolve, reject) => {
      const conn = new Client()
      conn.on('ready', () => {
        conn.sftp((err, sftp) => {
          if (err) { conn.end(); return reject(err) }
          const chunks: Buffer[] = []
          const stream = sftp.createReadStream(filePath)
          stream.on('data', (c: Buffer) => chunks.push(c))
          stream.on('end', () => { conn.end(); resolve(Buffer.concat(chunks)) })
          stream.on('error', (e: Error) => { conn.end(); reject(e) })
        })
      })
      .on('error', reject)
      .connect({
        host:     fs.host as string,
        port:     (fs.port as number) || 22,
        username: fs.username as string,
        password,
      })
    })
  }
  if (transport === 'sharepoint') {
    // filePath here is the pre-signed download URL returned by listSharePointFiles
    const token = await getSharePointToken(fs)
    // If filePath is a full URL (download URL), fetch directly; otherwise resolve via Graph
    const isUrl = filePath.startsWith('https://')
    const fetchUrl = isUrl
      ? filePath
      : (() => {
          const siteUrl = (fs.endpoint_url as string) || (fs.host as string) || ''
          const folder  = (fs.sub_path as string) || (fs.share_path as string) || ''
          const relativePath = folder ? `${folder}/${filePath}` : filePath
          return `https://graph.microsoft.com/v1.0/sites/__placeholder__/drive/root:/${encodeURIComponent(relativePath)}:/content`
        })()
    const res = await fetch(fetchUrl, {
      headers: isUrl ? {} : { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30000),
    })
    if (!res.ok) throw new Error(`SharePoint file fetch failed (${res.status}): ${filePath}`)
    return Buffer.from(await res.arrayBuffer())
  }
  // SMB still unimplemented
  throw new Error(`Direct file reading for ${transport.toUpperCase()} requires native client (samba/smbclient).`)
}

// -- Parse file content by extension --------------------------
// Extract a plain-text representation of an uploaded file, for inlining into a
// chat message. Reuses parseFileContent (pdf-parse / xlsx / csv / json / xml /
// text) and flattens its structured result to text, so chat attachments and the
// file-server tool share one extraction path. Returns '' if nothing usable.
export async function extractFileText(buf: Buffer, filename: string, maxChars = 12000): Promise<string> {
  const ext = filename.split('.').pop()?.toLowerCase() || ''
  // Plain text types: decode directly.
  if (['txt', 'md', 'log'].includes(ext)) {
    return buf.toString('utf8').slice(0, maxChars)
  }
  // DOCX / PPTX: prefer the MarkItDown sidecar — it returns clean Markdown with
  // TABLES and headings preserved, which the model reasons over far better than a
  // flat run of text. Fall back to the dependency-free jszip text extraction below
  // if the sidecar is unavailable, so chat attachments never hard-depend on it.
  if (ext === 'docx' || ext === 'pptx') {
    const md = await convertViaMarkItDown(buf, filename)
    if (md && md.trim()) return md.slice(0, maxChars)
    try {
      const JSZip = (await import('jszip')).default
      const zip = await JSZip.loadAsync(buf)
      const decode = (s: string) => s
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      if (ext === 'docx') {
        const doc = zip.file('word/document.xml')
        if (!doc) return '(docx: no document.xml found)'
        const xml = await doc.async('string')
        const parts = [...xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m => decode(m[1]))
        // paragraph breaks: <w:p> boundaries become newlines
        const text = parts.join('').length
          ? xml.split(/<\/w:p>/).map(p => [...p.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m => decode(m[1])).join('')).filter(Boolean).join('\n')
          : ''
        return text.slice(0, maxChars) || '(docx parsed but no text found)'
      } else {
        // PPTX: iterate slides in order, label each.
        const slideNames = Object.keys(zip.files)
          .filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
          .sort((a, b) => (parseInt(a.match(/slide(\d+)/)![1]) - parseInt(b.match(/slide(\d+)/)![1])))
        if (!slideNames.length) return '(pptx: no slides found)'
        const out: string[] = []
        for (const name of slideNames) {
          const xml = await zip.file(name)!.async('string')
          const parts = [...xml.matchAll(/<a:t[^>]*>([^<]*)<\/a:t>/g)].map(m => decode(m[1])).filter(Boolean)
          if (parts.length) out.push(`[Slide ${name.match(/slide(\d+)/)![1]}]\n${parts.join('\n')}`)
        }
        return out.join('\n\n').slice(0, maxChars) || '(pptx parsed but no text found)'
      }
    } catch (e) {
      return `(could not extract ${ext}: ${(e as Error).message})`
    }
  }
  let parsed: Record<string, unknown>
  try {
    parsed = await parseFileContent(buf, filename, 500, undefined)
  } catch (e) {
    return `(could not extract ${ext || 'file'}: ${(e as Error).message})`
  }
  // Clean Markdown from the MarkItDown sidecar (pdf/html/xlsx) — preserves tables
  // and structure, best for inference. Return it directly rather than JSON-dumping
  // the whole parse result (which would bury the content among metadata keys).
  if (typeof parsed.content === 'string' && parsed.content.trim() && parsed.content_type === 'markdown') {
    return (parsed.content as string).slice(0, maxChars)
  }
  // Prefer an explicit text field (pdf/xml); otherwise serialise structured data
  // (csv/xlsx/json rows) compactly.
  if (typeof parsed.text === 'string' && parsed.text.trim()) {
    return (parsed.text as string).slice(0, maxChars)
  }
  if (parsed.note && !parsed.data && !parsed.sheets) {
    return String(parsed.note)
  }
  try {
    const payload = parsed.data ?? parsed.sheets ?? parsed
    const json = JSON.stringify(payload, null, 0)
    return json.slice(0, maxChars)
  } catch {
    return ''
  }
}

// Convert a document to Markdown via the stats sidecar's MarkItDown /convert endpoint.
// Returns the markdown string, or null on ANY failure (sidecar down, timeout, error) —
// callers then fall back to the built-in extractor. Bounded timeout so a slow sidecar
// never stalls file reading. Used by both editions (Personal local folders + Enterprise
// file servers).
async function convertViaMarkItDown(buf: Buffer, filename: string): Promise<string | null> {
  const statsUrl = process.env.STATS_SIDECAR_URL || 'http://localhost:8001'
  try {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(buf)]), filename)
    form.append('filename', filename)
    const res = await fetch(`${statsUrl}/convert`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(45000),
    })
    if (!res.ok) return null
    const data = await res.json() as { ok?: boolean; markdown?: string }
    if (data.ok && typeof data.markdown === 'string' && data.markdown.trim()) {
      return data.markdown
    }
    return null
  } catch {
    return null
  }
}

async function parseFileContent(
  buf: Buffer,
  filename: string,
  maxRows: number,
  extract?: string
): Promise<Record<string, unknown>> {
  const ext = filename.split('.').pop()?.toLowerCase() || ''

  // Document formats (PDF/Word/PowerPoint/HTML): prefer MarkItDown in the stats
  // sidecar, which produces clean, token-efficient Markdown and — critically —
  // preserves TABLES as Markdown tables (vital for table-heavy industrial reports).
  // Falls through to the built-in extractor below if the sidecar is unavailable, so
  // file reading NEVER hard-depends on it (matters most for Enterprise file servers).
  // CSV/JSON/XML keep their structured parsing (more useful as data than as prose);
  // Excel goes to the sidecar only when no specific sheet was requested.
  const sidecarFormats = ['pdf', 'docx', 'pptx', 'html', 'htm']
  const useSidecar = sidecarFormats.includes(ext) || (ext === 'xlsx' && !extract) || (ext === 'xls' && !extract)
  if (useSidecar) {
    const md = await convertViaMarkItDown(buf, filename)
    if (md !== null) {
      return { content_type: 'markdown', format: ext, converter: 'markitdown', content: md, size_chars: md.length }
    }
    // else: fall through to the built-in extractor for this ext
  }

  if (ext === 'csv') {
    const text  = buf.toString('utf8')
    const { parseCsv } = await import('./csv-parse')
    // Parse everything, return up to maxRows: row_count is the file's TRUE row count and
    // truncated says when rows were cut (it used to report the cut count as the total).
    const { headers, rows: all } = parseCsv(text, Number.MAX_SAFE_INTEGER)
    const rows = all.slice(0, maxRows)
    return { content_type: 'tabular', rows, row_count: all.length, columns: headers, ...(all.length > rows.length ? { truncated: true } : {}) }
  }

  if (ext === 'json') {
    const data = JSON.parse(buf.toString('utf8'))
    if (extract) {
      const parts  = extract.split('.')
      let current: unknown = data
      for (const p of parts) current = (current as Record<string, unknown>)[p]
      const arr = Array.isArray(current) ? current.slice(0, maxRows) : current
      const n = Array.isArray(current) ? current.length : null
      return { content_type: 'json', data: arr, ...(n != null ? { row_count: n } : {}), ...(n != null && n > maxRows ? { truncated: true } : {}) }
    }
    const n = Array.isArray(data) ? data.length : null
    return { content_type: 'json', data: Array.isArray(data) ? data.slice(0, maxRows) : data, ...(n != null ? { row_count: n } : {}), ...(n != null && n > maxRows ? { truncated: true } : {}) }
  }

  if (ext === 'xml') {
    const text = buf.toString('utf8')
    // Return trimmed XML text -- agent can parse element names from it
    return { content_type: 'xml', text: text.slice(0, 8000), size_chars: text.length }
  }

  if (ext === 'pdf') {
    // Real PDF text extraction via pdf-parse 1.x. We import 'pdf-parse/lib/pdf-parse.js'
    // directly to bypass the package's index.js, which has a debug block that
    // tries to read a hardcoded test PDF when module.parent is undefined
    // (always the case under dynamic import / bundled environments). Going
    // straight to lib/pdf-parse.js gives us the parser function with no init
    // side effects, no worker file resolution, and no native bindings — runs
    // identically in local dev, Docker, and Vercel.
    try {
      const pdfParseMod = await import('pdf-parse/lib/pdf-parse.js').catch(() => null) as { default?: (b: Buffer) => Promise<{ text: string; numpages: number }> } | null
      const pdfParse = pdfParseMod?.default
      if (!pdfParse) throw new Error('pdf-parse not installed')
      // pdf.js 1.10 (inside pdf-parse) can fail a valid, small PDF with "bad XRef entry" the first time it parses in a
      // process and succeed on the next attempt (measured: every later attempt succeeds). Try twice more before failing.
      let result: { text: string; numpages: number } | undefined
      for (let attempt = 0; ; attempt++) {
        try { result = await pdfParse(buf); break }
        catch (e) { if (attempt >= 2 || !/XRef|Invalid number|xref/i.test(String((e as Error)?.message))) throw e }
      }
      const text = (result.text || '').trim()
      if (!text) {
        return {
          content_type: 'pdf',
          size_bytes:   buf.length,
          page_count:   result.numpages,
          note:         'PDF parsed but no extractable text found — likely an image-only / scanned PDF.',
        }
      }
      return {
        content_type: 'pdf',
        size_bytes:   buf.length,
        page_count:   result.numpages,
        text:         text.slice(0, 12000),
        text_truncated: text.length > 12000,
        size_chars:   text.length,
      }
    } catch (e) {
      return {
        content_type: 'pdf',
        size_bytes:   buf.length,
        note:         `PDF text extraction failed: ${e instanceof Error ? e.message : String(e)}`,
      }
    }
  }

  if (ext === 'xlsx' || ext === 'xls') {
    // Real Excel parsing via SheetJS xlsx. Returns up to maxRows from each
    // sheet, with header inference. Multi-sheet workbooks return a sheets[]
    // array; single-sheet workbooks return rows/columns directly for
    // simpler downstream handling.
    try {
      const xlsxMod = await import('xlsx').catch(() => null) as typeof import('xlsx') | null
      if (!xlsxMod) throw new Error('xlsx package not installed')
      const wb = xlsxMod.read(buf, { type: 'buffer', cellDates: true })
      const sheetNames = wb.SheetNames
      const sheets = sheetNames.map(name => {
        const ws = wb.Sheets[name]
        const json = xlsxMod.utils.sheet_to_json(ws, { defval: null, raw: false }) as Record<string, unknown>[]
        const capped = json.slice(0, maxRows)
        const columns = capped.length ? Object.keys(capped[0]) : []
        return { sheet: name, row_count: json.length, columns, rows: capped, truncated: json.length > maxRows }
      })
      if (sheets.length === 1) {
        const only = sheets[0]
        return {
          content_type: 'excel',
          size_bytes:   buf.length,
          sheet:        only.sheet,
          row_count:    only.row_count,
          columns:      only.columns,
          rows:         only.rows,
          truncated:    only.truncated,
        }
      }
      return {
        content_type: 'excel',
        size_bytes:   buf.length,
        sheet_count:  sheets.length,
        sheets,
      }
    } catch (e) {
      return {
        content_type: 'excel',
        size_bytes:   buf.length,
        note:         `Excel parsing failed: ${e instanceof Error ? e.message : String(e)}`,
      }
    }
  }

  if (['jpeg', 'jpg', 'png', 'webp'].includes(ext)) {
    return {
      content_type: 'image',
      format:       ext,
      size_bytes:   buf.length,
      base64:       buf.toString('base64').slice(0, 100000), // first 100KB of base64
    }
  }

  // Default: return as text
  const text = buf.toString('utf8')
  return { content_type: 'text', text: text.slice(0, 8000), size_chars: text.length }
}

// -- Airbyte tool -----------------------------------------------
// ── Data-source health check ──────────────────────────────────────────────
// A deterministic, bounded "are my sources accessible?" probe. Replaces the
// pattern where the model fired one tool per connection in a single turn (which
// stampeded shared auth endpoints). Enumerates every configured source and
// probes each with bounded concurrency, a short timeout, and a per-probe
// backstop, then returns a structured per-source status — one shared login per
// service (single-flight), not one per connection.
type SourceStatus = 'ok' | 'auth_failed' | 'degraded' | 'down' | 'unknown'
interface SourceHealth { id: string; label: string; type: 'database' | 'api' | 'prism' | 'mcp' | 'file_server'; status: SourceStatus; latencyMs?: number; detail?: string; connections?: { id: string; label: string; base_path: string }[] }

// Connection-level failure keywords → the source is unreachable/broken. Anything
// else (e.g. a SQL syntax error from a health ping) means we DID reach it.
const CONNECTIVITY_RE = /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|getaddrinfo|ECONNRESET|connection (refused|reset|timed out|error)|connect ETIMEDOUT|timed out|timeout|aborted|unreachable|fetch failed|socket hang up|network error|refused to connect|could not connect|login failed|unauthorized|401|403/i
const isConnFailure = (msg: string) => CONNECTIVITY_RE.test(msg || '')

// Race a probe against a hard backstop so a single hanging source can't stall
// the whole health check beyond the cap.
async function raceProbe<T>(p: Promise<T>, ms: number, onTimeout: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const guard = new Promise<T>(res => { timer = setTimeout(() => res(onTimeout), ms) })
  try { return await Promise.race([p, guard]) } finally { if (timer) clearTimeout(timer) }
}

export async function checkDataSources(guardrailCtx: { allowedSources?: string[] } = {}): Promise<{ sources: SourceHealth[]; summary: { total: number; ok: number; issues: number } }> {
  const db = getDb()
  const PROBE_CAP_MS = 15000       // per-source hard backstop
  const CONCURRENCY = 6            // bounded fan-out (same ceiling as the tool runtime)
  const allow = guardrailCtx.allowedSources
  const inScope = (id: string) => !allow || allow.length === 0 || allow.includes(id)

  const [dbConns, apiSvcs, apiConnsAll, prisms, fileSrvs, mcps] = await Promise.all([
    db`SELECT id, label, dialect FROM db_connections`.catch(() => []),
    db`SELECT s.id, s.label, s.base_url, s.auth_type, s.auth_config, s.request_timeout_ms,
            (SELECT COUNT(*) FROM api_connections c WHERE c.service_id = s.id) AS conns
         FROM api_services s WHERE COALESCE(s.status,'published') = 'published'`.catch(() => []),
    db`SELECT id, service_id, label, base_path FROM api_connections ORDER BY service_id, created_at ASC`.catch(() => []),
    db`SELECT id, label, base_url, username, password_enc FROM prism_instances WHERE active = true`.catch(() => []),
    db`SELECT id, label, transport FROM file_servers`.catch(() => []),
    db`SELECT id, label, endpoint_url, transport, token_enc FROM mcp_connections WHERE enabled = true`.catch(() => []),
  ]) as [Record<string, unknown>[], Record<string, unknown>[], Record<string, unknown>[], Record<string, unknown>[], Record<string, unknown>[], Record<string, unknown>[]]

  // One probe task per source, each resolving to a SourceHealth (never throws).
  type Task = () => Promise<SourceHealth>
  const tasks: Task[] = []

  for (const c of dbConns) if (inScope(String(c.id))) tasks.push(async () => {
    const t0 = Date.now()
    const probe = (async (): Promise<SourceHealth> => {
      try {
        const r = await queryDatabase(String(c.id), 'SELECT 1') as { error?: string }
        if (r && typeof r === 'object' && r.error) {
          return { id: String(c.id), label: String(c.label), type: 'database', status: isConnFailure(r.error) ? 'down' : 'ok', latencyMs: Date.now() - t0, detail: isConnFailure(r.error) ? r.error : 'reachable' }
        }
        return { id: String(c.id), label: String(c.label), type: 'database', status: 'ok', latencyMs: Date.now() - t0, detail: `${c.dialect} reachable` }
      } catch (e) {
        const m = e instanceof Error ? e.message : 'failed'
        return { id: String(c.id), label: String(c.label), type: 'database', status: isConnFailure(m) ? 'down' : 'ok', latencyMs: Date.now() - t0, detail: m }
      }
    })()
    return raceProbe(probe, PROBE_CAP_MS, { id: String(c.id), label: String(c.label), type: 'database', status: 'down', latencyMs: PROBE_CAP_MS, detail: 'probe timed out' })
  })

  // Per-service connection catalog: the agent/chat needs these ids + base_paths to call
  // call_api. Cap per service so a tenant with hundreds of groups can't flood the result.
  const CONN_CAP_PER_SVC = 40
  const connsBySvc = new Map<string, { id: string; label: string; base_path: string }[]>()
  for (const c of apiConnsAll) {
    const sid = String(c.service_id)
    const arr = connsBySvc.get(sid) || []
    if (arr.length < CONN_CAP_PER_SVC) arr.push({ id: String(c.id), label: String(c.label || ''), base_path: String(c.base_path || '') })
    connsBySvc.set(sid, arr)
  }
  for (const s of apiSvcs) if (inScope(String(s.id))) tasks.push(async () => {
    const conns = connsBySvc.get(String(s.id)) || []
    const probe = (async (): Promise<SourceHealth> => {
      const label = `${s.label}${Number(s.conns) ? ` (${s.conns} connection${Number(s.conns) === 1 ? '' : 's'})` : ''}`
      try {
        const r = await runCandidateProbe({ cacheKey: String(s.id), baseUrl: String(s.base_url), authType: String(s.auth_type || ''), authConfig: parseAuthConfig(String(s.auth_config || '{}')), method: 'GET', path: '/', ssrf: 'off', timeoutMs: Math.min(Number(s.request_timeout_ms) || 12000, 14000) })
        const status: SourceStatus = r.ok ? 'ok'
          : r.status === 0 ? (isConnFailure(r.error || '') ? 'down' : 'auth_failed')
          : (r.status === 401 || r.status === 403) ? 'auth_failed'
          : r.status >= 500 ? 'degraded' : 'ok'
        return { id: String(s.id), label, type: 'api', status, latencyMs: r.latencyMs, detail: r.error || `HTTP ${r.status}`, connections: conns }
      } catch (e) {
        return { id: String(s.id), label, type: 'api', status: 'down', detail: e instanceof Error ? e.message : 'failed', connections: conns }
      }
    })()
    return raceProbe(probe, PROBE_CAP_MS, { id: String(s.id), label: String(s.label), type: 'api', status: 'down', latencyMs: PROBE_CAP_MS, detail: 'probe timed out', connections: conns })
  })

  for (const p of prisms) if (inScope(String(p.id))) tasks.push(async () => {
    const t0 = Date.now()
    const probe = (async (): Promise<SourceHealth> => {
      try {
        const base = String(p.base_url).replace(/\/$/, '')
        const authConfig = { username: String(p.username || ''), password: p.password_enc ? decrypt(String(p.password_enc)) : '' }
        const r = await getPrismToken(String(p.id), base, authConfig, 12000)
        return { id: String(p.id), label: String(p.label), type: 'prism', status: r.ok ? 'ok' : (isConnFailure((r as { error: string }).error) ? 'down' : 'auth_failed'), latencyMs: Date.now() - t0, detail: r.ok ? 'authenticated' : (r as { error: string }).error }
      } catch (e) {
        return { id: String(p.id), label: String(p.label), type: 'prism', status: 'down', latencyMs: Date.now() - t0, detail: e instanceof Error ? e.message : 'failed' }
      }
    })()
    return raceProbe(probe, PROBE_CAP_MS, { id: String(p.id), label: String(p.label), type: 'prism', status: 'down', latencyMs: PROBE_CAP_MS, detail: 'probe timed out' })
  })

  for (const m of mcps) if (inScope(String(m.id))) tasks.push(async () => {
    const t0 = Date.now()
    const probe = (async (): Promise<SourceHealth> => {
      try {
        const mToken = (m as { token_enc?: string | null }).token_enc
        const r = await testMcpEndpoint(String(m.endpoint_url), mToken ? decrypt(mToken) : undefined, ((m as { transport?: string }).transport as McpTransport) || 'http')
        return { id: String(m.id), label: String(m.label), type: 'mcp', status: r.ok ? 'ok' : (isConnFailure(r.error || '') ? 'down' : 'degraded'), latencyMs: Date.now() - t0, detail: r.ok ? `${r.tools?.length ?? 0} tools` : (r.error || 'unreachable') }
      } catch (e) {
        return { id: String(m.id), label: String(m.label), type: 'mcp', status: 'down', latencyMs: Date.now() - t0, detail: e instanceof Error ? e.message : 'failed' }
      }
    })()
    return raceProbe(probe, PROBE_CAP_MS, { id: String(m.id), label: String(m.label), type: 'mcp', status: 'down', latencyMs: PROBE_CAP_MS, detail: 'probe timed out' })
  })

  for (const f of fileSrvs) if (inScope(String(f.id))) tasks.push(async () => {
    const t0 = Date.now()
    const probe = (async (): Promise<SourceHealth> => {
      try {
        const r = await listAllFiles(String(f.id)) as { error?: string }
        if (r && typeof r === 'object' && r.error) return { id: String(f.id), label: String(f.label), type: 'file_server', status: isConnFailure(r.error) ? 'down' : 'degraded', latencyMs: Date.now() - t0, detail: r.error }
        return { id: String(f.id), label: String(f.label), type: 'file_server', status: 'ok', latencyMs: Date.now() - t0, detail: `${f.transport} reachable` }
      } catch (e) {
        const m = e instanceof Error ? e.message : 'failed'
        return { id: String(f.id), label: String(f.label), type: 'file_server', status: isConnFailure(m) ? 'down' : 'degraded', latencyMs: Date.now() - t0, detail: m }
      }
    })()
    return raceProbe(probe, Math.min(PROBE_CAP_MS, 9000), { id: String(f.id), label: String(f.label), type: 'file_server', status: 'unknown', latencyMs: 9000, detail: 'probe timed out (list may be large) — test it in Settings → Data sources' })
  })

  const sources = await mapLimit(tasks, CONCURRENCY, (t) => t())
  const ok = sources.filter(s => s.status === 'ok').length
  return { sources, summary: { total: sources.length, ok, issues: sources.length - ok } }
}

async function queryAirbyte(action: string, instanceId?: string, connectionId?: string): Promise<unknown> {
  const sql = getDb()

  // Get instance
  let instances: Record<string, unknown>[]
  try {
    instances = await sql`SELECT id, label, url, username, password_enc, workspace_id FROM airbyte_instances WHERE active = true ORDER BY created_at ASC`
  } catch {
    return { error: 'No Airbyte instances configured. Go to Settings > Airbyte to connect one.' }
  }

  if (!instances.length) return { error: 'No Airbyte instances configured. Go to Settings > Airbyte to connect one.' }

  const inst = instanceId ? instances.find(i => i.id === instanceId) || instances[0] : instances[0]
  const base = (inst.url as string).replace(/\/$/, '')
  const password = inst.password_enc ? decrypt(inst.password_enc as string) : 'password'

  // Detect abctl (OAuth2) vs Docker Compose (Basic auth) — same logic as airbyte/route.ts
  const looksLikeAbctl = (inst.username as string).includes('@') || (password.length > 20 && password !== 'password')

  async function getAirbyteAuthHeader(): Promise<string> {
    if (!looksLikeAbctl) {
      return 'Basic ' + Buffer.from(`${inst.username}:${password}`).toString('base64')
    }
    // OAuth2 token exchange for abctl
    const clientId = (inst as Record<string,unknown>).client_id as string || inst.username as string
    const clientSecret = (inst as Record<string,unknown>).client_secret_enc
      ? decrypt((inst as Record<string,unknown>).client_secret_enc as string)
      : password
    const urls = [
      `${base}/api/v1/applications/token`,
      `${base}/api/public/v1/applications/token`,
    ]
    for (const url of urls) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_id: clientId, client_secret: clientSecret }),
          signal: AbortSignal.timeout(8000),
        })
        if (res.ok) {
          const data = await res.json() as { access_token: string }
          return `Bearer ${data.access_token}`
        }
      } catch {}
    }
    // Fall back to basic auth if OAuth fails
    return 'Basic ' + Buffer.from(`${inst.username}:${password}`).toString('base64')
  }

  const authHeader = await getAirbyteAuthHeader()

  async function ab(path: string, body?: unknown) {
    const urls = [`${base}/api/public/v1${path}`, `${base}/api/v1${path}`]
    for (const url of urls) {
      try {
        const r = await fetch(url, {
          method: body !== undefined ? 'POST' : 'GET',
          headers: { 'Content-Type': 'application/json', 'Authorization': authHeader },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(8000),
        })
        if (r.ok) return r.json()
      } catch {}
    }
    throw new Error(`Cannot reach Airbyte at ${base}`)
  }

  const workspaceId = inst.workspace_id as string | null

  if (action === 'list_sources') {
    const data = await ab('/sources/list', { workspaceId: workspaceId || '' })
    const sources = data.sources || data.data || []
    return {
      airbyte_instance: inst.label,
      source_count: sources.length,
      sources: sources.map((s: Record<string, unknown>) => ({
        id: s.sourceId || s.id,
        name: s.name,
        type: s.sourceName || s.sourceDefinitionId,
        status: s.status || 'active',
      }))
    }
  }

  if (action === 'list_connections') {
    const data = await ab('/connections/list', { workspaceId: workspaceId || '' })
    const conns = data.connections || data.data || []
    return {
      airbyte_instance: inst.label,
      connection_count: conns.length,
      connections: conns.map((c: Record<string, unknown>) => ({
        id: c.connectionId || c.id,
        name: c.name,
        status: c.status,
        schedule: (c.schedule as Record<string, unknown>)?.scheduleType || 'manual',
        streams: ((c.syncCatalog as Record<string, unknown>)?.streams as unknown[] || []).length,
      }))
    }
  }

  if (action === 'check_jobs') {
    const body: Record<string, unknown> = { configTypes: ['sync'], pagination: { pageSize: 5, rowOffset: 0 } }
    if (connectionId) body.connectionId = connectionId
    const data = await ab('/jobs/list', body)
    const jobs = data.jobs || data.data || []
    return {
      airbyte_instance: inst.label,
      recent_jobs: jobs.map((j: Record<string, unknown>) => {
        const job = (j.job || j) as Record<string, unknown>
        return {
          id: job.id,
          status: job.status,
          created: new Date((job.createdAt as number) * 1000).toISOString(),
          duration_min: Math.round(((job.updatedAt as number) - (job.createdAt as number)) / 60),
        }
      })
    }
  }

  if (action === 'trigger_sync') {
    if (!connectionId) return { error: 'connection_id required for trigger_sync' }
    const data = await ab('/connections/sync', { connectionId })
    return { ok: true, message: 'Sync triggered', job: data.job || data }
  }

  return { error: `Unknown action: ${action}` }
}

// ============================================================
// Schema cache + introspection (Bug 4.5 fix)
// ============================================================
//
// Pre-computes a lightweight schema summary per connection so the chat
// system prompt can include table/column hints — eliminating the 3-7
// schema-discovery tool calls Claude used to burn at the start of every
// conversation.
//
// Storage: app DB table `connection_schemas (connection_id TEXT PK,
// schema_json TEXT, fetched_at TEXT)` (created in lib/setup.ts).
//
// Refresh policy:
//   - Lazy: chat route calls getOrFetchSchema(); if stale (>24h) it
//     kicks off a background refresh and returns the stale copy.
//   - Eager: connections route calls refreshSchemaInBackground() on
//     create/update.
//   - Invalidation: connections route calls invalidateSchema() on
//     update/delete.

export type CachedSchema = {
  connection_id: string
  dialect: string
  fetched_at: string
  tables?: Array<{
    schema?: string
    name: string
    columns: Array<{ name: string; type: string; pk?: boolean }>
  }>
  measurements?: Array<{ name: string; tag_keys: string[]; field_keys: Array<{ name: string; type: string }> }>
  collections?: Array<{ name: string; sample_keys: Array<{ name: string; type: string }> }>
  truncated?: boolean
  error?: string
}

// Flatten a CachedSchema into the { object_key, data_type } field list used for drift
// detection + fingerprinting. Covers SQL tables, InfluxDB measurements and Mongo
// collections, keyed the same way the semantic dictionary keys them (schema-qualified
// for non-public SQL schemas, e.g. `plant.machines.scrap_count`).
export function extractSchemaFields(schema: CachedSchema | null): SchemaField[] {
  const out: SchemaField[] = []
  if (!schema) return out
  for (const t of schema.tables || []) {
    const tn = t.schema && t.schema !== 'public' ? `${t.schema}.${t.name}` : t.name
    for (const c of t.columns || []) out.push({ object_key: `${tn}.${c.name}`, data_type: String(c.type ?? '') })
  }
  for (const m of schema.measurements || []) {
    for (const f of m.field_keys || []) out.push({ object_key: `${m.name}.${f.name}`, data_type: String(f.type ?? '') })
  }
  for (const col of schema.collections || []) {
    for (const k of col.sample_keys || []) out.push({ object_key: `${col.name}.${k.name}`, data_type: String(k.type ?? '') })
  }
  return out
}

const SCHEMA_TTL_MS    = 24 * 60 * 60 * 1000
const MAX_TABLES       = 40
const MAX_COLS_PER_TBL = 30
const MAX_MEASUREMENTS = 30
const MAX_COLLECTIONS  = 30
const MAX_TAG_KEYS     = 20
const MAX_FIELD_KEYS   = 30

// Track in-flight refreshes so concurrent chat requests don't all kick
// off the same introspection.
const inFlight = new Map<string, Promise<CachedSchema>>()

export async function getCachedSchema(connectionId: string): Promise<CachedSchema | null> {
  const sql = getDb()
  try {
    const rows = await sql`SELECT schema_json, fetched_at FROM connection_schemas WHERE connection_id = ${connectionId}`
    if (!rows.length) return null
    const r = rows[0] as { schema_json: string | CachedSchema; fetched_at: string }
    // lib/db.ts auto-parses TEXT columns that look like JSON on the SQLite path,
    // so schema_json may arrive as a string (Postgres/Neon) or a pre-parsed
    // object (SQLite local). Handle both.
    try {
      const parsed = (typeof r.schema_json === 'string'
        ? JSON.parse(r.schema_json)
        : r.schema_json) as CachedSchema
      parsed.fetched_at = r.fetched_at
      return parsed
    } catch { return null }
  } catch { return null }
}

async function saveCachedSchema(schema: CachedSchema): Promise<void> {
  const sql = getDb()
  const payload = JSON.stringify(schema)
  const now = new Date().toISOString()
  // Portable upsert (works in SQLite + Neon): delete then insert.
  try {
    await sql`DELETE FROM connection_schemas WHERE connection_id = ${schema.connection_id}`
    await sql`INSERT INTO connection_schemas (connection_id, schema_json, fetched_at) VALUES (${schema.connection_id}, ${payload}, ${now})`
  } catch { /* table might not exist yet */ }
}

export async function invalidateSchema(connectionId: string): Promise<void> {
  const sql = getDb()
  try { await sql`DELETE FROM connection_schemas WHERE connection_id = ${connectionId}` }
  catch { /* ignore */ }
  inFlight.delete(connectionId)
}

function isFresh(s: CachedSchema | null, ttlMs: number = SCHEMA_TTL_MS): boolean {
  if (!s || !s.fetched_at) return false
  const ts = Date.parse(s.fetched_at)
  if (isNaN(ts)) return false
  return Date.now() - ts < ttlMs
}

/**
 * Returns the cached schema if fresh; otherwise returns the stale copy
 * (or null) and kicks off a background refresh. Never blocks the caller
 * for long. Safe to call from request hot paths.
 */
export async function getOrFetchSchema(connectionId: string): Promise<CachedSchema | null> {
  const cached = await getCachedSchema(connectionId)
  const ttlMs = (await (await import('./source-limits')).getLimits()).schema_refresh_hours * 3_600_000
  if (isFresh(cached, ttlMs)) return cached

  // Stale or missing — kick off background refresh (deduped).
  if (!inFlight.has(connectionId)) {
    const p = introspectSchema(connectionId)
      .then(async s => { await saveCachedSchema(s); if (!s.error) { try { await recordSchemaState('database', connectionId, extractSchemaFields(s)) } catch { /* best-effort */ } } return s })
      .catch(e => ({
        connection_id: connectionId,
        dialect: 'unknown',
        fetched_at: new Date().toISOString(),
        error: String(e?.message || e),
      } as CachedSchema))
      .finally(() => { inFlight.delete(connectionId) })
    inFlight.set(connectionId, p)
  }
  // Return whatever we have (stale or null) — don't block the chat request.
  return cached
}

/**
 * Eager refresh — fire-and-forget. Called from the connections route on
 * create/update so the cache is warm by the time the user opens chat.
 */
export function refreshSchemaInBackground(connectionId: string): void {
  if (inFlight.has(connectionId)) return
  const p = introspectSchema(connectionId)
    .then(async s => { await saveCachedSchema(s); if (!s.error) { try { await recordSchemaState('database', connectionId, extractSchemaFields(s)) } catch { /* best-effort */ } } return s })
    .catch(e => ({
      connection_id: connectionId,
      dialect: 'unknown',
      fetched_at: new Date().toISOString(),
      error: String(e?.message || e),
    } as CachedSchema))
    .finally(() => { inFlight.delete(connectionId) })
  inFlight.set(connectionId, p)
}

/**
 * Synchronous schema refresh for the manual "Refresh schema" action: invalidate the
 * cache, introspect the live schema now, persist it, and record drift. Returns the
 * detected diff so the caller can report it. (getOrFetchSchema only refreshes in the
 * background; this blocks so the UI can show the result immediately — closing the
 * up-to-24h cache window on demand.)
 */
export async function refreshSchemaNow(connectionId: string): Promise<{ ok: boolean; diff?: SchemaDiff; error?: string }> {
  await invalidateSchema(connectionId)
  const s = await introspectSchema(connectionId)
  if (s.error) return { ok: false, error: s.error }
  await saveCachedSchema(s)
  const diff = await recordSchemaState('database', connectionId, extractSchemaFields(s))
  return { ok: true, diff }
}

/**
 * Discover the schema of a single connection. Dispatches per dialect using
 * the same connection-loading conventions as queryDatabase().
 */
export async function introspectSchema(connectionId: string): Promise<CachedSchema> {
  const db = getDb()
  const rows = await db`SELECT * FROM db_connections WHERE id=${connectionId}`
  if (!rows.length) {
    return {
      connection_id: connectionId, dialect: 'unknown',
      fetched_at: new Date().toISOString(), error: 'connection not found',
    }
  }
  const conn = { ...(rows[0] as Record<string, unknown>) }
  const dialect = (conn.dialect as string) || 'postgres'
  const stamp = () => new Date().toISOString()
  // Configurable caps (Settings → Data sources → Limits, or this connection's override). These local
  // names shadow the module defaults so every engine below uses the source's own values.
  const lim = await (await import('./source-limits')).getLimits(conn as { limits_json?: unknown })
  const MAX_TABLES = lim.schema_max_tables
  const MAX_COLS_PER_TBL = lim.schema_max_columns
  conn.query_timeout_ms = (await import('./source-limits')).effectiveQueryTimeoutMs(conn, lim)
  conn.entra_connect_timeout_ms = lim.entra_connect_timeout_s * 1000

  try {
    // -- PostgreSQL ---------------------------------------------
    if (dialect === 'postgres' || dialect === 'redshift') {
      let entry = pgPools.get(connectionId)
      if (!entry) {
        const connStr = decryptConnStr(conn) ||
          `postgresql://${conn.username}:${decrypt(conn.password_enc as string)}@${conn.host}:${conn.port}/${conn.database_name}`
        const pool = new Pool({
          connectionString: connStr,
          max: (conn.pool_max as number) || 5,
          connectionTimeoutMillis: (conn.connect_timeout_ms as number) || 5000,
          statement_timeout: (conn.query_timeout_ms as number) || 30000,
          ssl: getSslConfig(conn),
        })
        entry = { pool, lastUsed: Date.now() }
        pgPools.set(connectionId, entry)
      }
      entry.lastUsed = Date.now()
      // schema_name may name ONE schema, SEVERAL (comma/;/newline separated), or '*' for all
      // user schemas. A specific list filters table_schema = ANY(list); '*' or empty = all.
      const schemaList = String(conn.schema_name || 'public')
        .split(/[,;\n]+/).map(s => s.replace(/["';`]/g, '').trim()).filter(Boolean)
      const wildcard = schemaList.length === 0 || schemaList.includes('*')
      const tables = await entry.pool.query(
        `SELECT table_schema, table_name
           FROM information_schema.tables
          WHERE table_type='BASE TABLE'
            AND table_schema NOT IN ('pg_catalog','information_schema')
            AND ($1::boolean OR table_schema = ANY($2::text[]))
          ORDER BY table_schema, table_name LIMIT ${MAX_TABLES + 1}`,
        [wildcard, schemaList],
      )
      const truncated = tables.rows.length > MAX_TABLES
      const out: CachedSchema['tables'] = []
      for (const t of tables.rows.slice(0, MAX_TABLES)) {
        const cols = await entry.pool.query(
          `SELECT c.column_name, c.data_type,
                  EXISTS(
                    SELECT 1 FROM information_schema.table_constraints tc
                    JOIN information_schema.key_column_usage kcu
                      ON tc.constraint_name=kcu.constraint_name AND tc.table_schema=kcu.table_schema
                    WHERE tc.constraint_type='PRIMARY KEY'
                      AND tc.table_schema=c.table_schema AND tc.table_name=c.table_name
                      AND kcu.column_name=c.column_name
                  ) AS is_pk
             FROM information_schema.columns c
            WHERE c.table_schema=$1 AND c.table_name=$2
            ORDER BY c.ordinal_position LIMIT ${MAX_COLS_PER_TBL}`,
          [t.table_schema, t.table_name],
        )
        out.push({
          schema: t.table_schema, name: t.table_name,
          columns: cols.rows.map((r: { column_name: string; data_type: string; is_pk: boolean }) => ({
            name: r.column_name, type: r.data_type, pk: !!r.is_pk,
          })),
        })
      }
      return { connection_id: connectionId, dialect, fetched_at: stamp(), tables: out, truncated }
    }

    // -- MySQL --------------------------------------------------
    if (dialect === 'mysql') {
      const pool = await getMysqlPool(connectionId, conn)
      const dbName = conn.database_name as string
      const [tRowsRaw] = await pool.execute(
        `SELECT TABLE_NAME FROM information_schema.tables
          WHERE TABLE_SCHEMA = ? AND TABLE_TYPE='BASE TABLE'
          ORDER BY TABLE_NAME LIMIT ${MAX_TABLES + 1}`,
        [dbName],
      )
      const tRows = tRowsRaw as Array<{ TABLE_NAME: string }>
      const truncated = tRows.length > MAX_TABLES
      const out: CachedSchema['tables'] = []
      for (const t of tRows.slice(0, MAX_TABLES)) {
        const [cRowsRaw] = await pool.execute(
          `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_KEY
             FROM information_schema.columns
            WHERE TABLE_SCHEMA=? AND TABLE_NAME=?
            ORDER BY ORDINAL_POSITION LIMIT ${MAX_COLS_PER_TBL}`,
          [dbName, t.TABLE_NAME],
        )
        const cRows = cRowsRaw as Array<{ COLUMN_NAME: string; DATA_TYPE: string; COLUMN_KEY: string }>
        out.push({
          schema: dbName, name: t.TABLE_NAME,
          columns: cRows.map(c => ({ name: c.COLUMN_NAME, type: c.DATA_TYPE, pk: c.COLUMN_KEY === 'PRI' })),
        })
      }
      return { connection_id: connectionId, dialect, fetched_at: stamp(), tables: out, truncated }
    }

    // -- SQL Server ---------------------------------------------
    if (dialect === 'mssql') {
      const mssql = await import('mssql')
      // Same config as queries (lib/mssql-config): a hand-built SQL-login config here ignored
      // Entra service-principal sign-in, so Fabric/Synapse/Azure SQL schemas never loaded.
      // Introspection on Fabric's first touch can be slow (capacity warm-up), so allow 60 s.
      const config = { ...buildMssqlConfig(conn), requestTimeout: Math.max(Number(conn.query_timeout_ms) || 30000, 60000) }
      // Own pool, not the driver's global one (see mssqlPools): closing the global pool here
      // would tear down any other query running at the same moment.
      const pool = decryptConnStr(conn)
        ? new mssql.ConnectionPool(decryptConnStr(conn)!)
        : new mssql.ConnectionPool(config as ConstructorParameters<typeof mssql.ConnectionPool>[0])
      await pool.connect()
      try {
        // Catalog views in UPPER CASE: Fabric warehouses and lakehouse SQL endpoints use a
        // case-sensitive (BIN2) collation, where `information_schema.tables` is "Invalid object
        // name". Views are included (a Fabric warehouse often exposes its gold layer as views).
        // Columns come back in ONE query for the chosen tables, not one round trip per table.
        const tRes = await pool.request().query(
          `SELECT TOP ${MAX_TABLES + 1} TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE
             FROM INFORMATION_SCHEMA.TABLES
            WHERE TABLE_TYPE IN ('BASE TABLE','VIEW')
              AND TABLE_SCHEMA NOT IN ('sys','INFORMATION_SCHEMA','queryinsights')
            ORDER BY CASE WHEN TABLE_TYPE='BASE TABLE' THEN 0 ELSE 1 END, TABLE_SCHEMA, TABLE_NAME`,
        )
        const tRows = tRes.recordset as Array<{ TABLE_SCHEMA: string; TABLE_NAME: string }>
        const truncated = tRows.length > MAX_TABLES
        const chosen = tRows.slice(0, MAX_TABLES)
        const byTable = new Map<string, Array<{ name: string; type: string }>>()
        for (const t of chosen) byTable.set(`${t.TABLE_SCHEMA}\u0000${t.TABLE_NAME}`, [])
        if (chosen.length) {
          const cRes = await pool.request().query(
            `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, ORDINAL_POSITION
               FROM INFORMATION_SCHEMA.COLUMNS
              WHERE TABLE_SCHEMA NOT IN ('sys','INFORMATION_SCHEMA','queryinsights')
              ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
          )
          for (const c of cRes.recordset as Array<{ TABLE_SCHEMA: string; TABLE_NAME: string; COLUMN_NAME: string; DATA_TYPE: string }>) {
            const list = byTable.get(`${c.TABLE_SCHEMA}\u0000${c.TABLE_NAME}`)
            if (list && list.length < MAX_COLS_PER_TBL) list.push({ name: c.COLUMN_NAME, type: c.DATA_TYPE })
          }
        }
        const out: CachedSchema['tables'] = chosen.map(t => ({ schema: t.TABLE_SCHEMA, name: t.TABLE_NAME, columns: byTable.get(`${t.TABLE_SCHEMA}\u0000${t.TABLE_NAME}`) || [] }))
        return { connection_id: connectionId, dialect, fetched_at: stamp(), tables: out, truncated }
      } finally { await pool.close() }
    }

    // -- SQLite -------------------------------------------------
    if (dialect === 'sqlite') {
      const Database = (await import('better-sqlite3')).default
      const rawPath = (decryptConnStr(conn) || conn.database_name) as string
      // Skip introspecting the in-memory sandbox — it's regenerated per-query
      // and its schema is already implicit in the system prompt.
      if (rawPath === '__sandbox__') {
        return {
          connection_id: connectionId, dialect, fetched_at: stamp(),
          tables: [
            { name: 'machines',         columns: [{ name: 'id', type: 'INTEGER', pk: true }, { name: 'name', type: 'TEXT' }, { name: 'type', type: 'TEXT' }, { name: 'line', type: 'TEXT' }, { name: 'status', type: 'TEXT' }] },
            { name: 'production_logs',  columns: [{ name: 'id', type: 'INTEGER', pk: true }, { name: 'machine_id', type: 'INTEGER' }, { name: 'shift_date', type: 'TEXT' }, { name: 'shift', type: 'TEXT' }, { name: 'units_produced', type: 'INTEGER' }, { name: 'units_target', type: 'INTEGER' }, { name: 'cycle_time_s', type: 'REAL' }, { name: 'oee_pct', type: 'REAL' }] },
            { name: 'downtime_events',  columns: [{ name: 'id', type: 'INTEGER', pk: true }, { name: 'machine_id', type: 'INTEGER' }, { name: 'started_at', type: 'TEXT' }, { name: 'duration_min', type: 'INTEGER' }, { name: 'reason', type: 'TEXT' }, { name: 'category', type: 'TEXT' }] },
            { name: 'quality_checks',   columns: [{ name: 'id', type: 'INTEGER', pk: true }, { name: 'machine_id', type: 'INTEGER' }, { name: 'check_date', type: 'TEXT' }, { name: 'defect_rate_pct', type: 'REAL' }, { name: 'inspector', type: 'TEXT' }] },
          ],
        }
      }
      const db2 = new Database(rawPath, { readonly: true })
      try {
        const tRows = db2.prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT ${MAX_TABLES + 1}`
        ).all() as Array<{ name: string }>
        const truncated = tRows.length > MAX_TABLES
        const out: CachedSchema['tables'] = []
        for (const t of tRows.slice(0, MAX_TABLES)) {
          const cRows = db2.prepare(`PRAGMA table_info("${t.name.replace(/"/g, '""')}")`).all() as Array<{ name: string; type: string; pk: number }>
          out.push({
            name: t.name,
            columns: cRows.slice(0, MAX_COLS_PER_TBL).map(c => ({ name: c.name, type: c.type || 'ANY', pk: !!c.pk })),
          })
        }
        return { connection_id: connectionId, dialect, fetched_at: stamp(), tables: out, truncated }
      } finally { db2.close() }
    }

    // -- MongoDB ------------------------------------------------
    if (dialect === 'mongodb') {
      const { MongoClient } = await import('mongodb')
      const connStr = decryptConnStr(conn) ||
        `mongodb://${conn.username}:${decrypt((conn.password_enc as string) || '')}@${conn.host}:${conn.port}/${conn.database_name}`
      const client = new MongoClient(connStr, { serverSelectionTimeoutMS: (conn.connect_timeout_ms as number) || 5000 })
      try {
        await client.connect()
        const db2 = client.db(conn.database_name as string)
        const cols = await db2.listCollections({}, { nameOnly: true }).toArray()
        const truncated = cols.length > MAX_COLLECTIONS
        const out: CachedSchema['collections'] = []
        for (const c of cols.slice(0, MAX_COLLECTIONS)) {
          // Sample one doc per collection to extract top-level keys + types.
          const sample = await db2.collection(c.name).findOne({})
          const sample_keys = sample
            ? Object.entries(sample).slice(0, MAX_COLS_PER_TBL).map(([k, v]) => ({
                name: k,
                type: Array.isArray(v) ? 'array' : (v === null ? 'null' : typeof v),
              }))
            : []
          out.push({ name: c.name, sample_keys })
        }
        return { connection_id: connectionId, dialect, fetched_at: stamp(), collections: out, truncated }
      } finally { await client.close() }
    }

    // -- ClickHouse ---------------------------------------------
    if (dialect === 'clickhouse') {
      const protocol = (conn.ssl_mode as string) === 'disable' ? 'http' : 'https'
      const base = decryptConnStr(conn) || `${protocol}://${conn.host}:${conn.port || 8123}`
      const headers: Record<string, string> = { 'Accept': 'application/json' }
      if (conn.username) {
        headers['Authorization'] = 'Basic ' + Buffer.from(`${conn.username}:${decrypt((conn.password_enc as string) || '')}`).toString('base64')
      }
      const dbName = (conn.database_name as string) || 'default'
      const runQ = async (q: string) => {
        const url = new URL('/', base)
        url.searchParams.set('query', q)
        url.searchParams.set('default_format', 'JSONEachRow')
        const res = await fetch(url.toString(), { headers, signal: AbortSignal.timeout(10000) })
        if (!res.ok) throw new Error(`ClickHouse ${res.status}: ${(await res.text()).slice(0, 200)}`)
        return (await res.text()).trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
      }
      const tRows = await runQ(
        `SELECT name FROM system.tables WHERE database='${dbName.replace(/'/g, "''")}' ORDER BY name LIMIT ${MAX_TABLES + 1}`,
      ) as Array<{ name: string }>
      const truncated = tRows.length > MAX_TABLES
      const out: CachedSchema['tables'] = []
      for (const t of tRows.slice(0, MAX_TABLES)) {
        const cRows = await runQ(
          `SELECT name, type FROM system.columns WHERE database='${dbName.replace(/'/g, "''")}' AND table='${t.name.replace(/'/g, "''")}' ORDER BY position LIMIT ${MAX_COLS_PER_TBL}`,
        ) as Array<{ name: string; type: string }>
        out.push({ schema: dbName, name: t.name, columns: cRows.map(c => ({ name: c.name, type: c.type })) })
      }
      return { connection_id: connectionId, dialect, fetched_at: stamp(), tables: out, truncated }
    }

    // -- InfluxDB v1 --------------------------------------------
    if (dialect === 'influxdb') {
      // We only introspect v1 (InfluxQL). v2/Flux schema discovery is more
      // involved (buckets, schema.measurements()) — skip for now and rely on
      // the dialectHint in the system prompt for v2.
      const protocol = (conn.ssl_mode as string) === 'disable' ? 'http' : 'https'
      const base = decryptConnStr(conn) || `${protocol}://${conn.host}:${conn.port || 8086}`
      const token = decrypt((conn.password_enc as string) || '')
      const dbName = (conn.database_name as string) || 'default'
      const auth = conn.username
        ? 'Basic ' + Buffer.from(`${conn.username}:${token}`).toString('base64')
        : token ? `Token ${token}` : ''
      const runQ = async (q: string) => {
        const url = new URL('/query', base)
        url.searchParams.set('db', dbName)
        url.searchParams.set('q', q)
        const res = await fetch(url.toString(), {
          headers: { ...(auth ? { 'Authorization': auth } : {}), 'Accept': 'application/json' },
          signal: AbortSignal.timeout(10000),
        })
        if (!res.ok) throw new Error(`Influx ${res.status}: ${(await res.text()).slice(0, 200)}`)
        const j = await res.json() as { results?: Array<{ series?: Array<{ values: unknown[][] }> }> }
        return j.results?.[0]?.series?.[0]?.values || []
      }
      const measRows = await runQ('SHOW MEASUREMENTS') as Array<[string]>
      const truncated = measRows.length > MAX_MEASUREMENTS
      const out: CachedSchema['measurements'] = []
      for (const [name] of measRows.slice(0, MAX_MEASUREMENTS)) {
        const safe = String(name).replace(/"/g, '\\"')
        const tagRows = await runQ(`SHOW TAG KEYS FROM "${safe}"`) as Array<[string]>
        const fldRows = await runQ(`SHOW FIELD KEYS FROM "${safe}"`) as Array<[string, string]>
        out.push({
          name: String(name),
          tag_keys:    tagRows.slice(0, MAX_TAG_KEYS).map(r => String(r[0])),
          field_keys:  fldRows.slice(0, MAX_FIELD_KEYS).map(r => ({ name: String(r[0]), type: String(r[1]) })),
        })
      }
      return { connection_id: connectionId, dialect, fetched_at: stamp(), measurements: out, truncated }
    }

    // -- Elasticsearch ----------------------------------------
    if (dialect === 'elasticsearch') {
      const protocol = (conn.ssl_mode as string) === 'disable' ? 'http' : 'https'
      const base = decryptConnStr(conn) || `${protocol}://${conn.host}:${conn.port || 9200}`
      const headers: Record<string, string> = { 'Accept': 'application/json', 'Content-Type': 'application/json' }
      if (conn.username === '__apikey__') {
        headers['Authorization'] = `ApiKey ${decrypt((conn.password_enc as string) || '')}`
      } else if (conn.username) {
        headers['Authorization'] = 'Basic ' + Buffer.from(`${conn.username}:${decrypt((conn.password_enc as string) || '')}`).toString('base64')
      }

      // Get all indices (exclude hidden .* indices)
      const catRes = await fetch(`${base}/_cat/indices?format=json&expand_wildcards=open`, {
        headers, signal: AbortSignal.timeout(10000),
      })
      if (!catRes.ok) throw new Error(`Elasticsearch ${catRes.status}: ${(await catRes.text()).slice(0, 200)}`)
      const indices = await catRes.json() as Array<{ index: string; 'docs.count': string }>
      const visible = indices.filter(i => !i.index.startsWith('.')).slice(0, MAX_TABLES)
      const truncated = visible.length < indices.filter(i => !i.index.startsWith('.')).length

      const out: CachedSchema['collections'] = []
      for (const idx of visible) {
        // Fetch mapping for each index to get field names + types
        const mapRes = await fetch(`${base}/${idx.index}/_mapping`, {
          headers, signal: AbortSignal.timeout(10000),
        })
        if (!mapRes.ok) continue
        const mapData = await mapRes.json() as Record<string, { mappings: { properties?: Record<string, { type?: string }> } }>
        const props = mapData[idx.index]?.mappings?.properties || {}
        const sample_keys = Object.entries(props).slice(0, MAX_COLS_PER_TBL).map(([k, v]) => ({
          name: k,
          type: (v.type || 'object') + (v.type === 'text' ? ' (full-text searchable)' : v.type === 'keyword' ? ' (exact match/aggregations)' : ''),
        }))
        out.push({
          name: `${idx.index} (${idx['docs.count'] || '?'} docs)`,
          sample_keys,
        })
      }
      return { connection_id: connectionId, dialect, fetched_at: stamp(), collections: out, truncated }
    }

    // -- BigQuery ------------------------------------------------
    if (dialect === 'bigquery') {
      const { bigQueryQuery, parseBigQueryDatasets } = await import('./bigquery')
      // database_name = the BILLING project (where the SA has jobs.create; the driver runs jobs
      // here). schema_name may name SEVERAL datasets (comma/;/newline separated), each a bare
      // `dataset` in the billing project OR a cross-project `dataProject.dataset` when the data
      // lives in another project (the enterprise data/compute split). Each dataset's tables are
      // emitted with a label that qualifies the key: a bare `dataset.table` in the billing
      // project, or a 3-part `dataProject.dataset.table` across projects — the only form BigQuery
      // resolves across projects. One INFORMATION_SCHEMA query per dataset; total tables capped at
      // MAX_TABLES. Jobs still bill to database_name; the SA just needs read on the data project.
      const billingProject = String(conn.database_name || '').replace(/[`;]/g, '')
      const targets = parseBigQueryDatasets(conn.schema_name, billingProject)
      if (!targets.length) {
        return { connection_id: connectionId, dialect, fetched_at: stamp(), tables: [], error: 'set a default dataset to introspect (`dataset`, cross-project `project.dataset`, or a comma-separated list); queries can still use fully-qualified `project.dataset.table`' }
      }
      const byTable = new Map<string, { schema: string; name: string; columns: { name: string; type: string; pk: boolean }[] }>()
      let truncated = false
      for (const t of targets) {
        const q = `SELECT table_name, column_name, data_type FROM \`${t.project}.${t.dataset}.INFORMATION_SCHEMA.COLUMNS\` ORDER BY table_name, ordinal_position LIMIT ${MAX_TABLES * MAX_COLS_PER_TBL}`
        const { rows } = await bigQueryQuery(conn, q, MAX_TABLES * MAX_COLS_PER_TBL)
        for (const r of rows) {
          const rec = r as Record<string, unknown>
          const tn = String(rec.table_name)
          const key = `${t.label}\u0000${tn}`
          let entry = byTable.get(key)
          if (!entry) {
            if (byTable.size >= MAX_TABLES) { truncated = true; continue }
            entry = { schema: t.label, name: tn, columns: [] }
            byTable.set(key, entry)
          }
          if (entry.columns.length < MAX_COLS_PER_TBL) entry.columns.push({ name: String(rec.column_name), type: String(rec.data_type), pk: false })
        }
      }
      return { connection_id: connectionId, dialect, fetched_at: stamp(), tables: [...byTable.values()], truncated }
    }

    // -- Snowflake -----------------------------------------------
    if (dialect === 'snowflake') {
      const { snowflakeQuery, parseSnowflakeSchemas } = await import('./snowflake')
      // database_name = the session's default database. schema_name may name SEVERAL schemas
      // (comma/semicolon/newline separated), each a bare `SCHEMA` in that database OR a
      // cross-database `DATABASE.SCHEMA` when the data lives elsewhere (Snowflake is idiomatically
      // multi-database). Each schema's tables are emitted with a label that qualifies the key:
      // a bare `SCHEMA.TABLE` in the default database, or a 3-part `DATABASE.SCHEMA.TABLE` across
      // databases — the form Snowflake resolves. We introspect one query per database (filtering
      // table_schema IN (...)) and cap the TOTAL table count at MAX_TABLES across all schemas.
      const defaultDb = String(conn.database_name || '').replace(/["';]/g, '')
      const targets = parseSnowflakeSchemas(conn.schema_name, defaultDb)
      const byDb = new Map<string, typeof targets>()
      for (const t of targets) { const k = t.db || ''; if (!byDb.has(k)) byDb.set(k, []); byDb.get(k)!.push(t) }
      const byT = new Map<string, { schema: string; name: string; columns: { name: string; type: string; pk: boolean }[] }>()
      let truncated = false
      for (const [db, schemas] of byDb) {
        const inList = schemas.map(s => `'${s.schema}'`).join(',')
        const labelBySchema = new Map(schemas.map(s => [s.schema, s.label]))
        const q = `SELECT table_schema, table_name, column_name, data_type FROM ${db ? `"${db}".` : ''}INFORMATION_SCHEMA.COLUMNS WHERE table_schema IN (${inList}) ORDER BY table_schema, table_name, ordinal_position LIMIT ${MAX_TABLES * MAX_COLS_PER_TBL}`
        const { rows } = await snowflakeQuery(conn, q, MAX_TABLES * MAX_COLS_PER_TBL)
        for (const r of rows) {
          const rec = r as Record<string, unknown>
          const ts = String(rec.TABLE_SCHEMA ?? rec.table_schema)
          const label = labelBySchema.get(ts) || ts
          const tn = String(rec.TABLE_NAME ?? rec.table_name)
          const key = `${label}\u0000${tn}`
          let entry = byT.get(key)
          if (!entry) {
            if (byT.size >= MAX_TABLES) { truncated = true; continue }
            entry = { schema: label, name: tn, columns: [] }
            byT.set(key, entry)
          }
          if (entry.columns.length < MAX_COLS_PER_TBL) entry.columns.push({ name: String(rec.COLUMN_NAME ?? rec.column_name), type: String(rec.DATA_TYPE ?? rec.data_type), pk: false })
        }
      }
      return { connection_id: connectionId, dialect, fetched_at: stamp(), tables: [...byT.values()], truncated }
    }

    // -- Databricks (Unity Catalog information_schema) -----------
    if (dialect === 'databricks') {
      const { databricksQuery, parseDatabricksSchemas } = await import('./databricks')
      // database_name = the default catalog. schema_name may name SEVERAL schemas (comma/;/newline
      // separated), each a bare `schema` in the default catalog or a `catalog.schema` elsewhere.
      // With no schema set we introspect ALL schemas in the default catalog. Tables are labelled
      // `catalog.schema` so the generated cube's sql_table resolves as `catalog.schema.table` —
      // the fully-qualified Unity Catalog form. One information_schema query per catalog; total
      // tables capped at MAX_TABLES.
      const defaultCatalog = String(conn.database_name || '').replace(/[`;]/g, '')
      const targets = parseDatabricksSchemas(conn.schema_name, defaultCatalog)
      const byCat = new Map<string, string[]>()
      for (const t of targets) { const k = t.catalog || ''; if (!byCat.has(k)) byCat.set(k, []); byCat.get(k)!.push(t.schema) }
      const groups: Array<{ cat: string; schemas: string[] | null }> = targets.length
        ? [...byCat.entries()].map(([cat, schemas]) => ({ cat, schemas }))
        : [{ cat: defaultCatalog, schemas: null }]   // null = all schemas in the default catalog
      const byT = new Map<string, { schema: string; name: string; columns: { name: string; type: string; pk: boolean }[] }>()
      let truncated = false
      for (const { cat, schemas } of groups) {
        const where = schemas && schemas.length ? `WHERE table_schema IN (${schemas.map(s => `'${s}'`).join(',')})` : ''
        const q = `SELECT table_schema, table_name, column_name, data_type FROM ${cat ? `\`${cat}\`.` : ''}information_schema.columns ${where} ORDER BY table_schema, table_name LIMIT ${MAX_TABLES * MAX_COLS_PER_TBL}`
        const { rows } = await databricksQuery(conn, q, MAX_TABLES * MAX_COLS_PER_TBL)
        for (const r of rows) {
          const rec = r as Record<string, unknown>
          const ts = String(rec.table_schema ?? rec.TABLE_SCHEMA)
          const label = cat ? `${cat}.${ts}` : ts
          const tn = String(rec.table_name ?? rec.TABLE_NAME)
          const key = `${label}\u0000${tn}`
          let entry = byT.get(key)
          if (!entry) {
            if (byT.size >= MAX_TABLES) { truncated = true; continue }
            entry = { schema: label, name: tn, columns: [] }
            byT.set(key, entry)
          }
          if (entry.columns.length < MAX_COLS_PER_TBL) entry.columns.push({ name: String(rec.column_name ?? rec.COLUMN_NAME), type: String(rec.data_type ?? rec.DATA_TYPE), pk: false })
        }
      }
      return { connection_id: connectionId, dialect, fetched_at: stamp(), tables: [...byT.values()], truncated }
    }

    return {
      connection_id: connectionId, dialect,
      fetched_at: stamp(),
      error: `dialect ${dialect} not supported by schema introspection`,
    }
  } catch (e) {
    return {
      connection_id: connectionId, dialect,
      fetched_at: stamp(),
      error: String((e as Error)?.message || e),
    }
  }
}

/**
 * Render a cached schema into a compact string for injection into the chat
 * system prompt. One line per table/measurement/collection; truncated where
 * needed to stay under a reasonable token budget per connection.
 */
export function formatSchemaForPrompt(schema: CachedSchema | null, opts: { maxChars?: number; hints?: SchemaHints } = {}): string {
  if (!schema) return ''
  if (schema.error) return `    schema: (introspection failed: ${schema.error})`
  const max = opts.maxChars ?? 2500
  const hints = opts.hints ?? new Map<string, string>()
  const lines: string[] = []

  if (schema.tables?.length) {
    lines.push(`    tables (${schema.tables.length}${schema.truncated ? '+' : ''}):`)
    for (const t of schema.tables) {
      const cols = t.columns.map(c => c.pk ? `${c.name}*:${c.type}` : `${c.name}:${c.type}`).join(', ')
      const qualified = t.schema && t.schema !== 'public' && t.schema !== schema.dialect ? `${t.schema}.${t.name}` : t.name
      // Semantic dictionary: annotate the table line and gloss any described columns,
      // so the model knows what opaque column names mean (empty when no hints).
      lines.push(`      ${annotateTableLine(`${qualified}(${cols})`, qualified, hints)}`)
      const gloss = columnGloss(qualified, t.columns.map(c => c.name), hints)
      if (gloss) lines.push(gloss)
    }
  }
  if (schema.measurements?.length) {
    lines.push(`    measurements (${schema.measurements.length}${schema.truncated ? '+' : ''}):`)
    for (const m of schema.measurements) {
      const fields = m.field_keys.map(f => `${f.name}:${f.type}`).join(',')
      const tags = m.tag_keys.join(',')
      lines.push(`      ${m.name} | tags=[${tags}] fields=[${fields}]`)
    }
  }
  if (schema.collections?.length) {
    lines.push(`    collections (${schema.collections.length}${schema.truncated ? '+' : ''}):`)
    for (const c of schema.collections) {
      const keys = c.sample_keys.map(k => `${k.name}:${k.type}`).join(', ')
      lines.push(`      ${c.name}(${keys})`)
    }
  }

  // Generate dialect-aware example query using actual field names
  const exampleQuery = generateExampleQuery(schema)
  if (exampleQuery) lines.push(exampleQuery)

  let out = lines.join('\n')
  if (out.length > max) {
    out = out.slice(0, max - 20) + '\n      … (truncated)'
  }
  return out
}

function generateExampleQuery(schema: CachedSchema): string {
  const d = schema.dialect

  // SQL dialects — use first table with a numeric column
  if (['postgres','mysql','mssql','sqlite','clickhouse'].includes(d) && schema.tables?.length) {
    const t = schema.tables[0]
    const numCol = t.columns.find(c => /int|float|real|double|decimal|numeric|number/i.test(c.type) && !c.pk)
    const dateCol = t.columns.find(c => /date|time|timestamp/i.test(c.name) || /date|time|timestamp/i.test(c.type))
    const pkCol = t.columns.find(c => c.pk)
    const qualified = t.schema && t.schema !== 'public' ? `${t.schema}.${t.name}` : t.name
    if (numCol && dateCol) {
      return `    example: SELECT ${pkCol?.name || t.columns[0]?.name}, ${dateCol.name}, ${numCol.name} FROM ${qualified} WHERE ${dateCol.name} >= datetime('now','-7 days') ORDER BY ${dateCol.name} DESC LIMIT 100`
    } else if (numCol) {
      return `    example: SELECT ${t.columns.slice(0,4).map(c=>c.name).join(', ')} FROM ${qualified} ORDER BY ${numCol.name} DESC LIMIT 100`
    }
    return `    example: SELECT ${t.columns.slice(0,4).map(c=>c.name).join(', ')} FROM ${qualified} LIMIT 100`
  }

  // InfluxDB — use first measurement with field keys
  if (d === 'influxdb' && schema.measurements?.length) {
    const m = schema.measurements[0]
    const field = m.field_keys[0]?.name
    const tag = m.tag_keys[0]
    if (field && tag) {
      return `    example: SELECT mean("${field}") FROM "${m.name}" WHERE time > now()-7d GROUP BY time(1h), "${tag}"`
    } else if (field) {
      return `    example: SELECT mean("${field}") FROM "${m.name}" WHERE time > now()-24h GROUP BY time(1h)`
    }
  }

  // MongoDB — use first collection with sample keys
  if (d === 'mongodb' && schema.collections?.length) {
    const c = schema.collections[0]
    const dateKey = c.sample_keys.find(k => /date|time|created|updated/i.test(k.name))
    const projection = c.sample_keys.slice(0,4).map(k => `"${k.name}":1`).join(', ')
    if (dateKey) {
      return `    example: {"collection":"${c.name}","filter":{"${dateKey.name}":{"$gte":"now-7d"}},"projection":{${projection}},"limit":20}`
    }
    return `    example: {"collection":"${c.name}","filter":{},"projection":{${projection}},"limit":20}`
  }

  // Elasticsearch — use first index with text/keyword fields
  if (d === 'elasticsearch' && schema.collections?.length) {
    const idx = schema.collections[0]
    // strip " (N docs)" suffix to get index name
    const idxName = idx.name.split(' (')[0]
    const textField = idx.sample_keys.find(k => k.type?.includes('full-text'))
    const dateField = idx.sample_keys.find(k => k.type?.includes('date') || /time|date/i.test(k.name))
    const kwField = idx.sample_keys.find(k => k.type?.includes('exact match'))
    if (textField && dateField) {
      return `    example: {"query":{"bool":{"must":[{"match":{"${textField.name}":"keyword"}},{"range":{"${dateField.name}":{"gte":"now-7d"}}}]}},"size":20}`
    } else if (kwField) {
      return `    example: {"query":{"term":{"${kwField.name}":"value"}},"size":20}`
    }
    return `    example: GET /${idxName}/_mapping (discover fields first)`
  }

  return ''
}


// -- Chart artifact ---------------------------------------------
//
// renderChart is a pure passthrough -- it validates the input shape and
// wraps it in a { kind: 'chart_artifact', spec } envelope. The chat UI
// (components/ChartArtifact.tsx) recognises this envelope in tool results
// and renders an actual chart instead of stringifying the JSON.
//
// We do NOT generate any chart server-side; the spec is the contract
// between Claude and the renderer. Adding a new chart type means
// updating both: this schema and the renderer component.

export interface ChartSpec {
  type: 'bar' | 'line' | 'pie' | 'kpi' | 'table'
  title: string
  subtitle?: string
  data?: Array<Record<string, unknown>>
  value?: string | number
  label?: string
  delta?: { value: number; direction: 'up' | 'down'; label?: string }
  columns?: Array<{ key: string; label: string; format?: 'number' | 'currency' | 'percent' | 'text' }>
  rows?: Array<Record<string, unknown>>
}

export interface ChartArtifact {
  kind: 'chart_artifact'
  spec: ChartSpec
}

// Always-on visualisation backstop (pure, dependency-free) lives in its own
// module so it can be unit-tested without loading tools.ts's heavy driver graph.
export { extractMarkdownTables } from '@/lib/md-table'

// -- Prism IoT query -------------------------------------------

export async function queryPrism(input: Record<string, unknown>): Promise<unknown> {
  const db = getDb()

  // Resolve instance — use explicit id or fall back to single active instance
  let instance: Record<string, unknown> | null = null
  if (input.instance_id) {
    const rows = await db`SELECT * FROM prism_instances WHERE id = ${String(input.instance_id)} AND active = true`
    instance = rows[0] ?? null
  } else {
    const rows = await db`SELECT * FROM prism_instances WHERE active = true ORDER BY created_at ASC LIMIT 1`
    instance = rows[0] ?? null
  }
  if (!instance) return { error: 'No active Prism instance found. Add one in Settings → Data sources → Prism.' }

  const base = (instance.base_url as string).replace(/\/$/, '')
  const username = instance.username as string
  const password = instance.password_enc ? decrypt(instance.password_enc as string) : ''
  const instanceId = instance.id as string

  // getPrismToken handles in-memory cache, DB-seeded cold-start, and refresh automatically
  const authConfig: Record<string, string> = { username, password }
  const tokenResult = await getPrismToken(instanceId, base, authConfig)
  if (!tokenResult.ok) return { error: (tokenResult as { ok: false; error: string }).error }
  const token = (tokenResult as { ok: true; token: string }).token
  const hdr = { 'X-Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' }

  const op = String(input.operation || '')
  const entityId = input.entity_id ? String(input.entity_id) : null
  const entityType = String(input.entity_type || 'DEVICE')
  const pageSize = Number(input.page_size || 100)

  async function tbGet(path: string): Promise<unknown> {
    // Retry transient network failures. Several telemetry calls often run
    // concurrently against an on-prem gateway/tunnel, which intermittently drops
    // connections ("fetch failed"); a couple of backed-off retries make a full
    // device scan reliable instead of returning a bare failure.
    let lastErr = 'network error'
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(`${base}${path}`, { headers: hdr, signal: AbortSignal.timeout(30000) })
        if (res.status === 401) {
          invalidatePrismToken(instanceId)
          return { error: 'Prism session expired — retry the request' }
        }
        if (!res.ok) {
          const text = await res.text()
          return { error: `Prism API error ${res.status}: ${text.slice(0, 200)}` }
        }
        return res.json()
      } catch (e) {
        lastErr = e instanceof Error ? e.message : 'network error'
        if (attempt < 2) await new Promise(r => setTimeout(r, 300 * (attempt + 1)))
      }
    }
    return { error: `Prism fetch failed after 3 attempts (${lastErr}). The gateway may be dropping concurrent requests — try fewer at a time.` }
  }

  // ThingsBoard lists are paged (PageData: data, totalElements, hasNext). Reading only page 0
  // silently dropped everything past the first page_size items; follow hasNext up to 2,000 items.
  async function tbAll(path: string): Promise<unknown> {
    const sep = path.includes('?') ? '&' : '?'
    const size = Math.min(Math.max(pageSize, 100), 1000)
    const firstPage = await tbGet(`${path}${sep}pageSize=${size}&page=0`) as { data?: unknown[]; totalElements?: number; hasNext?: boolean; error?: string }
    if (!firstPage || firstPage.error || !Array.isArray(firstPage.data)) return firstPage
    const all = [...firstPage.data]
    let p = 0, hasNext = !!firstPage.hasNext
    while (hasNext && all.length < 2000) {
      p++
      const r = await tbGet(`${path}${sep}pageSize=${size}&page=${p}`) as { data?: unknown[]; hasNext?: boolean; error?: string }
      if (!r || r.error || !Array.isArray(r.data) || !r.data.length) break
      all.push(...r.data); hasNext = !!r.hasNext
    }
    return { ...firstPage, data: all }
  }

  switch (op) {

    case 'telemetry_latest': {
      if (!entityId) return { error: 'entity_id required for telemetry_latest' }
      const keys = Array.isArray(input.keys) && input.keys.length ? (input.keys as string[]).join(',') : ''
      const path = `/api/plugins/telemetry/${entityType}/${entityId}/values/timeseries`
        + (keys ? `?keys=${encodeURIComponent(keys)}&useStrictDataTypes=true` : '?useStrictDataTypes=true')
      const data = await tbGet(path) as Record<string, { ts: number; value: unknown }[]>
      if ('error' in (data as Record<string,unknown>)) return data
      // Flatten to { key: { value, timestamp } }
      const result: Record<string, { value: unknown; timestamp: string }> = {}
      for (const [k, pts] of Object.entries(data)) {
        if (pts?.length) result[k] = { value: pts[0].value, timestamp: new Date(pts[0].ts).toISOString() }
      }
      return { entity_id: entityId, entity_type: entityType, telemetry: result }
    }

    case 'telemetry_history': {
      if (!entityId) return { error: 'entity_id required for telemetry_history' }
      const keys = Array.isArray(input.keys) && input.keys.length ? (input.keys as string[]).join(',') : ''
      if (!keys) return { error: 'keys required for telemetry_history' }
      const endTs = Number(input.endTs || Date.now())
      const startTs = Number(input.startTs || endTs - 86400000)
      // ThingsBoard returns at most `limit` points per key, oldest first. Asking once used to hand
      // back the first 1,000 points of a month (≈16 h of 1-minute data) as if it were the month.
      // Page each key forward from its last timestamp until the window is covered or MAX_POINTS;
      // runToolForModel keeps the full series in a data file and shows the model a preview + stats.
      const PAGE = Math.min(Math.max(Number(input.limit || 0), 1000), 10_000)
      const MAX_POINTS = 100_000
      const agg = String(input.agg || 'NONE')
      const interval = input.interval ? `&interval=${input.interval}` : ''
      const page = async (k: string, from: number) => {
        const path = `/api/plugins/telemetry/${entityType}/${entityId}/values/timeseries`
          + `?keys=${encodeURIComponent(k)}&startTs=${from}&endTs=${endTs}`
          + `&limit=${PAGE}&agg=${agg}&orderBy=ASC&useStrictDataTypes=true${interval}`
        return tbGet(path) as Promise<Record<string, { ts: number; value: unknown }[]> | { error: string }>
      }
      const first = await tbGet(`/api/plugins/telemetry/${entityType}/${entityId}/values/timeseries`
        + `?keys=${encodeURIComponent(keys)}&startTs=${startTs}&endTs=${endTs}`
        + `&limit=${PAGE}&agg=${agg}&orderBy=ASC&useStrictDataTypes=true${interval}`) as Record<string, { ts: number; value: unknown }[]>
      if ('error' in (first as Record<string,unknown>)) return first
      const series: Record<string, { ts: number; value: unknown }[]> = {}
      const cut: string[] = []
      let pages = 1
      for (const [k, pts0] of Object.entries(first)) {
        const pts = [...(pts0 || [])]
        let last = pts0 || []
        while (last.length >= PAGE && pts.length < MAX_POINTS) {
          const nextFrom = Number(pts[pts.length - 1].ts) + 1
          if (!(nextFrom < endTs)) break
          const r = await page(k, nextFrom)
          if ('error' in r) { cut.push(`${k} (paging failed: ${String(r.error).slice(0, 80)})`); break }
          last = (r as Record<string, { ts: number; value: unknown }[]>)[k] || []
          pts.push(...last); pages++
        }
        if (pts.length >= MAX_POINTS && last.length >= PAGE) cut.push(`${k} (stopped at ${MAX_POINTS.toLocaleString()} points)`)
        series[k] = pts
      }
      const out = { entity_id: entityId, entity_type: entityType, startTs, endTs, agg, points: Object.fromEntries(Object.entries(series).map(([k, v]) => [k, v.length])), pages, series }
      return cut.length ? withIncomplete(out, { returned: Object.values(series).reduce((n, v) => n + v.length, 0), reason: `series cut: ${cut.join('; ')}`, how_to_get_all: 'Use agg (AVG/SUM/MIN/MAX/COUNT) with an interval so the server aggregates, or a shorter startTs/endTs window.' }) : out
    }

    case 'keys': {
      if (!entityId) return { error: 'entity_id required for keys' }
      const data = await tbGet(`/api/plugins/telemetry/${entityType}/${entityId}/keys/timeseries`)
      if (data && typeof data === 'object' && 'error' in (data as Record<string, unknown>)) return data
      return { entity_id: entityId, entity_type: entityType, keys: Array.isArray(data) ? data as string[] : [] }
    }

    case 'attributes': {
      if (!entityId) return { error: 'entity_id required for attributes' }
      const scopes = ['SERVER_SCOPE', 'SHARED_SCOPE', 'CLIENT_SCOPE']
      const results: Record<string, unknown> = {}
      for (const scope of scopes) {
        const data = await tbGet(`/api/plugins/telemetry/${entityType}/${entityId}/values/attributes/${scope}`) as unknown[]
        if (Array.isArray(data)) {
          for (const attr of data as { key: string; value: unknown }[]) {
            results[attr.key] = attr.value
          }
        }
      }
      return { entity_id: entityId, entity_type: entityType, attributes: results }
    }

    case 'devices': {
      const customerFilter = input.customer_id ? `/customer/${input.customer_id}` : ''
      const data = await tbAll(`/api${customerFilter}/tenant/devices`) as { data: unknown[]; totalElements: number }
      if ('error' in (data as Record<string,unknown>)) return data
      return {
        total: data.totalElements,
        devices: (data.data || []).map((d: Record<string,unknown>) => ({
          id: (d.id as Record<string,unknown>)?.id,
          name: d.name,
          type: d.type,
          label: d.label,
          active: d.active,
        }))
      }
    }

    case 'assets': {
      const customerFilter = input.customer_id ? `/customer/${input.customer_id}` : ''
      const data = await tbAll(`/api${customerFilter}/tenant/assets`) as { data: unknown[]; totalElements: number }
      if ('error' in (data as Record<string,unknown>)) return data
      return {
        total: data.totalElements,
        assets: (data.data || []).map((a: Record<string,unknown>) => ({
          id: (a.id as Record<string,unknown>)?.id,
          name: a.name,
          type: a.type,
          label: a.label,
        }))
      }
    }

    case 'customers': {
      const data = await tbAll(`/api/customers`) as { data: unknown[]; totalElements: number }
      if ('error' in (data as Record<string,unknown>)) return data
      return {
        total: data.totalElements,
        customers: (data.data || []).map((c: Record<string,unknown>) => ({
          id: (c.id as Record<string,unknown>)?.id,
          title: c.title,
          email: c.email,
          phone: c.phone,
        }))
      }
    }

    case 'alarms': {
      const entityPath = entityId ? `/${entityType}/${entityId}` : ''
      const path = entityId
        ? `/api/alarm${entityPath}?searchStatus=ANY&fetchOriginator=true`
        : `/api/alarms?searchStatus=ACTIVE&fetchOriginator=true`
      const data = await tbAll(path) as { data: unknown[]; totalElements: number }
      if ('error' in (data as Record<string,unknown>)) return data
      return {
        total: data.totalElements,
        alarms: (data.data || []).map((a: Record<string,unknown>) => ({
          id: (a.id as Record<string,unknown>)?.id,
          type: a.type,
          severity: a.severity,
          status: a.status,
          originator: (a.originator as Record<string,unknown>)?.entityType + ':' + (a.originator as Record<string,unknown>)?.id,
          originatorName: a.originatorName,
          createdTime: a.createdTime ? new Date(a.createdTime as number).toISOString() : null,
          details: a.details,
        }))
      }
    }

    case 'dashboards': {
      const data = await tbAll(`/api/tenant/dashboards`) as { data: unknown[]; totalElements: number }
      if ('error' in (data as Record<string,unknown>)) return data
      return {
        total: data.totalElements,
        dashboards: (data.data || []).map((d: Record<string,unknown>) => ({
          id: (d.id as Record<string,unknown>)?.id,
          title: d.title,
          assignedCustomers: d.assignedCustomers,
        }))
      }
    }

    default:
      return { error: `Unknown Prism operation: ${op}` }
  }
}

function renderChart(input: Record<string, unknown>): ChartArtifact {
  const spec = input as unknown as ChartSpec
  if (!spec.type || !spec.title) {
    throw new Error('render_chart requires type and title')
  }
  return { kind: 'chart_artifact', spec }
}

// -- render_map -------------------------------------------------
// Emits a { kind: 'map_artifact', ... } envelope the chat UI recognises and
// renders as an interactive Leaflet map in the right-side preview panel.
// Points come from data the model already fetched (device/site coordinates,
// geo-results); nothing is geocoded server-side.
export interface MapPoint { lat: number; lng: number; label?: string; detail?: string; value?: number | string }
export interface MapArtifact {
  kind: 'map_artifact'
  title?: string
  points: MapPoint[]
  center?: { lat: number; lng: number }
  zoom?: number
}

function renderMap(input: Record<string, unknown>): MapArtifact | { error: string } {
  const raw = Array.isArray(input.points) ? input.points as Array<Record<string, unknown>> : []
  // Accept only a real number or a non-empty numeric string — reject null,
  // undefined, '', NaN, booleans, objects (which Number() would silently coerce
  // to 0 and plot at the equator / prime meridian).
  const num = (v: unknown): number => typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN)
  const points: MapPoint[] = []
  for (const p of raw.slice(0, 2000)) {
    const lat = num(p.lat), lng = num(p.lng)
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) continue
    points.push({
      lat, lng,
      label: p.label != null ? String(p.label) : undefined,
      detail: p.detail != null ? String(p.detail) : undefined,
      value: (typeof p.value === 'number' || typeof p.value === 'string') ? p.value : undefined,
    })
  }
  if (!points.length) return { error: 'render_map needs at least one valid point with numeric lat/lng.' }
  const c = input.center as Record<string, unknown> | undefined
  const center = c && Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng)) ? { lat: Number(c.lat), lng: Number(c.lng) } : undefined
  const zoom = Number.isFinite(Number(input.zoom)) ? Math.max(1, Math.min(18, Number(input.zoom))) : undefined
  return { kind: 'map_artifact', title: input.title ? String(input.title) : undefined, points, center, zoom }
}

// -- fetch_url --------------------------------------------------
// Read a public web page's text. SSRF-guarded: http(s) only; blocks loopback,
// private/link-local IPs, cloud metadata, and single-label (internal docker)
// hostnames. HTML is stripped to text and truncated.
function isBlockedHost(h: string): boolean {
  h = h.toLowerCase().replace(/^\[|\]$/g, '')
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  if (!h.includes('.') && !h.includes(':')) return true  // single-label = internal service name (superset, mosaic-stats, …)
  if (h === '::1' || h.startsWith('fe80') || h.startsWith('fc') || h.startsWith('fd')) return true
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (m) { const a = +m[1], b = +m[2]; if (a === 0 || a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)) return true }
  return false
}
function decodeEntities(s: string): string {
  return s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
}
function htmlToText(html: string): string {
  return decodeEntities(html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ')
  ).replace(/\s+/g, ' ').trim()
}
async function fetchUrl(input: Record<string, unknown>): Promise<unknown> {
  const raw = String(input.url || '').trim()
  let u: URL
  try { u = new URL(raw) } catch { return { error: 'Invalid URL.' } }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'Only http(s) URLs are allowed.' }
  if (isBlockedHost(u.hostname)) return { error: 'That host is not allowed (internal or private address).' }
  try {
    const res = await fetch(u.toString(), { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mosaic-Research/1.0 (+https://mosaic.ugx.ai)', 'Accept': 'text/html,application/xhtml+xml,text/plain' } })
    // Guard against a redirect landing on an internal host.
    try { if (isBlockedHost(new URL(res.url).hostname)) return { error: 'Redirected to a disallowed host.' } } catch {}
    const ct = (res.headers.get('content-type') || '').toLowerCase()
    if (!res.ok) return { url: u.toString(), error: `HTTP ${res.status}` }
    if (!/text\/html|text\/plain|xhtml|application\/json|xml/.test(ct)) return { url: u.toString(), title: '', text: '', note: `Unsupported content-type (${ct || 'unknown'}) — not a readable page.` }
    let body = await res.text()
    if (body.length > 3_000_000) body = body.slice(0, 3_000_000)
    const title = decodeEntities((body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')).replace(/\s+/g, ' ').trim()
    const full = /html|xml/.test(ct) ? htmlToText(body) : body
    const text = full.slice(0, 12000)
    return { url: u.toString(), title, text, truncated: full.length > text.length }
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'request failed'
    return { url: u.toString(), error: /timed? ?out|abort/i.test(msg) ? 'Timed out fetching the page.' : `Fetch failed: ${msg}` }
  }
}
