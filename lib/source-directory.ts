// lib/source-directory.ts — the data-source directory for Deep Research, Deep Diagnose and agents.
//
// Chat has always listed every configured source in its prompt (databases with dialect, the API
// catalog, PRISM instances, file servers, MCP servers). The research/diagnose/agent loops only saw
// the harvested entity catalog, so any source not in the catalog had to be rediscovered by each
// sub-agent out of a ~6-call budget — and an MCP historian was missed entirely. This builds one
// compact directory, scoped to the caller's allowedSources, for every non-chat loop.
import { getDb } from './db'

const isPinnedBy = (pinned: Set<string>) => (r: Record<string, unknown>) =>
  pinned.size > 0 && (pinned.has(String(r.id)) || (r.service_id != null && pinned.has(String(r.service_id))))

export async function sourceDirectory(allowedSources?: string[]): Promise<string> {
  const sql = getDb()
  const scoped = allowedSources && allowedSources.length ? new Set(allowedSources) : null
  const inScope = (r: Record<string, unknown>) => !scoped || scoped.has(String(r.id)) || (r.service_id != null && scoped.has(String(r.service_id)))
  const pinned = isPinnedBy(scoped || new Set())
  const q = <T>(p: Promise<T>) => p.catch(() => [] as unknown as T)
  const [dbs, apis, prisms, files] = await Promise.all([
    q(sql`SELECT id, label, dialect, description FROM db_connections ORDER BY created_at ASC` as unknown as Promise<Record<string, unknown>[]>),
    q(sql`SELECT c.id, c.label, c.description, s.id as service_id, s.label as service_label, c.base_path FROM api_connections c JOIN api_services s ON s.id = c.service_id WHERE COALESCE(s.status,'published')='published' ORDER BY s.created_at ASC, c.created_at ASC` as unknown as Promise<Record<string, unknown>[]>),
    q(sql`SELECT id, label, environment FROM prism_instances WHERE active = true ORDER BY created_at ASC` as unknown as Promise<Record<string, unknown>[]>),
    q(sql`SELECT id, label, transport, file_types FROM file_servers ORDER BY created_at ASC` as unknown as Promise<Record<string, unknown>[]>),
  ])
  const parts: string[] = []

  const dbIn = dbs.filter(inScope)
  if (dbIn.length) {
    const { getOrFetchSchema, formatSchemaForPrompt } = await import('./tools')
    const lines = await Promise.all(dbIn.slice(0, 40).map(async c => {
      const head = `- id:"${c.id}" | "${c.label}" | ${c.dialect}${c.description ? ` — ${String(c.description).slice(0, 140)}` : ''}`
      let schema: Awaited<ReturnType<typeof getOrFetchSchema>> = null
      try { schema = await getOrFetchSchema(String(c.id)) } catch { /* not cached yet */ }
      // Scoped sources: full schema. Others: the exact (schema-qualified) table names, so a query
      // never fails on "relation … does not exist" for want of the schema prefix.
      if (pinned(c)) { const block = formatSchemaForPrompt(schema, { maxChars: 5000 }); return block ? `${head}\n${block}` : head }
      // Every schema shape: SQL tables (qualified), Mongo collections (with keys), Influx
      // measurements (tags + fields). Sub-agents used to guess "events"/"alarms" for a Mongo
      // collection called machine_events because only `tables` was read.
      const sum = schemaSummary(schema)
      return sum ? `${head}\n${sum}` : head
    }))
    parts.push(`Databases (query_database — aggregate in SQL; results are capped per source (the result says when), to_file:true pulls a much larger set into a data file):\n${lines.join('\n')}${dbIn.length > 40 ? `\n(+${dbIn.length - 40} more — check_data_sources lists all)` : ''}`)
  }

  const apiIn = apis.filter(inScope)
  if (apiIn.length) {
    const { buildApiCatalog } = await import('./chat-catalog')
    const rows = apiIn.map(c => ({ id: String(c.id), service_id: c.service_id != null ? String(c.service_id) : null, service_label: c.service_label != null ? String(c.service_label) : null, base_path: c.base_path != null ? String(c.base_path) : null, label: c.label != null ? String(c.label) : null, description: c.description != null ? String(c.description) : null, fieldGloss: '' }))
    const cat = buildApiCatalog(rows, { pinnedSet: scoped || new Set(), threshold: 30 })
    if (cat) parts.push(cat.trim())
  }

  const prIn = prisms.filter(inScope)
  if (prIn.length) parts.push(`PRISM IoT (query_prism — telemetry_history pages the whole window; for trends use agg + interval):\n` + prIn.map(p => `- instance_id:"${p.id}" | "${p.label}"${p.environment ? ` | ${p.environment}` : ''}`).join('\n'))

  const fIn = files.filter(inScope)
  if (fIn.length) parts.push(`File servers (read_file_server / list_files — whole files up to 100k rows; large ones come back as a preview + data file):\n` + fIn.map(f => `- id:"${f.id}" | "${f.label}" | ${f.transport}${f.file_types ? ` | ${f.file_types}` : ''}`).join('\n'))

  let mcp = ''
  try { const { loadMcpConns, mcpPromptSection } = await import('./mcp-prompt'); mcp = await mcpPromptSection(await loadMcpConns(allowedSources)) } catch { /* best effort */ }

  if (!parts.length && !mcp) return ''
  return `\n\n## Data sources you can use (ids are exact; call check_data_sources only if one seems unreachable)\n${parts.join('\n\n')}${mcp}\n\n` + COMPLETENESS_RULE
}

/** The one rule every loop gets about partial results and data files. */
export const COMPLETENESS_RULE =
  `Completeness: any tool result with incomplete_result is PART of the data — never compute totals, averages, trends, rankings or Pareto from it as if complete. ` +
  `If it carries a data_file_id, the full data is saved: analyse it with combine_sources (tables: {t: {data_file_id}}), run_statistical_analysis (data_file_id) or run_code (input_file_ids) — never copy values by hand. ` +
  `Otherwise aggregate at the source (SQL GROUP BY, PRISM agg+interval, compute_oee group_by) or narrow the window, and say in the answer what the figures cover.`

/** Compact object list for a database: qualified SQL tables, Mongo collections with keys, Influx
 *  measurements with tags/fields. Used by chat (unpinned DBs) and the research/agent directory. */
export function schemaSummary(schema: { tables?: Array<{ schema?: string; name: string }>; collections?: Array<{ name: string; sample_keys?: Array<{ name: string }> }>; measurements?: Array<{ name: string; tag_keys?: string[]; field_keys?: Array<{ name: string }> }> } | null): string {
  if (!schema) return ''
  const lines: string[] = []
  const tables = (schema.tables || []).map(t => (t.schema && t.schema !== 'public' ? `${t.schema}.${t.name}` : t.name))
  if (tables.length) lines.push(`tables: ${tables.slice(0, 40).join(', ')}${tables.length > 40 ? ` (+${tables.length - 40} more)` : ''}`)
  for (const c of (schema.collections || []).slice(0, 15)) lines.push(`collection ${c.name}: ${(c.sample_keys || []).map(k => k.name).filter(n => n !== '_id').slice(0, 15).join(', ')}`)
  for (const m of (schema.measurements || []).slice(0, 15)) lines.push(`measurement ${m.name}: tags ${(m.tag_keys || []).join(', ') || '—'}; fields ${(m.field_keys || []).map(f => f.name).join(', ') || '—'}`)
  return lines.length ? `  ${lines.join('\n  ')}` : ''
}
