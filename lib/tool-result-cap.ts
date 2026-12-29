// lib/tool-result-cap.ts — one place that decides how much of a tool result the model sees, for chat,
// Deep Research sub-agents and agents alike. A silent slice is the worst outcome: the model treats
// what it can see as the whole data set and computes totals, trends or Pareto charts from part of
// it. So every cut says so, how much was cut, and what to do instead.

/** Per-tool budget (characters). Data tools get more; anything unlisted gets DEFAULT_CAP. */
export const TOOL_RESULT_CAPS: Record<string, number> = {
  query_prism: 40_000,
  query_database: 32_000,
  query_airbyte: 32_000,
  call_api: 32_000,
  // MCP results above 40k are already spilled to a file by the gateway with a preview; below that
  // they come through whole, so the cap here must sit above the gateway's inline limit.
  query_mcp: 44_000,
  // Deterministic computations: a month of shifts is ~40k. Cutting them would defeat their purpose.
  compute_oee: 60_000,
  screen_fleet_tags: 60_000,
  query_kepware: 60_000,
  run_digest: 60_000,
  run_code: 24_000,
  deep_research: 60_000,
  deep_diagnose: 60_000,
}
export const DEFAULT_CAP = 12_000

const NEEDS_AGG = new Set(['call_api', 'query_database', 'query_prism', 'query_airbyte', 'query_mcp'])

export function capToolResult(resultStr: string, toolName: string, opts: { scale?: number } = {}): string {
  const cap = Math.round((TOOL_RESULT_CAPS[toolName] ?? DEFAULT_CAP) * (opts.scale ?? 1))
  if (resultStr.length <= cap) return resultStr
  const pct = Math.round(resultStr.length / cap * 100)
  const aggNote = NEEDS_AGG.has(toolName)
    ? ` Do NOT compute totals, counts, trends, Pareto or ppm from these visible rows — they are a partial slice and any aggregate over them is wrong. Instead narrow the query (a date range, a specific resource, a smaller page_size, a server-side aggregate) so the full matching set fits, or pull the rows and aggregate them with run_code${toolName === 'query_mcp' ? ' — or, for OEE/downtime/MTBF/energy from machine tags, use compute_oee (group_by for trends)' : ''}.`
    : ` To get everything: narrow with WHERE/LIMIT, a date range, a smaller page_size, or request specific fields.`
  return resultStr.slice(0, cap) + `\n...[TRUNCATED: result was ${resultStr.length.toLocaleString()} chars (${pct}% of the ${cap.toLocaleString()}-char limit for ${toolName}). ` +
    `The first ${cap.toLocaleString()} chars are shown — treat this as a PARTIAL result, not the full set.${aggNote}]`
}
