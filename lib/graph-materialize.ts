// lib/graph-materialize.ts
// The GENERIC materialiser. Same code at every install; the output differs only
// because the connected sources differ. It never hand-codes a customer's schema:
// it reads the semantic roles the describer assigned (semantic_descriptions) and
// the conformed-dimension crosswalk (022), then emits nodes/edges by fixed rules.
//
// Pipeline per run:
//   1. enumerate every connected source (db / prism / api)
//   2. per source, an adapter emits entity NODES + intra-source structural EDGES
//   3. identity resolution proposes cross-source same_as edges (status=pending)
//   4. persist (upsert — deterministic ids, human decisions preserved), record run
//
// A source with no shared keys produces an island (its own internal structure,
// no cross edges). That is the correct result, not a failure.

import { getDb, nowExpr } from './db'
import { jsonCol } from '@/lib/json-col'
import { getSemanticModel } from './semantic-model'
import { isIdentifierName } from './dashboard-readiness'
import { queryDatabase, queryPrism } from './tools'
import {
  type Graph, type GraphNode, type GraphEdge, type NodeKind,
  nodeId, edgeId, matchScore, normalizeKey, upsertNodes, upsertEdges, loadGraph,
} from './graph-model'
import { log } from './logger'
import { applyAuth, parseAuthConfig } from './api-auth'
import { entityKindFromPath, extractEntities } from './graph-learn'
import { withPageSize, withPage, totalPages, nextUrl, mergeRecords, recordArray } from './api-paging'

// Dimension columns, ranked high→low in the plant hierarchy. Lower index = higher
// up the tree. Anything not listed ranks last and sits just above the asset.
const HIER: Array<{ re: RegExp; rank: number; kind: NodeKind }> = [
  { re: /^(plant|facility|site|factory)/i, rank: 0, kind: 'plant' },
  { re: /^(area|zone|building|dept|department)/i, rank: 1, kind: 'line' },
  { re: /^(line|cell|station|workcenter|workcentre)/i, rank: 2, kind: 'line' },
]
function dimRank(col: string): { rank: number; kind: NodeKind } {
  for (const h of HIER) if (h.re.test(col)) return { rank: h.rank, kind: h.kind }
  return { rank: 50, kind: 'dimension' }
}
function looksLabelCol(col: string): boolean {
  return /(name|label|title|desc|description)$/i.test(col)
}
const CROSS_MATCH_THRESHOLD = 0.6

// Semantic keys are `<table>.<column>`, where the table may be schema-qualified
// (`dbo.dim_asset.asset_name` on SQL Server/Fabric, `plant.sqlth_te.tagpath` on Postgres).
// The table is everything before the last dot — never just the first segment, which is
// the schema and would group a whole schema's columns under one bogus "table".
export function tableOf(key: string): string { const i = key.lastIndexOf('.'); return i > 0 ? key.slice(0, i) : '' }
export function colOf(key: string): string { const p = key.split('.'); return p[p.length - 1] }
function identPart(s: string): string { return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) ? s : `"${s.replace(/"/g, '""')}"` }
/** Quote a possibly schema-qualified name part by part: dbo.dim_asset → dbo.dim_asset, my schema.t → "my schema".t */
export function ident(s: string): string { return s.split('.').map(identPart).join('.') }

interface SourceRef { source_type: string; source_id: string; label: string }
interface AdapterOut { nodes: GraphNode[]; edges: GraphEdge[]; note?: string }

// -- source enumeration -------------------------------------------------------
async function enumerateSources(): Promise<SourceRef[]> {
  const sql = getDb()
  const [dbs, prisms, apis] = await Promise.all([
    sql`SELECT id, label FROM db_connections ORDER BY created_at ASC`.catch(() => []) as Promise<Array<{ id: string; label: string }>>,
    sql`SELECT id, label FROM prism_instances WHERE active = true ORDER BY created_at ASC`.catch(() => []) as Promise<Array<{ id: string; label: string }>>,
    // One island node per published SERVICE (not per connection): a service is the
    // unit a user thinks of as "a connected API", and a service often has many
    // connections/endpoints that would otherwise flood the graph with stray dots.
    sql`SELECT id, label FROM api_services WHERE COALESCE(status,'published')='published' ORDER BY created_at ASC`.catch(() => []) as Promise<Array<{ id: string; label: string }>>,
  ])
  return [
    ...dbs.map(r => ({ source_type: 'database', source_id: r.id, label: r.label || r.id })),
    ...prisms.map(r => ({ source_type: 'prism', source_id: r.id, label: r.label || r.id })),
    ...apis.map(r => ({ source_type: 'api', source_id: r.id, label: r.label || r.id })),
  ]
}

// -- database adapter ---------------------------------------------------------
// Reads the semantic model: identifier columns define asset nodes; dimension
// columns define hierarchy nodes; co-occurrence in a row is the containment edge.
// Which tables hold the *things* (assets, machines, equipment) and which column names them.
// Every table with an identifier used to become an asset source, with its FIRST identifier as the
// key: on a gold layer that made tenants (tenant_key), events and checksheet fields into "assets".
// Now: entity tables are those named for a thing (dim_asset, assets, machines, equipment…); when a
// source has none, tables whose identifier names a thing (machine_id) are used. The key prefers a
// human-readable code (asset_code "P-204") over a surrogate id, and never a tenant/org/run column.
const ENTITY_NOUN = '(asset|machine|equipment|device|meter|sensor|station|pump|tag|unit|instrument)'
const ENTITY_TABLE = new RegExp(`(^|[._])(dim_)?${ENTITY_NOUN}s?$`, 'i')
const ENTITY_ID = new RegExp(`^${ENTITY_NOUN}_?(code|tag|no|num|number|id|uuid|key)?$`, 'i')
const NOT_ENTITY_ID = /^(tenant|org|organisation|organization|src|source|run|created|modified|updated|gateway|gridx|template|field|response|instance|event|row|downtime|assignment|segment|shift|date|hour|period)(_|$)/i
export function pickEntityTables(raw: Map<string, { ids: string[]; dims: string[]; cols: string[] }>): Map<string, { ids: string[]; dims: string[]; label?: string }> {
  const out = new Map<string, { ids: string[]; dims: string[]; label?: string }>()
  const bareName = (t: string) => t.split('.').pop() || t
  const keyFor = (table: string, t: { ids: string[]; cols: string[] }, entityTable: boolean): string | null => {
    const cands = t.ids.filter(c => !NOT_ENTITY_ID.test(c))
    const rank = (c: string) => {
      const m = c.match(ENTITY_ID)
      if (m) return /code|tag|no|num|number/i.test(m[2] || '') ? 0 : 1
      if (entityTable && /^(id|code|uuid)$/i.test(c)) return 2
      return 9
    }
    const best = cands.map(c => ({ c, r: rank(c) })).filter(x => x.r < 9).sort((a, b) => a.r - b.r)[0]
    return best ? best.c : null
  }
  const labelFor = (t: { cols: string[] }, idCol: string): string | undefined => {
    const stem = idCol.replace(/_?(code|tag|no|num|number|id|uuid|key)$/i, '')
    const names = t.cols.filter(c => c !== idCol && /(name|label|title)$/i.test(c))
    return names.find(c => stem && c.toLowerCase().startsWith(stem.toLowerCase())) || names[0] || t.cols.find(c => c !== idCol && looksLabelCol(c))
  }
  const entityTables = [...raw.keys()].filter(t => ENTITY_TABLE.test(bareName(t)))
  const use = entityTables.length ? entityTables : [...raw.keys()]
  for (const table of use) {
    const t = raw.get(table)!
    const idCol = keyFor(table, t, entityTables.length > 0)
    if (!idCol) continue
    out.set(table, { ids: [idCol], dims: t.dims.filter(d => d !== idCol), label: labelFor(t, idCol) })
  }
  return out
}

async function adaptDatabase(src: SourceRef): Promise<AdapterOut> {
  const nodes: GraphNode[] = []
  const edges: GraphEdge[] = []
  const model = await getSemanticModel('database', src.source_id)
  if (!model.byKey.size) return { nodes, edges, note: 'no semantic model — run Describe first' }

  // group columns by table, classify
  const raw = new Map<string, { ids: string[]; dims: string[]; cols: string[] }>()
  for (const [key, f] of model.byKey) {
    const table = tableOf(key); if (!table) continue
    const col = colOf(key)
    const t = raw.get(table) || { ids: [], dims: [], cols: [] }
    const role = f.role || null
    t.cols.push(col)
    if (role === 'identifier' || (!role && isIdentifierName(col))) t.ids.push(col)
    else if (role === 'dimension') t.dims.push(col)
    raw.set(table, t)
  }
  const tables = new Map<string, { ids: string[]; dims: string[]; label?: string }>()
  for (const [table, t] of pickEntityTables(raw)) tables.set(table, t)

  const seen = new Set<string>()
  const addNode = (n: GraphNode) => { if (!seen.has(n.id)) { seen.add(n.id); nodes.push(n) } }
  const addEdge = (a: string, b: string, evidence: string) => {
    edges.push({ id: edgeId(a, b, 'contains'), src: a, dst: b, type: 'contains', provenance: 'data', confidence: null, status: 'verified', evidence })
  }

  for (const [table, t] of tables) {
    if (!t.ids.length) continue
    const idCol = t.ids[0]
    const dimCols = t.dims
    const labelCol = t.label
    const cols = Array.from(new Set([idCol, ...dimCols, labelCol].filter(Boolean) as string[]))
    const selectList = cols.map(ident).join(', ')
    let rows: Record<string, unknown>[] = []
    try {
      const res = await queryDatabase(src.source_id, `SELECT DISTINCT ${selectList} FROM ${ident(table)}`, { maxRows: (await (await import('./source-limits')).getLimits()).graph_rows_per_table }) as { rows?: Record<string, unknown>[] }
      rows = res?.rows || []
    } catch (e) {
      log.warn({ table, err: (e as Error)?.message }, 'graph: table introspection failed')
      continue
    }
    for (const row of rows) {
      const idVal = row[idCol]
      if (idVal == null || idVal === '') continue
      const idStr = String(idVal)
      const labelVal = labelCol && row[labelCol] != null ? String(row[labelCol]) : idStr
      const assetId = nodeId('database', src.source_id, 'asset', idStr)
      addNode({ id: assetId, source_type: 'database', source_id: src.source_id, kind: 'asset', natural_key: idStr, label: labelVal, props: { table, source: src.label }, status: 'active' })

      // hierarchy chain from present dimension values, ordered by rank.
      // CRITICAL: only true plant-hierarchy dimensions (plant/area/line/cell) become
      // containment nodes. Other role='dimension' columns are event/row ATTRIBUTES —
      // shift, status, downtime reason, operator/inspector name — and must NOT become
      // "containers" of the asset (that both pollutes the graph and is nonsense:
      // a machine is not "contained by" an operator). dimRank returns rank 50 for
      // anything that doesn't match a hierarchy level, so we drop those here.
      const chain = dimCols
        .filter(c => row[c] != null && row[c] !== '')
        .map(c => ({ col: c, val: String(row[c]), ...dimRank(c) }))
        .filter(d => d.rank < 50)
        .sort((a, b) => a.rank - b.rank)
      let prevId: string | null = null
      for (const d of chain) {
        const key = `${d.col}=${d.val}`
        const dId = nodeId('database', src.source_id, d.kind, key)
        addNode({ id: dId, source_type: 'database', source_id: src.source_id, kind: d.kind, natural_key: key, label: d.val, props: { dimension: d.col, source: src.label }, status: 'active' })
        if (prevId) addEdge(prevId, dId, `rows share ${d.col}`)
        prevId = dId
      }
      if (prevId) addEdge(prevId, assetId, `${table}.${idCol} grouped under ${chain[chain.length - 1].col}`)
    }
  }
  return { nodes, edges }
}

// -- prism adapter ------------------------------------------------------------
// The instance is a gateway node; its devices are sensor nodes it contains. Assets
// (if the instance exposes them) become asset nodes containing their devices.
function pluckArray(v: unknown): Record<string, unknown>[] {
  if (Array.isArray(v)) return v as Record<string, unknown>[]
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    for (const k of ['devices', 'assets', 'data', 'rows', 'items', 'results']) {
      if (Array.isArray(o[k])) return o[k] as Record<string, unknown>[]
    }
  }
  return []
}
function pick(o: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) { const v = o[k]; if (v != null && v !== '') return String(v) }
  return ''
}
async function adaptPrism(src: SourceRef): Promise<AdapterOut> {
  const nodes: GraphNode[] = []
  const edges: GraphEdge[] = []
  const gwId = nodeId('prism', src.source_id, 'gateway', src.source_id)
  nodes.push({ id: gwId, source_type: 'prism', source_id: src.source_id, kind: 'gateway', natural_key: src.source_id, label: src.label, props: { role: 'PRISM instance' }, status: 'active' })

  let devices: Record<string, unknown>[] = []
  try { devices = pluckArray(await queryPrism({ instance_id: src.source_id, operation: 'devices', page_size: 500 })) }
  catch (e) { log.warn({ err: (e as Error)?.message }, 'graph: prism devices failed'); return { nodes, edges, note: 'prism devices unavailable' } }

  for (const d of devices) {
    const name = pick(d, ['name', 'label', 'deviceName', 'id'])
    if (!name) continue
    const devUuid = pick(d, ['id', 'uuid', 'deviceId'])
    const sId = nodeId('prism', src.source_id, 'sensor', name)
    nodes.push({ id: sId, source_type: 'prism', source_id: src.source_id, kind: 'sensor', natural_key: name, label: name, props: { deviceId: devUuid, type: pick(d, ['type', 'deviceProfile']) || 'device', source: src.label }, status: 'active' })
    edges.push({ id: edgeId(gwId, sId, 'contains'), src: gwId, dst: sId, type: 'contains', provenance: 'data', confidence: null, status: 'verified', evidence: 'device registered on instance' })
  }
  return { nodes, edges }
}

// -- api adapter --------------------------------------------------------------
// An API source contributes its ENTITIES (tenants, plants, lines, assets) when its
// discovered operations (api_services.operations_json, read from its OpenAPI spec
// or route map) include entity-list endpoints. Each list is fetched with the
// service's own auth and a short timeout; rows become nodes under the source
// node. A source with no entity endpoints (or all failing) stays an island.
const API_OPS_PER_SOURCE = 6
const API_FETCH_MS = 10_000
const MAX_ENTITY_PAGES = 10      // walk at most this many pages per entity list
const MAX_ENTITY_ROWS = 2000     // and stop once this many records are collected
const API_SOURCE_BUDGET_MS = 25_000

interface ApiOp { path: string; label?: string }

/** Pick entity-list operations from a service's discovered collections. Pure. */
export function pickEntityOps(collections: ApiOp[], max = API_OPS_PER_SOURCE): ApiOp[] {
  const cand = (collections || []).filter(c => {
    const p = String(c.path || '')
    if (!p || /[{}:]/.test(p) || /export|report|template|upload|download|logo|password|metrics|stats|summary/i.test(p)) return false
    return !!entityKindFromPath(p)
  })
  // Prefer shallow, generic list endpoints (/core/tenants over /x/y/z/tenants).
  cand.sort((a, b) => a.path.split('/').length - b.path.split('/').length || a.path.length - b.path.length)
  const seen = new Set<string>()
  const out: ApiOp[] = []
  for (const c of cand) {
    const k = c.path.replace(/\/+$/, '')
    if (seen.has(k)) continue
    seen.add(k); out.push(c)
    if (out.length >= max) break
  }
  return out
}

/** URL candidates for an op path against a base_url (handles a base that already
 *  carries the spec's /api prefix, and Django's required trailing slash). Pure. */
export function apiUrlCandidates(baseUrl: string, opPath: string): string[] {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  const path = opPath.startsWith('/') ? opPath : '/' + opPath
  let origin = base, basePath = ''
  try { const u = new URL(base); origin = u.origin; basePath = u.pathname.replace(/\/+$/, '') } catch { /* keep raw */ }
  const urls: string[] = []
  const push = (u: string) => { if (!urls.includes(u)) urls.push(u) }
  if (basePath && (path === basePath || path.startsWith(basePath + '/'))) push(origin + path)
  push(base + path)
  if (!path.startsWith('/api/') && !basePath.endsWith('/api')) push(origin + '/api' + path)
  for (const u of [...urls]) if (!u.endsWith('/')) push(u + '/')
  return urls
}

async function fetchEntityList(svc: Record<string, unknown>, opPath: string): Promise<unknown | null> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' }
  Object.assign(headers, jsonCol<Record<string, string>>(svc.default_headers, {}))
  const auth = await applyAuth(String(svc.id), String(svc.auth_type || ''), parseAuthConfig(svc.auth_config as string), headers, String(svc.base_url || ''), API_FETCH_MS)
  if (!auth.ok) return null
  if (svc.api_version && svc.version_header) headers[String(svc.version_header)] = String(svc.api_version)
  const getJson = async (u: string): Promise<unknown | null> => {
    const res = await fetch(u, { headers, signal: AbortSignal.timeout(API_FETCH_MS) })
    if (!res.ok) return null
    const text = await res.text()
    if (/^\s*</.test(text)) return null // HTML (SPA fallback / error page)
    return JSON.parse(text)
  }
  for (const url of apiUrlCandidates(String(svc.base_url || ''), opPath)) {
    try {
      // Ask for a big page (FactoryOS honours page_size, default 10), then walk any
      // remaining pages so later records (e.g. the newest tenant) aren't dropped.
      const sized = withPageSize(url, 500)
      const first = await getJson(sized)
      if (first == null) continue
      const pages = Math.min(totalPages(first), MAX_ENTITY_PAGES)
      for (let p = 2; p <= pages && recordArray(first).length < MAX_ENTITY_ROWS; p++) {
        try { const more = await getJson(withPage(sized, p)); if (more != null) mergeRecords(first, more) } catch { break }
      }
      let next = nextUrl(first); let hops = 0
      while (next && hops++ < MAX_ENTITY_PAGES && recordArray(first).length < MAX_ENTITY_ROWS) {
        try { const more = await getJson(next); if (more == null) break; mergeRecords(first, more); next = nextUrl(more) } catch { break }
      }
      return first
    } catch { /* try next candidate */ }
  }
  return null
}

async function adaptApi(src: SourceRef): Promise<AdapterOut> {
  const srcNodeId = nodeId('api', src.source_id, 'source', src.source_id)
  const srcNode: GraphNode = { id: srcNodeId, source_type: 'api', source_id: src.source_id, kind: 'source', natural_key: src.source_id, label: src.label, props: { note: 'API source' }, status: 'active' }
  const nodes: GraphNode[] = [srcNode]
  const edges: GraphEdge[] = []
  let ops: ApiOp[] = []
  let svc: Record<string, unknown> | null = null
  try {
    const sql = getDb()
    const rows = await sql`SELECT id, base_url, auth_type, auth_config, default_headers, api_version, version_header, operations_json FROM api_services WHERE id = ${src.source_id} LIMIT 1` as Array<Record<string, unknown>>
    svc = rows[0] || null
    const raw = svc?.operations_json
    const parsed = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {})
    ops = pickEntityOps(Array.isArray(parsed?.collections) ? parsed.collections : [])
  } catch { /* no discovered ops */ }
  if (!svc || !ops.length) {
    srcNode.props = { note: 'no entity endpoints discovered — independent source' }
    return { nodes, edges, note: 'api entered as island (no entity endpoint discovered)' }
  }
  const t0 = Date.now()
  const fetched: string[] = []
  for (const op of ops) {
    if (Date.now() - t0 > API_SOURCE_BUDGET_MS) break
    try {
      const json = await fetchEntityList(svc, op.path)
      if (json == null) continue
      const ents = extractEntities({ sourceType: 'api', sourceId: src.source_id, sourceLabel: src.label, endpoint: op.path, json })
      for (const e of ents) {
        e.props = { ...e.props, origin: 'harvest' }
        nodes.push(e)
        edges.push({ id: edgeId(srcNodeId, e.id, 'contains'), src: srcNodeId, dst: e.id, type: 'contains', provenance: 'data', confidence: null, status: 'verified', evidence: `listed by ${op.path}` })
      }
      if (ents.length) fetched.push(`${op.path}:${ents.length}`)
    } catch (e) {
      log.warn({ err: (e as Error)?.message, op: op.path, source: src.label }, 'graph: api entity op failed')
    }
  }
  return { nodes, edges, note: fetched.length ? `entities from ${fetched.join(', ')}` : 'entity endpoints returned nothing usable' }
}

// -- MCP sources (Maximo, Ignition, Kepware, Litmus, customer servers) -------------------------------
// Two generic ways an MCP source contributes assets, nothing specific to one product:
//   a read-only list_assets tool an administrator has allowed (e.g. the Maximo connector: every asset with its
//   site, location and description), paged; and the machines named in the connection's asset maps.
// Nodes are source_type 'mcp', source_id = connection id, so identity resolution proposes same_as links
// between them and machines in other systems, for the Asset Explorer to confirm or reject.
const MCP_ASSET_CAP = 25000
export async function adaptMcpSources(): Promise<Array<{ id: string; label: string; out: AdapterOut }>> {
  const sql = getDb()
  let conns: Array<{ id: string; label: string }> = []
  try { conns = await sql`SELECT id, label FROM mcp_connections WHERE enabled = true ORDER BY created_at ASC` as Array<{ id: string; label: string }> } catch { return [] }
  const res: Array<{ id: string; label: string; out: AdapterOut }> = []
  for (const c of conns) {
    const nodes: GraphNode[] = [], edges: GraphEdge[] = []
    const srcId = nodeId('mcp', c.id, 'source', c.id)
    nodes.push({ id: srcId, source_type: 'mcp', source_id: c.id, kind: 'source', natural_key: c.id, label: c.label, props: {}, status: 'active' } as GraphNode)
    const have = new Set<string>()
    const add = (key: string, label: string, props: Record<string, unknown>) => {
      const id = nodeId('mcp', c.id, 'asset', key)
      if (have.has(id)) return
      have.add(id)
      nodes.push({ id, source_type: 'mcp', source_id: c.id, kind: 'asset', natural_key: key, label: label || key, props: { system: c.label, ...props }, status: 'active' } as GraphNode)
      edges.push({ id: edgeId(srcId, id, 'contains'), src: srcId, dst: id, type: 'contains', provenance: 'data', confidence: null, status: 'verified', evidence: props.from === 'asset_map' ? 'asset map' : 'list_assets' })
    }
    let note = ''
    try {
      const { refreshTools, callMcpTool } = await import('./mcp-gateway')
      const inv = await refreshTools(c.id)
      if (inv.snapshot['list_assets'] && inv.policy['list_assets'] === 'allow') {
        let page = 1, got = 0
        for (; page <= 100 && got < MCP_ASSET_CAP; page++) {
          const r = await callMcpTool(c.id, 'list_assets', { page, limit: 1000 }, { userId: 'system', userEmail: 'system', userRole: 'admin' } as never, { raw: true }) as { result?: { assets?: Array<Record<string, unknown>>; more?: unknown }; error?: unknown }
          if (r.error) { note = `list_assets: ${String(r.error).slice(0, 160)}`; break }
          // raw: a page of 1,000 is ~200 KB, over the inline limit a chat answer gets (that would be a preview only).
          const list = Array.isArray(r.result?.assets) ? r.result!.assets! : []
          if (!list.length && page === 1 && r.result && !('assets' in (r.result as object))) { note = 'list_assets answered without an asset list'; break }
          for (const a of list) {
            const key = String(a.key ?? '').trim(); if (!key) continue
            add(key, String(a.label ?? key), { from: 'list_assets', ...(Array.isArray(a.aliases) ? { aliases: a.aliases.map(String).slice(0, 5) } : {}), ...(a.site ? { site: String(a.site) } : {}), ...(a.location ? { location: String(a.location) } : {}), ...(a.type ? { type: String(a.type) } : {}) })
          }
          got += list.length
          if (!r.result?.more || !list.length) break
        }
        if (got >= MCP_ASSET_CAP) note = `first ${MCP_ASSET_CAP} assets`
      }
    } catch (e) { note = `not read: ${(e as Error).message.slice(0, 120)}` }
    try {
      const { getAssetMaps } = await import('./mcp-oee')
      for (const m of await getAssetMaps(c.id)) add(String(m.name), String(m.name), { from: 'asset_map' })
    } catch { /* no asset maps */ }
    if (nodes.length > 1 || note) res.push({ id: c.id, label: c.label, out: { nodes, edges, ...(note ? { note } : {}) } })
  }
  return res
}

// -- identity resolution ------------------------------------------------------
// Propose same_as between asset/sensor nodes of DIFFERENT sources when their keys
// match above threshold. Each proposal carries its confidence and a human-readable
// reason. Pairs an admin already decided are skipped (upsert preserves decisions).
// Names compared per node: label, key and any aliases (a Maximo asset is "ROBOT 5754", key "15754@BEDFORD",
// alias "15754"). Pairs are only compared when they share a word or number (blocking), so a source with tens of
// thousands of assets does not mean hundreds of millions of comparisons.
export function namesOf(n: GraphNode): string[] {
  const al = Array.isArray((n.props as Record<string, unknown>)?.aliases) ? ((n.props as Record<string, unknown>).aliases as unknown[]).map(String) : []
  return [...new Set([n.label, n.natural_key, ...al].filter(Boolean).map(String))]
}
export function tokensOf(s: string): string[] {
  const words = String(s).toLowerCase().split(/[^a-z0-9]+|(?<=[a-z])(?=[0-9])|(?<=[0-9])(?=[a-z])/).filter(t => t.length >= 3 || /^\d{2,}$/.test(t))
  // The whole normalised name too, so names equal after normalising ("Pump_0" / "PUMP 0") always meet.
  const whole = normalizeKey(s)
  return whole && !words.includes(whole) ? [...words, `=${whole}`] : words
}
export function resolveIdentities(nodes: GraphNode[], decided: Set<string>): GraphEdge[] {
  const cand = nodes.filter(n => n.kind === 'asset' || n.kind === 'sensor')
  const out: GraphEdge[] = []
  const made = new Set<string>()
  const buckets = new Map<string, number[]>()
  cand.forEach((n, i) => { for (const t of new Set(namesOf(n).flatMap(tokensOf))) { if (!buckets.has(t)) buckets.set(t, []); buckets.get(t)!.push(i) } })
  const pairs = new Set<number>()
  for (const [t, idx] of buckets) {
    if (idx.length < 2 || (idx.length > 400 && !/^\d+$/.test(t))) continue     // a word shared by hundreds ("pump") decides nothing
    for (let x = 0; x < idx.length; x++) for (let y = x + 1; y < idx.length; y++) pairs.add(idx[x] * 1_000_003 + idx[y])
  }
  for (const p of pairs) {
    {
      const i = Math.floor(p / 1_000_003), j = p % 1_000_003
      const a = cand[i], b = cand[j]
      if (a.source_type === b.source_type && a.source_id === b.source_id) continue
      let best = { score: 0, reason: '' }
      for (const x of namesOf(a)) for (const y of namesOf(b)) { const m = matchScore(x, y); if (m.score > best.score) best = m }
      const { score, reason } = best
      if (score < CROSS_MATCH_THRESHOLD) continue
      const id = edgeId(a.id, b.id, 'same_as')
      if (made.has(id) || decided.has(id)) continue
      made.add(id)
      out.push({ id, src: a.id, dst: b.id, type: 'same_as', provenance: 'data', confidence: score, status: 'pending', evidence: `${reason} · ${a.source_type}:${a.label} ↔ ${b.source_type}:${b.label}` })
    }
  }
  return out
}

// -- orchestration ------------------------------------------------------------
export interface MaterializeResult { ok: boolean; nodes: number; edges: number; pending: number; sources: number; detail: Record<string, unknown>; error?: string }

export async function materializeGraph(): Promise<MaterializeResult> {
  const sql = getDb()
  const runId = (globalThis.crypto?.randomUUID?.() || String(Date.now()) + Math.random().toString(16).slice(2))
  await sql`INSERT INTO graph_runs (id, status) VALUES (${runId}, 'running')`.catch(() => {})
  const detail: Record<string, unknown> = {}
  try {
    const sources = await enumerateSources()
    const allNodes: GraphNode[] = []
    const allEdges: GraphEdge[] = []
    for (const src of sources) {
      let out: AdapterOut
      if (src.source_type === 'database') out = await adaptDatabase(src)
      else if (src.source_type === 'prism') out = await adaptPrism(src)
      else out = await adaptApi(src)
      allNodes.push(...out.nodes)
      allEdges.push(...out.edges)
      detail[`${src.source_type}:${src.label}`] = { nodes: out.nodes.length, edges: out.edges.length, ...(out.note ? { note: out.note } : {}) }
    }

    for (const m of await adaptMcpSources()) {
      allNodes.push(...m.out.nodes); allEdges.push(...m.out.edges)
      detail[`mcp:${m.label}`] = { nodes: m.out.nodes.length, edges: m.out.edges.length, ...(m.out.note ? { note: m.out.note } : {}) }
    }

    // Preserve human decisions on surviving nodes: verified/rejected same_as and
    // manual edges whose BOTH endpoints are still produced this run. (A decision
    // about a node that no longer exists is moot and drops with the node.)
    const existing = await loadGraph()
    // Learned entities (indexed from chat tool results — lib/graph-learn) are not
    // re-derivable by a rebuild; keep them while their source is still connected.
    const liveSources = new Set(sources.map(s => `${s.source_type}:${s.source_id}`))
    const producedIds = new Set(allNodes.map(n => n.id))
    for (const n of existing.nodes) {
      if ((n.props as Record<string, unknown>)?.origin !== 'learned' || producedIds.has(n.id)) continue
      if (!liveSources.has(`${n.source_type}:${n.source_id}`)) continue
      allNodes.push(n); producedIds.add(n.id)
      if (n.source_type === 'api') {
        const sId = nodeId('api', n.source_id, 'source', n.source_id)
        allEdges.push({ id: edgeId(sId, n.id, 'contains'), src: sId, dst: n.id, type: 'contains', provenance: 'data', confidence: null, status: 'verified', evidence: 'learned from a chat query' })
      }
    }
    const produced = new Set(allNodes.map(n => n.id))
    const humanEdges = existing.edges.filter(e =>
      (e.provenance === 'manual' || (e.type === 'same_as' && (e.status === 'verified' || e.status === 'rejected')))
      && produced.has(e.src) && produced.has(e.dst))
    const decided = new Set(humanEdges.filter(e => e.type === 'same_as').map(e => e.id))
    const proposals = resolveIdentities(allNodes, decided)

    // Rebuild is a FULL REPLACE so nodes/edges that vanished from the sources drop
    // out (upsert alone would leave them orphaned). The graph is small and fully
    // regenerable; human decisions are re-applied from humanEdges above.
    await sql`DELETE FROM graph_edges`
    await sql`DELETE FROM graph_nodes`
    await upsertNodes(allNodes)
    await upsertEdges([...allEdges, ...proposals, ...humanEdges])

    const pending = proposals.length
    const totalEdges = allEdges.length + proposals.length + humanEdges.length
    detail.sameas_proposed = pending
    detail.human_edges_kept = humanEdges.length
    if (runId) {
      await sql`UPDATE graph_runs SET status='ok', finished_at=${nowExpr()}, nodes=${allNodes.length}, edges=${totalEdges}, pending=${pending}, sources=${sources.length}, detail=${JSON.stringify(detail)} WHERE id=${runId}`
    }
    log.info({ nodes: allNodes.length, edges: totalEdges, pending, sources: sources.length }, 'graph materialised')
    return { ok: true, nodes: allNodes.length, edges: totalEdges, pending, sources: sources.length, detail }
  } catch (e) {
    const error = (e as Error)?.message || String(e)
    if (runId) await sql`UPDATE graph_runs SET status='error', finished_at=${nowExpr()}, error=${error}, detail=${JSON.stringify(detail)} WHERE id=${runId}`.catch(() => {})
    log.error({ err: error }, 'graph materialisation failed')
    return { ok: false, nodes: 0, edges: 0, pending: 0, sources: 0, detail, error }
  }
}

export async function lastRun(): Promise<Record<string, unknown> | null> {
  const sql = getDb()
  const rows = await sql`SELECT * FROM graph_runs ORDER BY started_at DESC LIMIT 1`.catch(() => []) as Array<Record<string, unknown>>
  return rows[0] || null
}
