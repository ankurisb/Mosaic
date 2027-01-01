// lib/mcp-prompt.ts — the one description of MCP servers that every reasoning loop sees: chat, Deep
// Research (planner + sub-agents), Deep Diagnose and agents. Before this existed only chat listed
// MCP tools; research sub-agents got query_mcp with no connection ids, guessed tool names and
// returned "no data" on questions chat could answer.
import { getDb } from './db'

export interface McpConnRow { id: string; label: string; description?: string | null; catalog_id?: string | null }

/** MCP connections enabled and inside the caller's scope (allowedSources = connection ids). */
export async function loadMcpConns(allowedSources?: string[]): Promise<McpConnRow[]> {
  try {
    const rows = await getDb()`SELECT id, label, description, catalog_id FROM mcp_connections WHERE enabled = true ORDER BY created_at ASC` as unknown as McpConnRow[]
    return allowedSources ? rows.filter(r => allowedSources.includes(String(r.id))) : rows
  } catch { return [] }
}

/** Prompt section: each server, its approved tools with exact argument names, and the machines
 *  compute_oee can calculate for. Best-effort: an unreachable server shows as such. */
export async function mcpPromptSection(conns: McpConnRow[]): Promise<string> {
  if (!conns.length) return ''
  const { listToolsForPrompt } = await import('./mcp-gateway')
  const { getAssetMaps } = await import('./mcp-oee')
  const blocks = await Promise.all(conns.map(async m => {
    let listed: Awaited<ReturnType<typeof listToolsForPrompt>> = { tools: [] }
    let unreachable = false
    try { listed = await listToolsForPrompt(String(m.id)) } catch { unreachable = true }
    let assets: string[] = []
    try { assets = (await getAssetMaps(String(m.id))).map(a => a.name) } catch { /* none */ }
    const descNote = m.description ? ` — ${String(m.description).slice(0, 160)}` : ''
    let holds: string | null = null
    try { const { sourceSummary } = await import('./mcp-gateway'); holds = await sourceSummary(String(m.id)) } catch { holds = null }
    const holdsLine = holds ? `\n    Holds: ${holds}. Questions about any of this belong to this server, even when the user does not name it.` : ''
    const toolLines = listed.tools.length
      ? listed.tools.map(t => `    • ${t.name}${t.description ? `: ${t.description}` : ''}${t.args ? ` [args: ${t.args}]` : ''}${t.needs_approval ? ' (changes data — needs a person\'s approval; will not run from chat)' : ''}`).join('\n') + (listed.note ? `\n    (${listed.note})` : '')
      : unreachable ? '    (server unreachable right now)' : `    (${listed.note || 'no approved tools'})`
    const assetLine = !assets.length ? `\n    No asset maps on this connection. To screen ONE tag across many machines (rising vibration, hottest machines) use screen_fleet_tags with tag_pattern, e.g. "[default]Plant/**/Vibration" — never loop query_mcp over machines.`
      : assets.length <= 40
        ? `\n    compute_oee machines on this connection (${assets.length}): ${assets.join(', ')} — use compute_oee (with group_by for trends/shifts) for OEE, downtime, MTBF/MTTR and energy per part; for several machines use ONE compute_oee call with assets; to screen one tag across machines use screen_fleet_tags; use query_mcp for other tags.`
        : `\n    compute_oee fleet on this connection: ${assets.length} machines (e.g. ${assets.slice(0, 12).join(', ')} …; this list is NOT complete). For rankings, plant/line comparisons or "which machines" questions make ONE compute_oee call with assets ["*"] or a pattern (and rollup_by) — never one call per machine. To COUNT or LIST machines (per plant: rollup_by) use compute_oee with list_only: true — it reads no history. To screen ONE tag across the fleet (rising vibration, temperature, current) use screen_fleet_tags — never loop query_mcp over machines. For one machine, pass its exact name.`
    const { OPCUA_CATALOG_ID, OPCUA_PROMPT } = await import('./mcp-opcua')
    const { LITMUS_CATALOG_ID, LITMUS_PROMPT } = await import('./mcp-litmus')
    const { KEPWARE_CATALOG_ID, KEPWARE_PROMPT } = await import('./mcp-kepware')
    const opcLine = m.catalog_id === KEPWARE_CATALOG_ID ? `\n    ${OPCUA_PROMPT}\n    ${KEPWARE_PROMPT} (connection_id "${m.id}")` : m.catalog_id === OPCUA_CATALOG_ID ? `\n    ${OPCUA_PROMPT}` : m.catalog_id === LITMUS_CATALOG_ID ? `\n    ${LITMUS_PROMPT}` : ''
    return `- connection_id:"${m.id}" | "${m.label}"${descNote}${holdsLine}\n${toolLines}${opcLine}${assetLine}`
  }))
  return '\n\n## MCP servers (query_mcp tool — use connection_id + tool_name)\nThe tool names below are NOT tools you can call directly: always call query_mcp({ connection_id, tool_name, arguments }). Use exactly the argument names shown (* = required).\n' +
    'When a server reports its time zone (gateway.timezone / utc_offset), compute plant days and shifts in it and LABEL every clock time with the zone it is in (e.g. "04:10 IST") — never call plant-local times UTC. Copy plant, line and machine names exactly from the tag paths (the line is the path segment, not inferred from the machine number). If a path you asked for does not exist, say so before using any other folder. Tag providers marked remote (Gateway Network) belong to ANOTHER gateway: the machine counts and status of a gateway or site come from its local providers only; report mirrored machines separately. A duration measured from a timestamp (down since, stuck since, last change) is only as good as the data in between: when a server reports data gaps, Bad-quality periods inside that span, or that the start is only when data resumed (after a gateway restart or an outage the timestamp is the moment data came back, so the true duration is LONGER: say "at least"), say so and give the gap; never present it as a clean duration.\n' + blocks.join('\n')
}
