// lib/entity-resolve.ts
// Resolve-before-route: find the named entities in a user's message in the
// knowledge graph, so routing is decided by the CATALOG (where an entity really
// lives) instead of the model guessing a system from vocabulary ("asset" → Prism).
//
// Pure functions (resolveEntities / suggestEntities / catalogNote) are unit-tested;
// resolveFromCatalog wraps them with the DB + the user's source scope.

import type { GraphNode } from './graph-model'
import { matchScore } from './graph-model'

export interface EntityMatch {
  label: string
  kind: string
  source_type: string
  source_id: string
  source_label: string
  natural_key: string
  /** The same physical thing in other systems: confirmed same-as links (Asset Explorer). */
  linked?: EntityMatch[]
  /** Suggested same-as links nobody has confirmed yet. */
  possible_links?: EntityMatch[]
}
export interface Resolution {
  /** Names that resolve to exactly one home source. */
  matches: EntityMatch[]
  /** Names found in MORE than one source — the user must pick (one chip question). */
  ambiguous: Array<{ label: string; candidates: EntityMatch[] }>
}

// Kinds that name things a user asks about. Structural/meta nodes are excluded.
const RESOLVABLE = new Set(['source', 'tenant', 'plant', 'line', 'asset', 'sensor'])

// Common words that also appear as entity labels (a tenant called "user", a line
// called "main"…). A bare match on these is noise, not intent.
const STOPWORDS = new Set([
  'the', 'and', 'for', 'all', 'any', 'new', 'old', 'top', 'get', 'set', 'add', 'run', 'use', 'out', 'off', 'per', 'via',
  'user', 'users', 'admin', 'test', 'tests', 'demo', 'default', 'dev', 'prod', 'staging', 'main', 'data', 'info', 'details',
  'line', 'lines', 'asset', 'assets', 'machine', 'machines', 'plant', 'plants', 'site', 'sites', 'tenant', 'tenants',
  'unit', 'units', 'system', 'source', 'report', 'today', 'daily', 'shift', 'shifts', 'total', 'none', 'null', 'other',
  'device', 'devices', 'sensor', 'sensors', 'energy', 'power', 'status', 'latest', 'last', 'first', 'next', 'week', 'month',
  'year', 'time', 'name', 'list', 'show', 'what', 'which', 'when', 'where', 'how', 'many', 'much', 'average', 'loss',
])

function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

/** Candidate surface forms of a node (label and natural key), filtered for noise. */
function namesOf(n: GraphNode): string[] {
  const out = new Set<string>()
  // Aliases (e.g. a Maximo asset number) only when they contain a letter: a bare number in a question ("over
  // 15000 hours") must not become an asset.
  const aliases = Array.isArray((n.props as Record<string, unknown>)?.aliases) ? ((n.props as Record<string, unknown>).aliases as unknown[]).map(String).filter(a => /[a-z]/i.test(a)) : []
  for (const v of [n.label, n.natural_key, ...aliases]) {
    const s = String(v || '').trim()
    if (s.length < 3 || s.length > 60) continue
    if (STOPWORDS.has(s.toLowerCase())) continue
    // Long opaque ids (uuids/hashes) are never typed by users.
    if (/^[0-9a-f-]{16,}$/i.test(s)) continue
    out.add(s)
  }
  return [...out]
}

type Link = { id: string; status: string }
const linksOf = (n: GraphNode): Link[] => Array.isArray((n.props as Record<string, unknown>)?.links) ? (n.props as Record<string, unknown>).links as Link[] : []

function baseMatch(n: GraphNode, labels: Map<string, string>): EntityMatch {
  const src = labels.get(n.source_id) || String((n.props as Record<string, unknown>)?.source || (n.props as Record<string, unknown>)?.system || n.source_id)
  return { label: n.label, kind: n.kind, source_type: n.source_type, source_id: n.source_id, source_label: src, natural_key: n.natural_key }
}
function toMatch(n: GraphNode, labels: Map<string, string>, byId?: Map<string, GraphNode>, skip: Set<string> = new Set()): EntityMatch {
  const m = baseMatch(n, labels)
  if (!byId) return m
  const linked = linksOf(n).filter(l => l.status === 'verified' && !skip.has(l.id)).map(l => byId.get(l.id)).filter((x): x is GraphNode => !!x)
  const possible = linksOf(n).filter(l => l.status === 'pending').map(l => byId.get(l.id)).filter((x): x is GraphNode => !!x)
  if (linked.length) m.linked = linked.map(x => baseMatch(x, labels))
  if (possible.length) m.possible_links = possible.slice(0, 5).map(x => baseMatch(x, labels))
  return m
}

/**
 * Whole-word, case-insensitive match of entity names inside `text`. A name found
 * in one source → match; in several sources → ambiguous. Longer names win over
 * names they contain ("VMC-101" over "VMC").
 */
export function resolveEntities(text: string, nodes: GraphNode[], sourceLabels: Map<string, string> = new Map()): Resolution {
  const msg = String(text || '')
  if (!msg.trim()) return { matches: [], ambiguous: [] }
  const hits = new Map<string, GraphNode[]>() // lower-cased surface → nodes
  const byId = new Map(nodes.map(n => [n.id, n]))
  // A label used by more than one entity in the same source (Maximo descriptions like "Centrifugal Pump") does
  // not identify anything: only unique labels (and keys) are names.
  const labelUse = new Map<string, number>()
  for (const n of nodes) { const k = `${n.source_type}:${n.source_id}|${String(n.label || '').toLowerCase()}`; labelUse.set(k, (labelUse.get(k) || 0) + 1) }
  for (const n of nodes) {
    if (!RESOLVABLE.has(n.kind) || n.status === 'retired') continue
    const dupLabel = (labelUse.get(`${n.source_type}:${n.source_id}|${String(n.label || '').toLowerCase()}`) || 0) > 1
    for (const name of namesOf(n)) {
      if (dupLabel && name === n.label && name !== n.natural_key) continue
      const re = new RegExp(`(^|[^A-Za-z0-9_-])${escapeRe(name)}($|[^A-Za-z0-9_-])`, 'i')
      if (!re.test(msg)) continue
      const key = name.toLowerCase()
      const arr = hits.get(key) || []
      if (!arr.some(x => x.id === n.id)) arr.push(n)
      hits.set(key, arr)
    }
  }
  // Drop surfaces fully contained in a longer matched surface.
  const keys = [...hits.keys()].sort((a, b) => b.length - a.length)
  const kept: string[] = []
  for (const k of keys) if (!kept.some(longer => longer.includes(k))) kept.push(k)

  const res: Resolution = { matches: [], ambiguous: [] }
  for (const k of kept) {
    const ns = hits.get(k)!
    const bySource = new Map<string, GraphNode>()
    for (const n of ns) if (!bySource.has(`${n.source_type}:${n.source_id}`)) bySource.set(`${n.source_type}:${n.source_id}`, n)
    const uniq = [...bySource.values()]
    if (uniq.length === 1) { res.matches.push(toMatch(uniq[0], sourceLabels, byId)); continue }
    // The same physical thing in several systems, linked and confirmed (Asset Explorer): one match that says
    // where else it lives, not a question to the user.
    const verifiedPair = (a: GraphNode, b: GraphNode) => linksOf(a).some(l => l.id === b.id && l.status === 'verified') || linksOf(b).some(l => l.id === a.id && l.status === 'verified')
    if (uniq.slice(1).every(n => verifiedPair(uniq[0], n) || uniq.some(m => m !== n && verifiedPair(m, n)))) {
      const primary = uniq[0]
      const m = toMatch(primary, sourceLabels, byId, new Set(uniq.map(n => n.id)))
      m.linked = [...uniq.slice(1).map(n => baseMatch(n, sourceLabels)), ...(m.linked || [])]
      res.matches.push(m)
      continue
    }
    // A dedicated system named after the entity (an API/DB source "Echjay") beats the
    // same name appearing as a TENANT row inside other multi-tenant systems. Without this,
    // Deep Research spread "downtime at Echjay" across three systems and found nothing.
    const dedicated = uniq.filter(n => n.kind === 'source' || n.kind === 'plant')
    if (dedicated.length === 1 && uniq.every(n => n === dedicated[0] || n.kind === 'tenant')) {
      res.matches.push(toMatch(dedicated[0], sourceLabels, byId))
      continue
    }
    res.ambiguous.push({ label: uniq[0].label, candidates: uniq.map(n => toMatch(n, sourceLabels)) })
  }
  return res
}

/** Closest entity names to `name` (for "I don't know X — did you mean…"). */
export function suggestEntities(name: string, nodes: GraphNode[], sourceLabels: Map<string, string> = new Map(), k = 5): Array<EntityMatch & { score: number }> {
  const q = String(name || '').trim()
  if (!q) return []
  const scored: Array<EntityMatch & { score: number }> = []
  for (const n of nodes) {
    if (!RESOLVABLE.has(n.kind) || n.status === 'retired') continue
    const { score } = matchScore(q, n.label || n.natural_key)
    let s = score
    if ((n.label || '').toLowerCase().startsWith(q.toLowerCase().slice(0, 3))) s = Math.max(s, 0.35)
    if (s >= 0.3) scored.push({ ...toMatch(n, sourceLabels), score: s })
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, k)
}

const art = (w: string) => /^[aeiou]/i.test(w) ? 'an' : 'a'

/** System-prompt note that pins resolved entities to their home source. */
export function catalogNote(r: Resolution): string {
  if (!r.matches.length && !r.ambiguous.length) return ''
  const lines: string[] = ['\n\n## Catalog routing for this message (authoritative)']
  for (const m of r.matches) {
    if (m.linked?.length) {
      const all = [m, ...m.linked]
      lines.push(`- "${m.label}" is one physical ${m.kind} known in several systems (links confirmed by an administrator): ${all.map(x => `"${x.label}" in "${x.source_label}" (${x.source_type}, id ${x.source_id}, key ${x.natural_key})`).join('; ')}. Use each system for what it holds (e.g. work orders, purchasing and history in the maintenance system; signals, OEE and downtime in the machine-data system) and join them by this link; do not ask which one is meant.`)
      continue
    }
    const keyNote = m.natural_key && m.natural_key !== m.label ? ` Its record key there is "${m.natural_key}"${/@/.test(m.natural_key) ? ' (identifier@site)' : ''}: use it to look the record up.` : ''
    lines.push(`- "${m.label}" is ${art(m.kind)} ${m.kind} in the source "${m.source_label}" (${m.source_type}, id ${m.source_id}).${keyNote} Answer questions about it from THAT source only${m.source_type === 'api' ? ' (call_api on one of its connections)' : m.source_type === 'mcp' ? ' (query_mcp, or compute_oee for OEE/downtime/MTBF/MTTR/energy, with connection_id ' + m.source_id + ')' : ''}; do NOT query other systems for it.${m.possible_links?.length ? ` It may also be ${m.possible_links.map(x => `"${x.label}" in "${x.source_label}"`).join(' or ')} (suggested link, not confirmed): if you use that, say the link is unconfirmed.` : ''}`)
  }
  for (const a of r.ambiguous) {
    lines.push(`- "${a.label}" exists in several places: ${a.candidates.map(c => `${art(c.kind)} ${c.kind} in "${c.source_label}"`).join('; ')}. If the message doesn't make clear which one is meant, ask the user with ask_user — phrase the options by what each one is (e.g. "the tenant" / "the machine on Line 1"), not by system names.`)
  }
  return lines.join('\n')
}

/**
 * DB wrapper: resolve against the graph, restricted to the sources the user can
 * see (or has scoped the conversation to). `allowed` holds source ids as the chat
 * uses them — db/prism/file/mcp ids and API CONNECTION ids — so API nodes (keyed
 * by service id) are admitted when any of the service's connections is allowed.
 */
export async function loadResolvableNodes(allowed: string[] | undefined): Promise<{ nodes: GraphNode[]; labels: Map<string, string> }> {
  const { loadGraph } = await import('./graph-model')
  const { getDb } = await import('./db')
  const sql = getDb()
  const g = await loadGraph()
  const labels = new Map<string, string>()
  const svcOfConn = new Map<string, string>()
  try {
    const [svcs, conns, dbs, prisms] = await Promise.all([
      sql`SELECT id, label FROM api_services` as Promise<Array<Record<string, unknown>>>,
      sql`SELECT id, service_id FROM api_connections` as Promise<Array<Record<string, unknown>>>,
      sql`SELECT id, label FROM db_connections`.catch(() => []) as Promise<Array<Record<string, unknown>>>,
      sql`SELECT id, label FROM prism_instances`.catch(() => []) as Promise<Array<Record<string, unknown>>>,
    ])
    for (const r of [...svcs, ...dbs, ...prisms]) labels.set(String(r.id), String(r.label || r.id))
    for (const c of conns) svcOfConn.set(String(c.id), String(c.service_id))
  } catch { /* labels are cosmetic; scope falls back to raw ids */ }
  const linkMap = new Map<string, Array<{ id: string; status: string }>>()
  for (const e of g.edges || []) {
    if (e.type !== 'same_as' || (e.status !== 'verified' && e.status !== 'pending')) continue
    for (const [x, y] of [[e.src, e.dst], [e.dst, e.src]]) { if (!linkMap.has(x)) linkMap.set(x, []); linkMap.get(x)!.push({ id: y, status: e.status }) }
  }
  const withLinks = g.nodes.map(n => linkMap.has(n.id) ? { ...n, props: { ...(n.props || {}), links: linkMap.get(n.id) } } : n)
  const graphIds = new Set(g.nodes.map(n => n.id))
  const all = [...withLinks, ...(await mcpAssetNodes(labels)).filter(n => !graphIds.has(n.id))]
  if (!allowed || !allowed.length) return { nodes: all, labels }
  const ok = new Set(allowed.map(String))
  for (const a of allowed) { const s = svcOfConn.get(String(a)); if (s) ok.add(s) }
  return { nodes: all.filter(n => ok.has(n.source_id)), labels }
}

/** Machines behind MCP servers (OPC UA, Ignition, Litmus …) are not in the harvested graph; the
 *  admin-saved asset maps name them. Without these, a machine that lives only in an MCP historian
 *  — or under the same name in an API tenant too — was routed by vocabulary instead of the catalog. */
export function mcpAssetNodesFrom(rows: Array<{ id: unknown; label: unknown; enabled?: unknown; asset_map?: unknown }>, labels?: Map<string, string>): GraphNode[] {
  const out: GraphNode[] = []
  for (const r of rows) {
    if (r.enabled === 0 || r.enabled === false) continue
    const id = String(r.id)
    let maps: unknown = r.asset_map
    if (typeof maps === 'string') { try { maps = JSON.parse(maps) } catch { maps = null } }
    if (!Array.isArray(maps) || !maps.length) continue
    labels?.set(id, String(r.label || id))
    for (const m of maps as Array<{ name?: unknown }>) {
      const name = String(m?.name || '').trim()
      if (!name) continue
      out.push({ id: `mcp:${id}:${name}`, source_type: 'mcp', source_id: id, kind: 'asset', natural_key: name, label: name, props: { source: String(r.label || id) }, status: 'active' } as GraphNode)
    }
  }
  return out
}

async function mcpAssetNodes(labels: Map<string, string>): Promise<GraphNode[]> {
  try {
    const { getDb } = await import('./db')
    const rows = await getDb()`SELECT id, label, enabled, asset_map FROM mcp_connections WHERE asset_map IS NOT NULL` as Array<Record<string, unknown>>
    return mcpAssetNodesFrom(rows as Array<{ id: unknown; label: unknown; enabled?: unknown; asset_map?: unknown }>, labels)
  } catch { return [] }
}

export async function resolveFromCatalog(text: string, allowed: string[] | undefined): Promise<Resolution> {
  try {
    const { nodes, labels } = await loadResolvableNodes(allowed)
    return resolveEntities(text, nodes, labels)
  } catch {
    return { matches: [], ambiguous: [] }
  }
}

// ── Scope check: unscoped data questions ─────────────────────────────────────
// A question that asks for numbers ("average avoidable loss per machine per day")
// but names no plant, machine or tenant must not be silently answered from
// whichever source the model picks first (live: it answered from the Sandbox
// demo DB). When ≥2 plants hold data, Mosaic asks which plant — options phrased
// as plant names from the catalog, never system ids or endpoints.

const DATA_Q = /\b(average|avg|mean|total|sum|how many|count|oee|downtime|uptime|losses?|output|production|produced|yield|scrap|rejects?|rejections?|utili[sz]ation|availability|performance|efficiency|mtbf|mttr|trends?|per (?:day|machine|shift|week|month|hour)|kwh|energy|consumption|throughput|cycle time|breakdowns?)\b/i

export function isDataQuestion(text: string): boolean { return DATA_Q.test(String(text || '')) }

export interface PlantScope { label: string; source_id: string; source_label: string; assets: number }

const TESTISH = /^(test\d*|demo|sandbox|plant\s*\d+|default|training|user)$/i

/** One scope per source that holds machines, named by its most human plant label. */
export function plantScopes(nodes: GraphNode[], sourceLabels: Map<string, string> = new Map()): PlantScope[] {
  const bySrc = new Map<string, { plants: string[]; assets: number; source_label: string }>()
  for (const n of nodes) {
    if (n.status === 'retired' || (n.kind !== 'asset' && n.kind !== 'plant')) continue
    const key = n.source_id
    const src = sourceLabels.get(n.source_id) || String((n.props as Record<string, unknown>)?.source || n.source_id)
    const e = bySrc.get(key) || { plants: [], assets: 0, source_label: src }
    if (n.kind === 'asset') e.assets++
    else if (n.label && !TESTISH.test(n.label.trim())) e.plants.push(n.label.trim())
    bySrc.set(key, e)
  }
  const out: PlantScope[] = []
  for (const [source_id, e] of bySrc) {
    if (!e.assets) continue
    const plant = e.plants[0]
    const isDemo = /sandbox|demo|built-in/i.test(e.source_label)
    const label = plant ? `${plant} · ${e.source_label}` : isDemo ? 'Demo machines (sandbox)' : e.source_label
    out.push({ label, source_id, source_label: e.source_label, assets: e.assets })
  }
  // Real customer plants first; dev/test systems next; sandbox/demo data last.
  const demo = (s: PlantScope) => /sandbox|demo/i.test(s.label) ? 2 : /\bdev\b|\btest|staging/i.test(s.source_label) ? 1 : 0
  return out.sort((a, b) => demo(a) - demo(b) || b.assets - a.assets)
}

// The question already says where to look: it names a system ("Using Maximo, …"), one of the sources by its
// label, or plainly asks about everything ("in total", "across all sites"). Gate run 31 Dec 2026: "Using Maximo,
// how many work orders are there in total?" was answered with "Which plant should I look at?".
const NAMES_SYSTEM = /\b(maximo|fabric|kepware|litmus|ignition|opc ?ua|factoryos|machineiq|snowflake|databricks|bigquery|redshift|sql server|thingsboard|uniqgrid|prism|historian|cmms|erp|mes|scada)\b/i
const ALL_SCOPE = /\b(in total|overall|altogether|company[- ]wide|fleet[- ]wide)\b|\b(all|every|each|across|whole|entire)\b(?:\s+\w+){0,2}\s+(sites?|plants?|factories|locations?|lines?|machines?|assets?|sources?)\b/i
// Subjects only a maintenance / asset management system holds (Maximo and the like), never a plant's production
// data: no plant to choose. Gate run 31 Dec 2026: "How many incidents are open?", "How many purchase requisitions
// are waiting for approval?" and four more were answered with "Which plant should I look at?".
const CMMS_SUBJECT = /\b(purchase (orders?|requisitions?)|requisitions?|\bPOs?\b|PRs\b|incidents?|known errors?|service requests?|contracts?|vendors?|suppliers?|invoices?|hazards?|precautions?|lock[- ]?out|tag[- ]?outs?|crafts?|labou?r (hours|codes?|cost)|general ledger|\bGL\b|financial period|job plans?|inspection results?|risk scores?|health scores?|asset status history|storerooms?)\b/i
export function namesScope(text: string, scopes: PlantScope[] = []): boolean {
  const t = String(text || '')
  if (NAMES_SYSTEM.test(t) || ALL_SCOPE.test(t) || CMMS_SUBJECT.test(t)) return true
  const low = t.toLowerCase()
  return scopes.some(s => [s.source_label, s.label.split(' · ')[0]].some(n => n && n.length > 3 && !/sandbox|demo/i.test(n) && low.includes(n.toLowerCase())))
}

/**
 * System note forcing ONE scoping question, or '' when not needed: the message is
 * a data question, nothing in it (or earlier in the conversation) names a catalog
 * entity, and more than one plant could answer.
 */
export function scopeNote(text: string, current: Resolution, prior: Resolution, scopes: PlantScope[]): string {
  if (current.matches.length || current.ambiguous.length) return ''
  if (prior.matches.length || prior.ambiguous.length) return ''
  if (!isDataQuestion(text) || scopes.length < 2) return ''
  if (namesScope(text, scopes)) return ''
  const opts = scopes.slice(0, 4).map(s => s.label)
  return '\n\n## Scope check for this message (authoritative)\n'
    + `- This asks for data but names no plant, machine or tenant, and ${scopes.length} different plants have data. `
    + 'Before querying ANY source, call ask_user with ONE question such as "Which plant should I look at?" and these options, verbatim: '
    + opts.map(o => `"${o}"`).join(', ')
    + '. Do NOT pick a plant yourself and do NOT answer from demo/sandbox data. After the user picks, continue without asking again unless the time window is genuinely unclear.'
}
