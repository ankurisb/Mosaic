// lib/graph-learn.ts
// Learn-on-query: when a tool returns an entity list (tenants, assets, machines,
// lines, plants…), index those entities into the knowledge graph tagged with
// their HOME source. What Mosaic has seen once, it knows thereafter — in any
// conversation, on any surface — so a later "details of LMAT" routes to the
// system that actually holds LMAT instead of a vocabulary guess.
//
// The pure helpers (entityKindFromPath / findRecords / extractEntities /
// countDataRows) are unit-tested; learnFromToolResult wraps them with DB access
// and is strictly best-effort: it never throws and never blocks a reply.

import type { GraphNode, NodeKind } from './graph-model'
import { nodeId } from './graph-model'

// Last meaningful path segment → entity kind. Matches plurals, "get-" / "all-"
// prefixes and "-list" suffixes (FactoryOS/Django styles: /core/tenants,
// /asset/get-assets, /machines-list). Anything else is not an entity list.
const KIND_RULES: Array<{ re: RegExp; kind: NodeKind }> = [
  { re: /^tenants?$/, kind: 'tenant' },
  { re: /^(assets?|machines?|devices?|equipments?|equipment)$/, kind: 'asset' },
  { re: /^(lines?|cells?|stations?|work-?cent(er|re)s?)$/, kind: 'line' },
  { re: /^(plants?|sites?|factor(y|ies)|facilit(y|ies))$/, kind: 'plant' },
]

/** Entity kind for a listable endpoint path, or null when it isn't an entity list. */
export function entityKindFromPath(path: string): NodeKind | null {
  const clean = String(path || '').split('?')[0].replace(/\/+$/, '')
  const segs = clean.split('/').filter(Boolean)
  if (!segs.length) return null
  let last = segs[segs.length - 1].toLowerCase()
  // A trailing id-like segment (uuid / number / {param}) means a detail route.
  if (/^\{.*\}$|^:|^[0-9]+$|^[0-9a-f-]{16,}$/i.test(last)) return null
  last = last.replace(/^(get|all|list)[-_]/, '').replace(/^(get|all|list)[-_]/, '').replace(/[-_](list|all)$/, '')
  for (const r of KIND_RULES) if (r.re.test(last)) return r.kind
  return null
}

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v)

/** The largest array of objects anywhere in the first 3 levels of a response. */
export function findRecords(json: unknown): Rec[] {
  let best: Rec[] = []
  const walk = (v: unknown, depth: number) => {
    if (depth > 3 || v == null) return
    if (Array.isArray(v)) {
      const objs = v.filter(isRec)
      if (objs.length && objs.length >= v.length / 2 && objs.length > best.length) best = objs
      return
    }
    if (isRec(v)) for (const k of Object.keys(v)) walk(v[k], depth + 1)
  }
  walk(json, 0)
  return best
}

const ID_KEYS = ['id', 'uuid', '_id', 'pk']
const NAME_KEYS = ['name', 'label', 'title', 'display_name', 'displayName']

function pickKey(r: Rec, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = r[k]
    if (v != null && (typeof v === 'string' || typeof v === 'number') && String(v).trim()) return String(v).trim()
  }
  return undefined
}

/**
 * Turn an entity-list response into graph nodes for its home source. `endpoint`
 * is the path the data came from (used for the kind and kept as provenance).
 * Rows need a name-ish value; the id falls back to the name. Capped at 500.
 */
export function extractEntities(input: {
  sourceType: string; sourceId: string; sourceLabel: string; endpoint: string; json: unknown; kindHint?: NodeKind | null
}): GraphNode[] {
  const kind = input.kindHint ?? entityKindFromPath(input.endpoint)
  if (!kind) return []
  const singular = kind === 'tenant' ? 'tenant' : kind
  const rows = findRecords(input.json).slice(0, 500)
  const out: GraphNode[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    const label = pickKey(r, [...NAME_KEYS, `${singular}_name`, 'asset_name', 'machine_name', 'tenant_name', 'code'])
    if (!label) continue
    const natural = pickKey(r, [...ID_KEYS, `${singular}_id`, 'asset_id', 'machine_id', 'tenant_id', 'code']) || label
    const id = nodeId(input.sourceType, input.sourceId, kind, natural)
    if (seen.has(id)) continue
    seen.add(id)
    const props: Rec = { endpoint: input.endpoint.split('?')[0], source: input.sourceLabel, origin: 'learned' }
    for (const k of ['created_at', 'createdAt', 'code', 'type', 'status']) if (r[k] != null && typeof r[k] !== 'object') props[k] = r[k]
    out.push({ id, source_type: input.sourceType, source_id: input.sourceId, kind, natural_key: natural, label, props, status: 'active' })
  }
  return out
}

// Tools whose successful results are DATA (rows the user asked about), as opposed
// to catalogue/metadata lookups. Drives the stop-loss: a turn that has spent most
// of its budget without a single data row should stop and come back to the user.
const DATA_TOOLS = new Set(['query_database', 'call_api', 'query_prism', 'read_file_server', 'query_airbyte', 'query_mcp', 'combine_sources', 'run_statistical_analysis', 'deep_research'])

/** Rows of real data a tool result carries (0 for metadata, errors, empties). */
export function countDataRows(toolName: string, result: unknown): number {
  if (!DATA_TOOLS.has(toolName) || result == null) return 0
  if (isRec(result) && (result.error || result.blocked)) return 0
  if (Array.isArray(result)) return result.length
  const recs = findRecords(result)
  if (recs.length) return recs.length
  if (isRec(result)) {
    const rows = result.rows
    if (Array.isArray(rows)) return rows.length
    const keys = Object.keys(result).filter(k => !k.startsWith('_'))
    return keys.length ? 1 : 0
  }
  return typeof result === 'string' && result.trim() ? 1 : 0
}

/**
 * Best-effort: after a successful tool call, index any entity list it returned.
 * Never throws. Returns the number of nodes upserted (for logs/tests).
 */
export async function learnFromToolResult(toolName: string, input: Rec, result: unknown): Promise<number> {
  try {
    if (toolName !== 'call_api' || result == null || (isRec(result) && result.error)) return 0
    const path = String(input.path || '')
    const connId = String(input.connection_id || input.service_id || '')
    if (!connId) return 0
    const { getDb } = await import('./db')
    const sql = getDb()
    const rows = await sql`SELECT c.base_path, s.id AS service_id, s.label AS service_label
      FROM api_connections c JOIN api_services s ON s.id = c.service_id WHERE c.id = ${connId} LIMIT 1` as Rec[]
    if (!rows.length) return 0
    const endpoint = String(rows[0].base_path || '').split('?')[0].replace(/\/+$/, '') + (path.startsWith('/') || !path ? path : '/' + path)
    const nodes = extractEntities({
      sourceType: 'api', sourceId: String(rows[0].service_id), sourceLabel: String(rows[0].service_label || ''),
      endpoint, json: result,
    })
    if (!nodes.length) return 0
    const { upsertNodes } = await import('./graph-model')
    await upsertNodes(nodes)
    return nodes.length
  } catch {
    return 0
  }
}
