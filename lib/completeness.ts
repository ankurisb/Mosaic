// lib/completeness.ts — one completeness contract for every data tool, in every loop (chat, Deep
// Research, Diagnose, agents, Copilot).
//
// The failure it prevents: a source returns PART of the data (a row cap, page 1 of N, the first
// 1,000 points of a month) and nothing in the result says so prominently, so the model computes
// totals, trends and rankings from a slice and presents them as complete. Each source signals
// partiality differently (truncated:true, _capped, total > items, a pagination note, a cap hit
// exactly). This module normalises them all into ONE top-level field, placed first so it survives
// any later character cap:
//
//   incomplete_result: { returned, total?, reason, how_to_get_all, data_file_id?, warning }

export interface IncompleteInfo {
  returned: number
  total?: number | null
  reason: string
  how_to_get_all: string
  data_file_id?: string
}

export const INCOMPLETE_WARNING = 'INCOMPLETE — this is only part of the data. Do NOT compute totals, averages, counts, trends, rankings or Pareto from it as if it were complete.'

/** Put incomplete_result FIRST in the object (a later character cap keeps the head). */
export function withIncomplete<T extends Record<string, unknown>>(result: T, info: IncompleteInfo): T & { incomplete_result: IncompleteInfo & { warning: string } } {
  const { incomplete_result: _old, ...rest } = result as Record<string, unknown>
  const warning = `${INCOMPLETE_WARNING} ${info.how_to_get_all}${info.data_file_id ? ` The full data is saved as file ${info.data_file_id}: analyse it with combine_sources (tables: {name: {data_file_id}}), run_statistical_analysis (data_file_id) or run_code (input_file_ids).` : ''}`
  return { incomplete_result: { ...info, warning }, ...rest } as T & { incomplete_result: IncompleteInfo & { warning: string } }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Per-tool advice on how to get the full set (falls back to generic advice). */
const HOW: Record<string, string> = {
  query_database: 'Aggregate in SQL (GROUP BY day/shift/machine, SUM/COUNT/AVG) so the answer fits, narrow with WHERE, or re-run with to_file:true to pull the full set (up to the file-row limit for the source) into a data file for analysis.',
  call_api: 'Narrow the request (date range, filters, a specific resource) or read the full data file if one is given.',
  query_prism: 'For trends use agg (AVG/SUM/MIN/MAX/COUNT) with interval (e.g. 3600000 for hourly, 86400000 for daily) so the server aggregates, or narrow startTs/endTs; read the full data file if one is given.',
  read_file_server: 'Read the full data file if one is given, or filter/aggregate with combine_sources.',
  combine_sources: 'Aggregate in the SQL (GROUP BY) so the answer fits, or raise max_rows (≤10,000).',
  run_code: 'Print aggregates/summaries instead of raw data, or write results to a file in /outputs.',
}
const howFor = (tool: string) => HOW[tool] || 'Narrow the request or aggregate at the source so the full set fits.'

/** The record list inside a result (first array among common keys, or the result itself). */
function mainArray(r: Record<string, unknown>): { key: string; arr: unknown[] } | null {
  for (const k of ['rows', 'data', 'records', 'items', 'results', 'devices', 'assets', 'customers', 'alarms', 'value', 'hits']) {
    if (Array.isArray(r[k])) return { key: k, arr: r[k] as unknown[] }
  }
  return null
}

/**
 * Detect partial results from any data tool and normalise them to incomplete_result.
 * Pure: never fetches; a tool that knows more (a data file, the true total) marks itself with
 * withIncomplete() and is left as is.
 */
export function annotateCompleteness(tool: string, result: unknown): unknown {
  if (!isObj(result) || result.error || result.blocked || result.incomplete_result) return result
  const how = howFor(tool)

  // query_database / combine_sources / excel: truncated:true
  if (result.truncated === true) {
    const a = mainArray(result)
    const returned = a ? a.arr.length : Number(result.rowCount ?? result.row_count ?? 0)
    const total = Number(result.row_count ?? result.total_rows ?? result.total ?? NaN)
    const adminNote = typeof result.row_limit === 'string' ? ` The limit is the file server's "Max rows per file" setting — an admin can raise it in Settings → File servers.` : ''
    return withIncomplete(result, { returned, total: Number.isFinite(total) && total > returned ? total : null, reason: `row limit reached (${returned} rows returned)`, how_to_get_all: how + adminNote })
  }
  // call_api: _capped / _total / _returned
  if (result._capped === true) {
    return withIncomplete(result, { returned: Number(result._returned ?? 0), total: Number(result._total ?? NaN) || null, reason: `record cap reached`, how_to_get_all: how })
  }
  // call_api pagination stopped early
  if (typeof result._pagination_note === 'string' && /remaining pages not read/.test(result._pagination_note)) {
    const a = mainArray(result)
    return withIncomplete(result, { returned: a ? a.arr.length : 0, reason: result._pagination_note, how_to_get_all: how })
  }
  // run_code
  if (result.stdout_truncated === true) {
    return withIncomplete(result, { returned: String(result.stdout ?? '').length, reason: 'stdout cut at the sandbox limit', how_to_get_all: how })
  }
  // list endpoints that report a total (Prism devices/assets/…, Elasticsearch hits)
  const a = mainArray(result)
  const total = Number(result.total ?? result.totalElements ?? result.total_count ?? NaN)
  if (a && Number.isFinite(total) && total > a.arr.length) {
    return withIncomplete(result, { returned: a.arr.length, total, reason: `${a.arr.length} of ${total} ${a.key} returned`, how_to_get_all: how })
  }
  // file sheets: any sheet truncated
  if (Array.isArray(result.sheets) && (result.sheets as Array<Record<string, unknown>>).some(s => s?.truncated)) {
    const cut = (result.sheets as Array<Record<string, unknown>>).filter(s => s?.truncated)
    return withIncomplete(result, { returned: cut.reduce((n, s) => n + (Array.isArray(s.rows) ? s.rows.length : 0), 0), total: cut.reduce((n, s) => n + Number(s.row_count || 0), 0), reason: `sheet(s) ${cut.map(s => s.sheet).join(', ')} cut at the row limit`, how_to_get_all: how })
  }
  return result
}
