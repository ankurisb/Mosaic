// lib/data-spill.ts — keep the full data, show the model a preview.
//
// Runs in runTool AFTER the tool and its data-access rules (blocked columns are already stripped),
// for every data tool. When a result holds more records than belong in a prompt, the FULL result is
// saved as a data file and the inline copy becomes a preview marked incomplete_result with the
// file id. Analysis tools (combine_sources, run_statistical_analysis, run_code) read the file by id,
// so a month of data is analysed whole and no value is ever retyped by the model.
import { saveGeneratedFile, getGeneratedFileForUser, readGeneratedFileBytes } from './generated-files'
import { withIncomplete, annotateCompleteness, type IncompleteInfo } from './completeness'

export const DATA_TOOLS = new Set(['query_database', 'call_api', 'query_prism', 'read_file_server', 'query_airbyte', 'combine_sources'])
/** More records than this inline → spill to a file (the prompt gets a preview). */
export const INLINE_MAX_RECORDS = 200
export const PREVIEW_RECORDS = 40
/** Time-series results (key → points): more points than this in total → spill. */
export const INLINE_MAX_POINTS = 600

type Ctx = { userId?: string; conversationId?: string } | undefined
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

const ARRAY_KEYS = ['rows', 'data', 'records', 'items', 'results', 'devices', 'assets', 'customers', 'alarms', 'value', 'hits']

/** The record array of a result: a common key, else the largest array of objects (any envelope). */
function recordKey(r: Record<string, unknown>): string | undefined {
  const common = ARRAY_KEYS.find(k => Array.isArray(r[k]))
  if (common) return common
  let best: string | undefined, n = 0
  for (const [k, v] of Object.entries(r)) if (Array.isArray(v) && v.length > n && v.slice(0, 3).every(isObj)) { best = k; n = v.length }
  return best
}

async function save(tool: string, result: unknown, ctx: Ctx): Promise<{ id: string; name: string } | null> {
  if (!ctx?.userId) return null
  try {
    const name = `${tool}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
    const meta = await saveGeneratedFile({ conversationId: ctx.conversationId || null, userId: ctx.userId, name, mime: 'application/json', bytes: Buffer.from(JSON.stringify(result)) })
    return { id: meta.id, name: meta.name }
  } catch { return null }
}

function numStats(pts: Array<Record<string, unknown>>) {
  const vals = pts.map(p => Number(p.value ?? p.v)).filter(Number.isFinite)
  if (!vals.length) return { points: pts.length }
  let min = Infinity, max = -Infinity, sum = 0
  for (const v of vals) { if (v < min) min = v; if (v > max) max = v; sum += v }
  const ts = (p: Record<string, unknown>) => p.ts ?? p.t ?? p.timestamp
  return { points: pts.length, numeric: vals.length, min, max, mean: +(sum / vals.length).toPrecision(6), first_ts: ts(pts[0]), last_ts: ts(pts[pts.length - 1]) }
}

export async function spillLargeResult(tool: string, result: unknown, ctx: Ctx): Promise<unknown> {
  if (!DATA_TOOLS.has(tool) || !isObj(result) || result.error || result.blocked) return result

  // Tabular / list results
  const key = recordKey(result)
  if (key) {
    const arr = result[key] as unknown[]
    // Few records but very wide ones (big JSON documents) are spilled too.
    if (arr.length <= INLINE_MAX_RECORDS && JSON.stringify(result).length <= SPILL_CHARS) return result
    const file = await save(tool, result, ctx)
    if (!file) return result   // no user context: the char cap + completeness note still apply
    // Was the SOURCE itself cut (row cap, admin limit, pages left)? Keep its own explanation.
    const src = (annotateCompleteness(tool, result) as { incomplete_result?: IncompleteInfo }).incomplete_result
    const wasCut = !!src
    const shown = Math.min(PREVIEW_RECORDS, Math.max(3, Math.floor(arr.length / 4)))
    const out = { ...result, [key]: arr.slice(0, shown), truncated: undefined, _capped: undefined }
    return withIncomplete(out, {
      returned: shown, total: src?.total && src.total > arr.length ? src.total : arr.length,
      reason: `inline preview of ${shown} of ${arr.length} ${key}; all ${arr.length} are in the data file${wasCut ? `, but the source itself had more (${src!.reason})` : ''}`,
      how_to_get_all: wasCut ? `The data file holds the ${arr.length} fetched. For the rest: ${src!.how_to_get_all}` : 'The data file is complete — analyse it rather than the preview.',
      data_file_id: file.id,
    })
  }

  // Time series: { series: { key: [{ts, value}, …] } } (Prism telemetry and similar)
  if (isObj(result.series)) {
    const series = result.series as Record<string, unknown>
    const total = Object.values(series).reduce<number>((n, v) => n + (Array.isArray(v) ? v.length : 0), 0)
    if (total <= INLINE_MAX_POINTS) return result
    const file = await save(tool, result, ctx)
    if (!file) return result
    const per = Math.max(5, Math.floor(INLINE_MAX_POINTS / 2 / Math.max(1, Object.keys(series).length)))
    const preview: Record<string, unknown> = {}, stats: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(series)) {
      const pts = (Array.isArray(v) ? v : []) as Array<Record<string, unknown>>
      stats[k] = numStats(pts)
      preview[k] = pts.length > per * 2 ? [...pts.slice(0, per), { gap: `${pts.length - per * 2} points omitted — in the data file` }, ...pts.slice(-per)] : pts
    }
    return withIncomplete({ ...result, series: preview, series_stats: stats }, {
      returned: Object.values(preview).reduce<number>((n, v) => n + (Array.isArray(v) ? v.length : 0), 0), total,
      reason: `inline preview (first and last points per key) of ${total} points; every point is in the data file, and series_stats summarises each key over ALL points`,
      how_to_get_all: 'The data file is complete — analyse it (or use series_stats) rather than the preview.',
      data_file_id: file.id,
    })
  }

  // Anything else too big for the prompt (nested by-date envelopes, wide objects): keep it whole in
  // a file and flag it, so the character cap that follows can't pass a cut-off result as complete.
  const size = JSON.stringify(result).length
  if (size > SPILL_CHARS) {
    const file = await save(tool, result, ctx)
    if (file) return withIncomplete(result, { returned: 0, reason: `result is ${size.toLocaleString()} chars — larger than the model is shown; it will appear cut off`, how_to_get_all: 'The data file is complete — analyse it with run_code or combine_sources, or narrow the request.', data_file_id: file.id })
  }
  return result
}

/** Non-tabular results larger than this are saved whole and flagged (the chat cap is 32–44k). */
export const SPILL_CHARS = 30_000

/**
 * Load a saved data file as rows, for combine_sources / run_statistical_analysis.
 * Accepts any tool's saved result: a row array, {rows|data|…: [...]}, {series: {key: points}}
 * (flattened to {key, ts, value}), or MCP tag history (via extractSeries → {t, v, q}).
 */
export async function loadDataFileRows(id: string, ctx: { userId: string; userRole?: string }): Promise<{ name: string; rows: Record<string, unknown>[] } | { error: string }> {
  const row = await getGeneratedFileForUser(String(id), ctx.userId, ctx.userRole || 'user')
  if (!row) return { error: `Data file ${id} not found.` }
  let raw: unknown
  try { raw = JSON.parse((await readGeneratedFileBytes(row)).toString('utf8')) } catch { return { error: `Data file ${id} is not JSON data.` } }
  // MCP results are wrapped: { result: … } / { via, result }
  const unwrap = (v: unknown): unknown => isObj(v) && 'result' in v && !recordKey(v) && !isObj(v.series) ? unwrap(v.result) : v
  const v = unwrap(raw)
  if (Array.isArray(v) && v.every(isObj)) return { name: row.name, rows: v as Record<string, unknown>[] }
  if (isObj(v)) {
    const key = recordKey(v)
    if (key && (v[key] as unknown[]).every(isObj)) return { name: row.name, rows: v[key] as Record<string, unknown>[] }
    if (isObj(v.series)) {
      const rows: Record<string, unknown>[] = []
      for (const [k, pts] of Object.entries(v.series as Record<string, unknown>)) for (const p of (Array.isArray(pts) ? pts : []) as Array<Record<string, unknown>>) {
        const ts = p.ts ?? p.t
        rows.push({ key: k, ts: typeof ts === 'number' ? new Date(ts).toISOString() : ts, value: p.value ?? p.v })
      }
      return { name: row.name, rows }
    }
  }
  try {
    const { extractSeries } = await import('./oee')
    const s = extractSeries(v)
    if (s.length) return { name: row.name, rows: s.map(x => ({ t: new Date(x.t).toISOString(), v: x.v, q: x.q ?? null })) }
  } catch { /* fallthrough */ }
  return { error: `Data file ${id} holds no rows I can read as a table.` }
}
