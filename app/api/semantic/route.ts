// app/api/semantic/route.ts
// Semantic schema dictionary — CRUD + AI auto-describe (propose→confirm).
//   GET  ?source_type=&source_id=          -> list stored descriptions for a source
//   POST { action: 'generate', source_type, source_id }
//                                            -> DRAFT descriptions (not saved)
//   POST { action: 'upsert', source_type, source_id, items:[{object_type,object_key,description}] }
//   POST { action: 'delete', source_type, source_id, object_key }   (or {all:true})
//
// Reads are allowed for any signed-in user (so chat/PanelBuilder can rely on them);
// writes + generate are admin-only, mirroring datasource configuration.
import { getSession } from '@/lib/auth'
import { getDb, nowExpr } from '@/lib/db'
import { log } from '@/lib/logger'
import { getOrFetchSchema, formatSchemaForPrompt, runTool, extractSchemaFields, refreshSchemaNow } from '@/lib/tools'
import { describeSchema, type DescribeDraftItem } from '@/lib/ai/describe-schema'
import { proposeStructured } from '@/lib/ai/describe-structured'
import { sanitizeDescription, MAX_KEY_LEN, MAX_ITEMS_PER_UPSERT } from '@/lib/semantic'
import { coerceStructured, hasStructured } from '@/lib/semantic-model'
import { harvestCatalog, mergeCatalogColumns, type CatalogField } from '@/lib/catalog-harvest'
import { getSemanticHealth, getCoverageSummary, recordSchemaState, acknowledgeDrift } from '@/lib/semantic-drift'
import { getSemanticModel } from '@/lib/semantic-model'
import { generateCubeSchema, renderAllCubes } from '@/lib/cube-schema'
import { resyncCubeModel } from '@/lib/cube-sync'
import { probeCubeServing } from '@/lib/cube-readiness'
import {
  planPrismSample, assessPrismCoverage, summarizePrismDraft,
  PRISM_SAMPLE_DEVICES, type DeviceKeyResult, type PrismDiagnostics,
} from '@/lib/prism-dictionary'
import { extractApiRecords, collectApiFields, API_SAMPLE_RECORDS } from '@/lib/api-dictionary'
export const runtime = 'nodejs'

const SOURCE_TYPES = new Set(['database', 'api', 'file', 'prism'])

interface PrismDraftResult {
  ok: boolean
  draft?: DescribeDraftItem[]
  diagnostics?: PrismDiagnostics
  summary?: string
  warning?: string
  error?: string
  status?: number
}

// Run an async mapper over items with bounded concurrency — keeps the describe
// run responsive against a laggy on-prem gateway without stampeding it.
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let i = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx]) }
  })
  await Promise.all(workers)
  return out
}

const PRISM_KEY_CONCURRENCY = 6   // in-flight key/value fetches against the gateway

// Introspect a PRISM instance for its telemetry key vocabulary and draft a
// description per key (units-aware). Lists devices, then UNIONS telemetry keys
// across a broad sample of devices (keys are instance-wide but each device only
// reports the subset it emits — a fleet typed entirely "default" spreads the
// vocabulary across devices), pulls latest values from the richest devices for
// units inference, and asks the model to explain the cryptic keys (kWh_sf, v1n,
// mb_error, …). Each key is described once (object_type 'column', object_key =
// the bare key name).
//
// Every exit carries an actionable reason: an unreachable instance, an empty
// fleet, devices erroring on key-listing (auth/connectivity), or devices with no
// timeseries yet are each reported distinctly so the user knows what to fix. On
// success the result carries diagnostics + a one-line summary so the user can
// judge coverage/confidence before saving.
async function generatePrismDraft(sourceId: string): Promise<PrismDraftResult> {
  try {
    const dev = await runTool('query_prism', { instance_id: sourceId, operation: 'devices', page_size: 100 }) as { error?: string; devices?: Array<{ id: string; name: string; type: string }>; total?: number }
    if (!dev || dev.error) {
      return { ok: false, status: 502,
        error: `Couldn't reach PRISM to list devices: ${dev?.error || 'no response'}. Open Settings → PRISM and use "Test connection", then retry.` }
    }
    const devices = (dev.devices || []).filter(d => d.id)
    const fleetSize = typeof dev.total === 'number' ? dev.total : devices.length

    // List telemetry keys for a broad device sample, capturing per-device errors
    // (so an all-errors result can be diagnosed as auth/connectivity, not "no data").
    const sample = devices.slice(0, PRISM_SAMPLE_DEVICES)
    const results: DeviceKeyResult[] = await mapPool(sample, PRISM_KEY_CONCURRENCY, async (d) => {
      try {
        const kr = await runTool('query_prism', { instance_id: sourceId, operation: 'keys', entity_id: d.id, entity_type: 'DEVICE' }) as { keys?: string[]; error?: string }
        if (kr?.error) return { id: d.id, name: d.name, error: kr.error }
        return { id: d.id, name: d.name, keys: Array.isArray(kr?.keys) ? kr!.keys! : [] }
      } catch (e) {
        return { id: d.id, name: d.name, error: e instanceof Error ? e.message : 'keys fetch failed' }
      }
    })

    const plan = planPrismSample(results)
    const errExample = results.find(r => r.error)?.error
    const coverage = assessPrismCoverage(fleetSize, plan, errExample)
    if (!coverage.proceed) return { ok: false, error: coverage.message, status: 422 }

    // Pull latest values from the richest devices for units inference (best-effort).
    const keySet = new Set(plan.keys)
    const byId = new Map(results.filter(r => r.keys?.length).map(r => [r.id, r]))
    const sampleVals: Record<string, unknown> = {}
    for (const id of plan.valueDeviceIds) {
      const want = (byId.get(id)?.keys || []).filter(k => keySet.has(k) && !(k in sampleVals))
      if (!want.length) continue
      try {
        const lr = await runTool('query_prism', { instance_id: sourceId, operation: 'telemetry_latest', entity_id: id, entity_type: 'DEVICE', keys: want.slice(0, 50) }) as { telemetry?: Record<string, { value: unknown }> }
        for (const [k, v] of Object.entries(lr?.telemetry || {})) if (keySet.has(k) && !(k in sampleVals)) sampleVals[k] = v?.value
      } catch { /* values are optional — the model can infer from the key name */ }
      if (plan.keys.every(k => k in sampleVals)) break
    }

    const lines = plan.keys.map(k => `  ${k} (reported by ${plan.keyFreq[k]}/${plan.devicesWithKeys} sampled devices)`).join('\n')
    const schemaText = `PRISM IoT telemetry keys — describe each key (object_type "column", object_key = the key name). This is a fleet of ${fleetSize} devices; the keys below are the union of telemetry channels across a sample of them. Infer units from the key name and sample value (e.g. kWh = energy, kW = power, _sf = scaling factor, v1n = phase-to-neutral voltage, slr_rdtn = solar irradiance, mb_error = Modbus error).\nkeys:\n${lines}`
    const samples = { 'latest values': [Object.fromEntries(plan.keys.filter(k => k in sampleVals).map(k => [k, sampleVals[k]]))] }
    const result = await describeSchema(schemaText, samples)
    if (!result.ok) {
      return { ok: false, status: 502,
        error: `The AI draft step failed: ${result.reason || 'unknown error'}. The telemetry keys were read successfully — retry, or check the Anthropic API key in Settings.` }
    }
    // Keys are columns; force the type so a stray "table" from the model doesn't slip in.
    const draft = (result.items || []).map(i => ({ object_type: 'column' as const, object_key: i.object_key, description: i.description }))
    const diagnostics: PrismDiagnostics = {
      fleet_size: fleetSize,
      devices_sampled: plan.devicesAttempted,
      devices_with_keys: plan.devicesWithKeys,
      devices_errored: plan.devicesErrored,
      distinct_keys: plan.keys.length,
      keys_with_values: plan.keys.filter(k => k in sampleVals).length,
      keys_described: draft.length,
      coverage_status: coverage.status,
    }
    return { ok: true, draft, diagnostics, summary: summarizePrismDraft(diagnostics), warning: coverage.status === 'sparse' ? coverage.message : undefined }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'PRISM generate failed', status: 500 }
  }
}

// -- API source auto-describe -------------------------------------------------
interface ApiDraftResult {
  ok: boolean
  draft?: DescribeDraftItem[]
  summary?: string
  error?: string
  status?: number
}

// Introspect an API connection: fetch a sample of records, union their field
// names, and ask the model to describe the non-obvious ones. object_key = the
// field name, object_type 'column'. Every exit carries an actionable reason.
async function generateApiDraft(connectionId: string): Promise<ApiDraftResult> {
  let basePath = connectionId
  try {
    const sql = getDb()
    const rows = await sql`SELECT base_path FROM api_connections WHERE id = ${connectionId}` as unknown as Array<{ base_path?: string }>
    if (rows.length && rows[0].base_path) basePath = rows[0].base_path
  } catch { /* best-effort — label only */ }

  let data: unknown
  try {
    data = await runTool('call_api', { connection_id: connectionId, method: 'GET', path: '' })
  } catch (e) {
    return { ok: false, status: 502,
      error: `Couldn't fetch a sample record from "${basePath}": ${e instanceof Error ? e.message : 'request failed'}. Open Settings → APIs and use "Test", then retry.` }
  }
  if (data && typeof data === 'object' && 'error' in (data as Record<string, unknown>)) {
    return { ok: false, status: 502,
      error: `The API returned an error while sampling "${basePath}": ${String((data as Record<string, unknown>).error)}. Check the connection in Settings → APIs, then retry.` }
  }

  const records = extractApiRecords(data).slice(0, API_SAMPLE_RECORDS)
  if (!records.length) {
    return { ok: false, status: 422,
      error: `The API responded but returned no records to sample from "${basePath}". Point the connection at an endpoint that lists records (a collection path), then retry.` }
  }

  const { fields, sampleRow } = collectApiFields(records)
  if (!fields.length) {
    return { ok: false, status: 422,
      error: `Sampled ${records.length} record(s) from "${basePath}" but found no describable fields. Retry, or point at a different endpoint.` }
  }

  const lines = fields.map(f => `  ${f}`).join('\n')
  const schemaText = `API record fields from "${basePath}" — describe each field (object_type "column", object_key = the field name). These are the fields of one record returned by this API connection. Infer meaning and units from the field name and sample value; skip obvious ones (id, name, created_at).\nfields:\n${lines}`
  const result = await describeSchema(schemaText, { 'sample record': [sampleRow] })
  if (!result.ok) {
    return { ok: false, status: 502,
      error: `The AI draft step failed: ${result.reason || 'unknown error'}. The sample record was fetched fine — retry, or check the Anthropic API key in Settings.` }
  }
  const draft = (result.items || []).map(i => ({ object_type: 'column' as const, object_key: i.object_key, description: i.description }))
  const summary = `Described ${draft.length} of ${fields.length} field(s) from a sample of ${records.length} record(s) on "${basePath}".`
  return { ok: true, draft, summary }
}

export async function GET(req: Request) {
  const session = await getSession()
  if (!session) return Response.json({ error: 'Not signed in' }, { status: 401 })
  const { searchParams } = new URL(req.url)
  const sourceType = searchParams.get('source_type') || 'database'
  const sourceId = searchParams.get('source_id')

  // Coverage view (no source_id): per-source semantic coverage across all database
  // sources, for the "needs configuration" badges + the global banner (Phase 7).
  if (searchParams.get('view') === 'coverage') {
    const summary = await getCoverageSummary()
    return Response.json(summary)
  }

  if (!sourceId) return Response.json({ error: 'source_id required' }, { status: 400 })

  // Cube-readiness view: actively probe whether this source serves through Cube right
  // now (one trivial Cube query against its generated cube) and record the result.
  // Used by the Databases tab's "re-check" affordance. Polls through the compile /
  // pre-aggregation-build window, so it can take a few seconds.
  if (searchParams.get('view') === 'cube-readiness') {
    const readiness = await probeCubeServing(sourceId, { attempts: 6, delayMs: 2500 })
    return Response.json({ readiness })
  }

  // Health view: coverage/verification summary for the semantic model of this source.
  if (searchParams.get('view') === 'health') {
    const n = Number(searchParams.get('schema_fields'))
    const health = await getSemanticHealth(sourceType, sourceId, isFinite(n) && n > 0 ? n : undefined)
    return Response.json({ health })
  }

  // Cube view: generate the Cube (cube.dev) data model from the structured semantic
  // model, for DB sources that will be queried through Cube (Phase 5).
  if (searchParams.get('view') === 'cube') {
    const model = await getSemanticModel(sourceType, sourceId)
    // Tag cubes with the source id so Cube's driverFactory routes them to the right
    // physical datasource (multi-datasource). Only database sources route to Cube.
    const cubes = generateCubeSchema([...model.byKey.values()], sourceType === 'database' ? sourceId : undefined)
    return Response.json({ cubes, cube_js: renderAllCubes(cubes) })
  }

  const sql = getDb()
  const rows = await sql`
    SELECT object_type, object_key, description, updated_at,
           role, data_type, unit, default_aggregation, additivity, accumulation, time_grain, status, confidence,
           source, tags
    FROM   semantic_descriptions
    WHERE  source_type = ${sourceType} AND source_id = ${sourceId}
    ORDER  BY object_type DESC, object_key`
  return Response.json({ descriptions: rows })
}

/** Split tables into groups of whole tables with at most `maxCols` columns each (a wider table goes alone). */
function batchTablesByColumns<T extends { columns?: unknown[] }>(tables: T[], maxCols: number): T[][] {
  const out: T[][] = []; let cur: T[] = []; let n = 0
  for (const t of tables) {
    const c = t.columns?.length || 1
    if (cur.length && n + c > maxCols) { out.push(cur); cur = []; n = 0 }
    cur.push(t); n += c
  }
  if (cur.length) out.push(cur)
  return out.length ? out : [[]]
}

export async function POST(req: Request) {
  try {
    const session = await getSession()
    if (!session) return Response.json({ error: 'Not signed in' }, { status: 401 })
    if (session.role !== 'admin') return Response.json({ error: 'Admin only' }, { status: 403 })
    const sql = getDb()
    const body = await req.json()
    const { action, source_type = 'database', source_id } = body
    if (!source_id) return Response.json({ error: 'source_id required' }, { status: 400 })
    if (!SOURCE_TYPES.has(source_type)) return Response.json({ error: `source_type must be one of: ${[...SOURCE_TYPES].join(', ')}` }, { status: 400 })

    // -- REFRESH_SCHEMA: invalidate cache + re-introspect now + detect drift -------
    // Closes the up-to-24h schema-cache window on demand; returns the detected diff.
    if (action === 'refresh_schema') {
      if (source_type !== 'database') return Response.json({ error: 'refresh_schema is only for database sources' }, { status: 400 })
      const r = await refreshSchemaNow(source_id)
      if (!r.ok) return Response.json({ error: r.error || 'Schema refresh failed' }, { status: 502 })
      return Response.json({ ok: true, diff: r.diff })
    }

    // -- ACKNOWLEDGE_DRIFT: clear the outstanding drift flags for a source ---------
    if (action === 'acknowledge_drift') {
      await acknowledgeDrift(source_type, source_id)
      return Response.json({ ok: true })
    }

    // -- GENERATE: propose descriptions from real schema + samples (not saved) ----
    if (action === 'generate') {
      if (source_type === 'prism') {
        const gen = await generatePrismDraft(source_id)
        if (gen.ok) return Response.json({ draft: gen.draft ?? [], diagnostics: gen.diagnostics, summary: gen.summary, warning: gen.warning })
        return Response.json({ error: gen.error || 'Generation failed' }, { status: gen.status || 500 })
      }
      if (source_type === 'api') {
        const gen = await generateApiDraft(source_id)
        if (gen.ok) return Response.json({ draft: gen.draft ?? [], summary: gen.summary })
        return Response.json({ error: gen.error || 'Generation failed' }, { status: gen.status || 500 })
      }
      // database (default)
      const schema = await getOrFetchSchema(source_id)
      if (!schema || schema.error) {
        return Response.json({ error: schema?.error || 'Schema not available for this source' }, { status: 400 })
      }
      // Record schema state (fingerprint + field list) so drift is detected here too,
      // consistent with the background refresh path (lib/tools.ts).
      try { await recordSchemaState('database', source_id, extractSchemaFields(schema)) } catch { /* best-effort */ }
      // Sample a few rows from up to 6 tables — same approach as schema-preview.
      // Dialect-aware (T-SQL has no LIMIT) and dimension tables first, so a wide schema's
      // asset master is sampled even when it isn't among the first tables listed.
      const { sampleRowsSql, pickSampleTables } = await import('@/lib/sql-sample')
      let dialect = ''
      try { const d = await sql`SELECT dialect FROM db_connections WHERE id = ${source_id}`; dialect = String((d[0] as { dialect?: string } | undefined)?.dialect || '') } catch { /* default dialect */ }
      const dLim = await (await import('@/lib/source-limits')).getLimits()
      const tables = pickSampleTables(schema.tables || [], dLim.describe_sample_tables)
      const samples: Record<string, unknown[]> = {}
      await Promise.all(tables.map(async t => {
        try {
          const name = t.schema && t.schema !== 'public' ? `${t.schema}.${t.name}` : t.name
          const r = await runTool('query_database', { connection_id: source_id, sql: sampleRowsSql(dialect, name, 3) }) as { rows?: unknown[] } | null
          if (r?.rows?.length) samples[name] = r.rows
        } catch { /* skip tables that error */ }
      }))
      // 16k chars (~4k tokens): enough for a few dozen tables, so a lakehouse's later tables aren't cut.
      const schemaText = formatSchemaForPrompt(schema, { maxChars: 16000 })
      // Tier 1 — harvest the catalog the customer already curated (column comments/tags).
      // Best-effort: [] when the engine has no catalog. Fed to the LLM as context so it
      // reuses existing descriptions and focuses on the analytical fields it must infer.
      let catalog: CatalogField[] = []
      try { catalog = await harvestCatalog(source_id) } catch { /* best-effort */ }
      const catalogHints = catalog.filter(c => c.description).slice(0, 300)
        .map(c => `${c.object_key}: ${c.description}`).join('\n')
      const promptText = catalogHints
        ? `${schemaText}\n\nKnown field descriptions from the data catalog (reuse these where present; focus on inferring role/unit/aggregation):\n${catalogHints}`
        : schemaText
      // Two bounded calls in parallel: table/column descriptions + the structured model
      // (role/unit/aggregation/accumulation + confidence). Everything comes back proposed.
      // Wide schemas are drafted in batches of whole tables (~60 columns each). One call for a
      // 23-table lakehouse (~250 columns) needs ~35k output tokens and was cut off mid-JSON,
      // losing every field. Batches run 3 at a time; results are merged, and a batch that
      // fails only costs its own tables.
      const batches = batchTablesByColumns(schema.tables || [], dLim.describe_batch_columns)
      const runBatch = async (tbls: NonNullable<typeof schema.tables>) => {
        if (batches.length <= 1) return Promise.all([describeSchema(promptText, samples), proposeStructured(promptText, samples)])
        const sub = { ...schema, tables: tbls }
        const names = new Set(tbls.map(t => t.schema && t.schema !== 'public' ? `${t.schema}.${t.name}` : t.name))
        const subSamples = Object.fromEntries(Object.entries(samples).filter(([k]) => names.has(k)))
        const subText = formatSchemaForPrompt(sub, { maxChars: 16000 }) + (catalogHints ? `\n\nKnown field descriptions from the data catalog (reuse these where present; focus on inferring role/unit/aggregation):\n${catalogHints}` : '')
        return Promise.all([describeSchema(subText, subSamples), proposeStructured(subText, subSamples)])
      }
      const results: Array<Awaited<ReturnType<typeof runBatch>>> = []
      const par = dLim.describe_parallel
      for (let i = 0; i < batches.length; i += par) results.push(...await Promise.all(batches.slice(i, i + par).map(runBatch)))
      const merge = <T extends { ok: boolean; reason?: string; items?: unknown[] }>(rs: T[]): T => {
        const ok = rs.filter(r => r.ok)
        return { ...(ok[0] || rs[0]), ok: ok.length > 0, items: ok.flatMap(r => r.items || []), reason: ok.length ? undefined : rs.find(r => r.reason)?.reason } as T
      }
      const descRes = merge(results.map(r => r[0]))
      const structRes = merge(results.map(r => r[1]))
      const failedBatches = results.filter(r => !r[0].ok && !r[1].ok).length
      if (!descRes.ok && !structRes.ok) {
        return Response.json({ error: structRes.reason || descRes.reason || 'Generation failed' }, { status: 502 })
      }
      // Observability: both helpers swallow their own errors, so a half-failure used to
      // produce a silent "0 fields". Log each failure with its reason.
      if (!descRes.ok) log.warn({ service: 'api_semantic', source_id, reason: descRes.reason }, 'describeSchema failed during generate')
      if (!structRes.ok) log.warn({ service: 'api_semantic', source_id, reason: structRes.reason }, 'proposeStructured failed during generate')

      // Merge: structured column rows carry description+role+confidence; keep table-level
      // description rows from the describe pass. Structured description wins when present.
      const structByKey = new Map((structRes.items ?? []).map(i => [i.object_key, i]))
      const tableItems = (descRes.items ?? []).filter(i => i.object_type === 'table')
      const descCols = (descRes.items ?? []).filter(i => i.object_type === 'column')
      const descByKey = new Map(descCols.map(i => [i.object_key, i.description]))
      const columnItems = [...structByKey.values()].map(s => ({
        ...s,
        description: s.description || descByKey.get(s.object_key) || '',
      }))
      // Fallback so columns are NEVER silently dropped when only the structured pass
      // fails or returns empty: surface any described column the structured pass missed
      // as a proposed, description-only row (role/unit left blank for the user to fill).
      const seen = new Set(columnItems.map(c => c.object_key))
      for (const c of descCols) {
        if (seen.has(c.object_key)) continue
        columnItems.push({
          object_type: 'column', object_key: c.object_key, description: c.description,
          role: null, data_type: null, unit: null, default_aggregation: null,
          accumulation: null, confidence: 0, evidence: null, status: 'proposed',
        })
      }
      // Tier 1 merge: catalog wins on description; catalog columns the LLM pass missed are
      // added (coverage no longer depends on the LLM completing); every column gets a
      // provenance source + any governance tags. knownKeys bounds catalog-only additions
      // to columns actually in the introspected schema, so a harvest that reaches past
      // introspectSchema's table cap can't inject fields the dictionary never saw.
      const knownKeys = new Set(extractSchemaFields(schema).map(f => f.object_key))
      const mergedCols = mergeCatalogColumns(columnItems, catalog, knownKeys)
      // Map every key back to the schema's own spelling (the AI drops `dbo.` and the like).
      const { normalizeDraftKeys } = await import('@/lib/semantic-keys')
      const norm = normalizeDraftKeys([...tableItems, ...mergedCols] as Array<{ object_type: string; object_key: string; role?: string | null; description?: string | null }>, knownKeys)
      if (norm.remapped || norm.dropped) log.info({ service: 'api_semantic', source_id, remapped: norm.remapped, dropped: norm.dropped }, 'draft keys normalised')
      const draft = norm.items as typeof mergedCols
      if (draft.length === 0) {
        log.warn({ service: 'api_semantic', source_id, descOk: descRes.ok, structOk: structRes.ok,
          descItems: descRes.items?.length ?? 0, structItems: structRes.items?.length ?? 0, catalogItems: catalog.length },
          'generate produced 0 fields')
      }
      // When nothing came back, tell the user why instead of showing an empty list.
      const warning = draft.length === 0
        ? (structRes.reason || descRes.reason || 'The AI did not return any fields for this schema. Try again, or add fields manually with “+ Add”.')
        : failedBatches ? `${failedBatches} of ${batches.length} groups of tables could not be drafted; their columns are missing. Analyze again to retry them.` : undefined
      return Response.json({ draft, structured: true, warning })
    }

    // -- UPSERT: save confirmed/edited descriptions -------------------------------
    if (action === 'upsert') {
      const items = Array.isArray(body.items) ? body.items : []
      if (items.length > MAX_ITEMS_PER_UPSERT) {
        return Response.json({ error: `too many items (${items.length}); max ${MAX_ITEMS_PER_UPSERT} per call` }, { status: 400 })
      }
      // Reject an over-long key outright (a real table.column key is never this long) —
      // surfaces a bug rather than silently storing junk.
      const badKey = items.find((it: { object_key?: unknown }) => String(it?.object_key || '').trim().length > MAX_KEY_LEN)
      if (badKey) return Response.json({ error: `object_key exceeds ${MAX_KEY_LEN} chars` }, { status: 400 })
      let saved = 0
      for (const it of items) {
        const objectType = it.object_type === 'column' ? 'column' : 'table'
        const objectKey = String(it.object_key || '').trim()
        const description = sanitizeDescription(String(it.description || ''))  // bounded, single-line, control-stripped
        const s = coerceStructured(it)   // validated structured fields (role/unit/aggregation/accumulation/…)
        // Provenance (migration 034): where this field's meaning came from, + governance tags.
        const srcVal = ['catalog', 'ai', 'manual'].includes(String(it.source)) ? String(it.source) : null
        const tagsVal = Array.isArray(it.tags) ? JSON.stringify((it.tags as unknown[]).filter(t => typeof t === 'string')) : null
        if (!objectKey) continue
        if (!description && !hasStructured(s)) {
          // Nothing to store (no description and no structured fields) → clear the entry.
          await sql`DELETE FROM semantic_descriptions WHERE source_type=${source_type} AND source_id=${source_id} AND object_key=${objectKey}`
          continue
        }
        await sql`
          INSERT INTO semantic_descriptions
            (source_type, source_id, object_type, object_key, description,
             role, data_type, unit, default_aggregation, additivity, accumulation, time_grain, status, confidence, evidence,
             source, tags, created_by, updated_at)
          VALUES
            (${source_type}, ${source_id}, ${objectType}, ${objectKey}, ${description},
             ${s.role}, ${s.data_type}, ${s.unit}, ${s.default_aggregation}, ${s.additivity}, ${s.accumulation}, ${s.time_grain}, ${s.status}, ${s.confidence}, ${s.evidence},
             ${srcVal}, ${tagsVal}, ${session.id}, ${nowExpr()})
          ON CONFLICT(source_type, source_id, object_key)
          DO UPDATE SET description=${description}, object_type=${objectType},
             role=${s.role}, data_type=${s.data_type}, unit=${s.unit}, default_aggregation=${s.default_aggregation},
             additivity=${s.additivity}, accumulation=${s.accumulation}, time_grain=${s.time_grain},
             status=${s.status}, confidence=${s.confidence}, evidence=${s.evidence},
             source=${srcVal}, tags=${tagsVal}, updated_at=${nowExpr()}`
        saved++
      }
      // Phase 6: keep the Cube engine's generated schema in step with the model.
      // Fire-and-forget; no-ops when CUBE_MODEL_DIR is unset (Cube not deployed).
      // Phase 8: once resynced, probe whether the source actually serves through
      // Cube (compiles + Cube can connect + builds the pre-agg) and record it, so the
      // Databases tab shows "Cube-serving ✓" vs "Cube unreachable ⚠" rather than
      // implying a verified model is automatically servable. Still fire-and-forget.
      if (source_type === 'database') {
        resyncCubeModel().then(() => probeCubeServing(source_id)).catch(() => {})
      }
      return Response.json({ ok: true, saved })
    }

    // -- DELETE: one key, or all for the source -----------------------------------
    if (action === 'delete') {
      if (body.all === true) {
        await sql`DELETE FROM semantic_descriptions WHERE source_type=${source_type} AND source_id=${source_id}`
        if (source_type === 'database') resyncCubeModel().catch(() => {})
        return Response.json({ ok: true })
      }
      const objectKey = String(body.object_key || '').trim()
      if (!objectKey) return Response.json({ error: 'object_key required' }, { status: 400 })
      await sql`DELETE FROM semantic_descriptions WHERE source_type=${source_type} AND source_id=${source_id} AND object_key=${objectKey}`
      if (source_type === 'database') resyncCubeModel().catch(() => {})
      return Response.json({ ok: true })
    }

    return Response.json({ error: 'Unknown action' }, { status: 400 })
  } catch (err) {
    log.error({ service: 'api_semantic', err }, 'POST /api/semantic failed')
    return Response.json({ error: (err as Error).message }, { status: 500 })
  }
}
