// lib/api-discover.ts
// Multi-source endpoint discovery for a live REST API. The root failure this
// addresses: when an API exposes no reachable OpenAPI spec (absent, or gated —
// e.g. FactoryOS returns 403 "Superuser session required" for its openapi.json
// even with a valid token), the builder's agent has to guess the endpoint list
// and gets it inconsistently wrong (1 endpoint one time, 40 dead module
// prefixes another). Discovery here tries, in order:
//   1. an OpenAPI/Swagger spec (authenticated),
//   2. the server's own route map — specifically a Django DEBUG 404 page, which
//      lists every registered URL pattern (dev/on-prem only; a locked-down prod
//      app hides it).
// Whatever it finds is then validated by the caller (classifyProbe) so only real,
// data-returning collections are proposed. The two pure parsers are exported for
// unit testing.
import { runCandidateProbe } from '@/lib/api-probe'
import type { AuthConfig } from '@/lib/api-auth'
import { parseSpec, extractSpecFromMaterials } from '@/lib/ai/openapi-summary'
import { isEdmx, edmxToSummary } from '@/lib/ai/edmx'
import { detectProfile, blockedGetReason } from '@/lib/backend-profiles'

/** A path parameter of a templated operation, e.g. {asset_id} of type uuid. */
export interface OpParam { name: string; type: string }
/** One callable GET operation. `params` is set when the path has {placeholders}. */
export interface DiscoveredCollection { path: string; label: string; name?: string; params?: OpParam[]; origin?: 'spec' | 'route-map' | 'both' }
/** How much of the backend the catalogue covers, and from where. */
export interface DiscoverCoverage { spec: number; routeMap: number; merged: number; withParams: number; excludedWrites: number }
export interface DiscoverResult {
  source: 'spec' | 'metadata' | 'route-map' | 'none'
  collections: DiscoveredCollection[]
  note?: string
  odataVersion?: '2' | '4' | 'unknown'
  coverage?: DiscoverCoverage
  profile?: string          // backend profile id (lib/backend-profiles), when recognised
}

/**
 * Keep only collections whose path falls under a connection's base_path prefix.
 * Used by list_operations when the model drills into one connection group. A
 * blank prefix returns everything. Trailing slashes on the prefix are ignored,
 * and the prefix matches either exactly or as a path-segment ancestor
 * ("/api/spc" matches "/api/spc" and "/api/spc/results" but not "/api/spcx").
 */
export function filterCollectionsByBasePath(collections: DiscoveredCollection[], basePath: string): DiscoveredCollection[] {
  const prefix = (basePath || '').replace(/\/+$/, '')
  if (!prefix) return collections
  return collections.filter(c => c.path === prefix || c.path.startsWith(prefix + '/'))
}

// Both JSON and YAML spec filenames — many APIs serve openapi.yaml rather than .json.
const SPEC_PATHS = ['/openapi.json', '/swagger.json', '/v3/api-docs', '/api-docs', '/swagger/v1/swagger.json', '/openapi.yaml', '/openapi.yml', '/swagger.yaml',
  // drf-yasg / DRF spectacular and content-negotiated roots. FactoryOS serves its
  // Swagger 2.0 doc at /api/ (negotiated on Accept: application/json) and at
  // /api/?format=openapi; drf-yasg's default routes live under /swagger/ and
  // /api/schema/. ?format=openapi forces JSON regardless of content negotiation.
  '/api/?format=openapi', '/api/', '/swagger/?format=openapi', '/api/schema/', '/schema/', '/api/swagger.json', '/api/openapi.json']

// Title-case the last meaningful path segment for a readable label, keeping the
// module prefix so two "metrics" under different modules stay distinguishable.
function labelFor(path: string): string {
  const segs = path.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  return segs.join('/') || path
}

/**
 * Parse a Django DEBUG 404 "page not found" page into its registered URL
 * patterns. Returns [] for any page that isn't a Django debug URL dump. Each
 * pattern is in a <code> block, optionally followed by its [name='...'].
 */
export function parseDjangoDebugRoutes(html: string): { path: string; name?: string }[] {
  if (!/Using the URLconf|Django tried these URL patterns/i.test(html)) return []
  const decode = (t: string) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&')
  const NAME_RE = /\[name=['"]([^'"]+)['"]\]/
  // Django renders each URL pattern as one <li> holding one piece per nesting
  // level — "reporting/" then "runtime-report/<slug1>/date/<slug2>/" — either
  // wrapped in <code> blocks (older Django) or as bare lines (newer Django). The
  // full route is the pieces joined; the [name='…'] belongs to the last piece.
  // Reading each <code> on its own (the old behaviour) lost the include
  // prefixes, so nested routes came out as fragments that 404.
  const items = html.match(/<li[\s>][\s\S]*?<\/li>/gi) || []
  const out: { path: string; name?: string }[] = []
  for (const li of items) {
    let pieces: string[] = []
    let name: string | undefined
    if (/<code>/i.test(li)) {
      const re = /<code>([\s\S]*?)<\/code>/g
      let m: RegExpExecArray | null
      while ((m = re.exec(li))) {
        const lines = decode(m[1]).split('\n').map(t => t.trim()).filter(Boolean)
        const piece = lines.find(l => !NAME_RE.test(l))
        const nm = lines.find(l => NAME_RE.test(l))
        if (piece) pieces.push(piece)
        if (nm) name = (nm.match(NAME_RE) || [])[1] || name
      }
    } else {
      const lines = decode(li.replace(/<[^>]+>/g, '\n')).split('\n').map(t => t.trim()).filter(Boolean)
      pieces = lines.filter(l => !NAME_RE.test(l))
      const nm = lines.find(l => NAME_RE.test(l))
      if (nm) name = (nm.match(NAME_RE) || [])[1]
    }
    if (!pieces.length) continue
    if (!name) name = (decode(li).match(NAME_RE) || [])[1]
    const path = pieces.map((p, i) => i === 0 ? p : p.replace(/^\^/, '')).join('').replace(/\$(?=.)/g, '')
    out.push({ path, name })
  }
  return out
}

/** The path Django says it could not find ("Page not found at /reporting/x/"). */
export function djangoNotFoundPath(html: string): string | null {
  const m = html.match(/<title>\s*Page not found at ([^<\s]+)\s*<\/title>/i)
  return m ? m[1] : null
}

/**
 * Route-map entries that are includes to expand: unnamed, no parameters, one
 * segment beyond the current prefix, ending in "/" (e.g. "reporting/"). Django
 * only lists one include level per page, so each needs its own probe.
 */
export function includePrefixes(routes: { path: string; name?: string }[], prefix = ''): string[] {
  const out: string[] = []
  for (const r of routes) {
    if (r.name) continue
    const p = r.path.replace(/^\^/, '')
    if (!p.startsWith(prefix) || !p.endsWith('/')) continue
    const rest = p.slice(prefix.length)
    if (!/^[a-z][a-z0-9_-]*\/$/i.test(rest)) continue
    if (SKIP_FIRST.has(rest.slice(0, -1))) continue
    if (!out.includes(p)) out.push(p)
  }
  return out
}

// Django converter / regex-group / OpenAPI / Express parameter syntaxes, all
// normalised to {name} so every source produces the same template.
const DJANGO_TYPES: Record<string, string> = { str: 'string', int: 'integer', slug: 'string', uuid: 'uuid', path: 'string' }

/**
 * Normalise a raw route ("^api/x/(?P<pk>[0-9]+)/$", "api/x/<uuid:id>/", "/x/{id}",
 * "/x/:id") to "/api/x/{id}" plus its typed parameters. Returns null when what is
 * left still has regex syntax or a file extension (not a resource route).
 */
export function normaliseRoute(raw: string): { path: string; params: OpParam[] } | null {
  let p = String(raw || '').trim().replace(/^\^/, '').replace(/\$$/, '')
  if (!p) return null
  const params: OpParam[] = []
  const add = (name: string, type: string) => { if (!params.some(x => x.name === name)) params.push({ name, type }); return `{${name}}` }
  p = p.replace(/\(\?P<([A-Za-z_]\w*)>([^()]*(?:\([^()]*\)[^()]*)*)\)/g, (_m, n: string, rx: string) => add(n, /\\d|0-9/.test(rx) ? 'integer' : 'string'))
  p = p.replace(/<(?:([a-z]+):)?([A-Za-z_]\w*)>/g, (_m, t: string | undefined, n: string) => add(n, DJANGO_TYPES[t || 'str'] || 'string'))
  p = p.replace(/\{([A-Za-z_][\w-]*)\}/g, (_m, n: string) => add(n, 'string'))
  p = p.replace(/(^|\/):([A-Za-z_]\w*)(?=\/|$)/g, (_m, pre: string, n: string) => pre + add(n, 'string'))
  const bare = p.replace(/\{[^}]*\}/g, 'x')
  if (/[<>()?*+\[\]|\\^$]/.test(bare)) return null
  if (bare.includes('.')) return null
  if (!/^\/?[a-z0-9][a-z0-9/_-]*\/?$/i.test(bare)) return null
  const norm = '/' + p.replace(/^\/+/, '').replace(/\/+$/, '')
  if (norm.length < 2) return null
  return { path: norm, params }
}

// First path segments that are never API data collections.
const SKIP_FIRST = new Set(['admin', 'static', 'media', '__debug__', 'silk', 'favicon.ico', 'docs', 'schema', 'swagger', 'redoc'])
// Auth / account-action endpoints (not listable data) to leave out.
const AUTH_ACTION_RE = /\/(login|logout|refresh|reset-password|verify|set|token|authenticate|sessions)(\/|$)/i

/**
 * From raw routes (spec paths or route-map patterns), pick the callable GET
 * operations: resource paths, including ones with path parameters (returned as
 * {name} templates with typed params), minus auth actions, admin/docs plumbing
 * and routes whose own words say they write (counted in excludedWrites).
 * Order-preserving and de-duplicated on the normalised path.
 */
export function selectOperations(routes: { path: string; name?: string }[]): { ops: DiscoveredCollection[]; excludedWrites: number } {
  const seen = new Set<string>()
  const ops: DiscoveredCollection[] = []
  let excludedWrites = 0
  for (const r of routes) {
    const n = normaliseRoute(r.path)
    if (!n) continue
    const first = n.path.split('/')[1] || ''
    if (SKIP_FIRST.has(first)) continue
    const second = n.path.split('/')[2] || ''
    if (first === 'api' && SKIP_FIRST.has(second)) continue
    if (AUTH_ACTION_RE.test(n.path)) continue
    if (seen.has(n.path)) continue
    seen.add(n.path)
    if (blockedGetReason(n.path)) { excludedWrites++; continue }   // writes, by its own words or a backend profile
    ops.push({ path: n.path, label: labelFor(n.path), name: r.name, ...(n.params.length ? { params: n.params } : {}) })
  }
  return { ops, excludedWrites }
}

/**
 * Listable collections only: the operations with NO path parameter. Used where
 * a path is probed or saved as-is (the API builder's connection proposals).
 */
export function selectCollectionPaths(routes: { path: string; name?: string }[]): DiscoveredCollection[] {
  return selectOperations(routes).ops.filter(o => !o.params?.length).map(({ path, label, name }) => ({ path, label, name }))
}

/**
 * Collection paths from a live OData $metadata document: every entity set is a
 * listable GET at /{EntitySet}. edmxToSummary already emits those as GET
 * endpoints with hasPathParams=false (the keyed read has true), so we keep only
 * those. Returns [] for a non-EDMX body.
 */
export function collectionsFromEdmx(xml: string, serviceUrl?: string): { collections: DiscoveredCollection[]; odataVersion: '2' | '4' | 'unknown' } {
  const r = edmxToSummary(xml, serviceUrl)
  if (!r) return { collections: [], odataVersion: 'unknown' }
  const seen = new Set<string>()
  const out: DiscoveredCollection[] = []
  for (const e of r.summary.endpoints) {
    if (e.method !== 'GET' || e.hasPathParams) continue
    if (e.path.includes('(')) continue                 // keyed read, not a list
    const norm = '/' + e.path.replace(/^\/+/, '').replace(/\/+$/, '')
    if (norm.length < 2 || seen.has(norm)) continue
    seen.add(norm)
    out.push({ path: norm, label: labelFor(norm) })
  }
  return { collections: out, odataVersion: r.odataVersion }
}

function openApiRoutes(spec: unknown): { routes: { path: string; name?: string }[]; types: Map<string, string> } {
  const s = spec as { paths?: Record<string, Record<string, unknown>>; swagger?: string; basePath?: string }
  const paths = s?.paths
  const types = new Map<string, string>()
  if (!paths || typeof paths !== 'object') return { routes: [], types }
  // Swagger 2.0 declares a `basePath` (e.g. "/api") that every path is relative
  // to; it is NOT part of the `paths` keys. When the service root is the baseUrl
  // (as with FactoryOS, root host + basePath "/api"), the discovered operations
  // must carry that prefix or every call 404s. Only applied for Swagger 2.0 docs
  // with an explicit basePath — OpenAPI 3 `servers` are left untouched so existing
  // integrations that point baseUrl at the server root keep working.
  let prefix = ''
  if (typeof s.swagger === 'string' && typeof s.basePath === 'string') {
    prefix = s.basePath.replace(/\/+$/, '')
    if (prefix === '/') prefix = ''
  }
  const routes: { path: string; name?: string }[] = []
  for (const [p, ops] of Object.entries(paths)) {
    if (!ops || typeof ops !== 'object') continue
    const get = (ops as Record<string, unknown>).get as { operationId?: string; parameters?: unknown[] } | undefined
    if (!get) continue                         // callable read = has a GET
    for (const prm of [...((ops as { parameters?: unknown[] }).parameters || []), ...(get.parameters || [])]) {
      const q = prm as { in?: string; name?: string; type?: string; format?: string; schema?: { type?: string; format?: string } }
      if (q?.in === 'path' && q.name) types.set(q.name, q.format || q.schema?.format || q.type || q.schema?.type || 'string')
    }
    routes.push({ path: prefix + p, name: get.operationId })
  }
  return { routes, types }
}

/** Extract GET collection paths (no path templating) from an OpenAPI/Swagger doc. */
export function collectionsFromOpenApi(spec: unknown): DiscoveredCollection[] {
  return selectCollectionPaths(openApiRoutes(spec).routes)
}

/** All GET operations from an OpenAPI/Swagger doc, templated ones included with typed params. */
export function operationsFromOpenApi(spec: unknown): { ops: DiscoveredCollection[]; excludedWrites: number } {
  const { routes, types } = openApiRoutes(spec)
  const r = selectOperations(routes)
  for (const o of r.ops) for (const prm of o.params || []) { const t = types.get(prm.name); if (t) prm.type = t }
  return r
}

/**
 * Merge operations from the spec and the route map into one catalogue. The same
 * path from both keeps the spec's entry (typed params, operationId) and is marked
 * 'both'. Paths are compared with all {params} alike, since the two sources name
 * parameters differently ({id} vs {slug1}).
 */
export function mergeOperations(specOps: DiscoveredCollection[], routeOps: DiscoveredCollection[]): DiscoveredCollection[] {
  const key = (p: string) => p.replace(/\{[^}]*\}/g, '{}').toLowerCase()
  const out = new Map<string, DiscoveredCollection>()
  for (const o of specOps) out.set(key(o.path), { ...o, origin: 'spec' })
  for (const o of routeOps) {
    const k = key(o.path)
    const had = out.get(k)
    if (had) had.origin = 'both'
    else out.set(k, { ...o, origin: 'route-map' })
  }
  return [...out.values()]
}

const PROBE_SEG = '__mosaic_discover_404__/'

/**
 * Read a Django DEBUG route map in full. Finds where Django is mounted (the site
 * root often serves a web app, with Django behind a proxy at /api), reads the
 * top-level page, then opens each include's own page (Django lists one include
 * level per page), up to maxPages. Every route comes back with the mount prefix
 * restored, e.g. "api/reporting/runtime-report/<slug1>/date/<slug2>/".
 * fetchPage gets a path relative to the service base and returns the body text.
 */
export async function readDjangoRouteMap(fetchPage: (path: string) => Promise<string>, opts: { mounts?: string[]; maxPages?: number; concurrency?: number } = {}): Promise<{ routes: { path: string; name?: string }[]; mount: string; pages: number }> {
  const mounts = opts.mounts ?? ['', '/api']
  const maxPages = opts.maxPages ?? 120
  const conc = opts.concurrency ?? 6
  let pages = 0
  for (const mount of mounts) {
    const reqPath = `${mount}/${PROBE_SEG}`
    const html = await fetchPage(reqPath)
    pages++
    const top = parseDjangoDebugRoutes(html)
    if (!top.length) continue
    // Django sees the path after the proxy strips the mount; restore it.
    const seen = djangoNotFoundPath(html)
    let prefix = mount.replace(/^\/+|\/+$/g, '')
    if (seen && reqPath.endsWith(seen) && reqPath.length > seen.length) prefix = reqPath.slice(0, reqPath.length - seen.length).replace(/^\/+|\/+$/g, '')
    else if (seen && seen === reqPath) prefix = ''
    const withMount = (p: string) => (prefix ? prefix + '/' : '') + p.replace(/^\^/, '')

    const leaves = new Map<string, { path: string; name?: string }>()
    const queue = includePrefixes(top)
    for (const r of top) if (!queue.includes(r.path.replace(/^\^/, ''))) leaves.set(r.path, r)
    const done = new Set<string>()
    while (queue.length && pages < maxPages) {
      const batch = queue.splice(0, Math.min(conc, maxPages - pages))
      const bodies = await Promise.all(batch.map(inc => { done.add(inc); return fetchPage(`${mount}/${inc}${PROBE_SEG}`) }))
      pages += batch.length
      batch.forEach((inc, i) => {
        const rs = parseDjangoDebugRoutes(bodies[i]).filter(r => r.path.replace(/^\^/, '').startsWith(inc) && r.path.replace(/^\^/, '') !== inc)
        if (!rs.length) { leaves.set(inc, { path: inc }); return }     // not an include after all: a leaf
        for (const sub of includePrefixes(rs, inc)) if (!done.has(sub) && !queue.includes(sub)) queue.push(sub)
        for (const r of rs) { const k = r.path.replace(/^\^/, ''); if (!includePrefixes([r], inc).length) leaves.set(k, r) }
      })
    }
    return { routes: [...leaves.values()].map(r => ({ path: withMount(r.path), name: r.name })), mount: prefix, pages }
  }
  return { routes: [], mount: '', pages }
}

/**
 * Discover endpoint collections for a service. Uses runCandidateProbe for every
 * fetch, so auth (incl. a session_token login) is applied exactly as in
 * production, and a shared cacheKey means the login happens once.
 */
export async function discoverEndpoints(input: {
  cacheKey: string
  baseUrl: string
  authType: string
  authConfig: AuthConfig
  defaultHeaders?: Record<string, string>
  specText?: string            // a spec the user supplied (uploaded/pasted) — tried first
  ssrf?: 'lan' | 'strict' | 'off'
}): Promise<DiscoverResult> {
  const common = {
    cacheKey: input.cacheKey, baseUrl: input.baseUrl, authType: input.authType,
    authConfig: input.authConfig, defaultHeaders: input.defaultHeaders || {},
    method: 'GET', ssrf: input.ssrf ?? ('lan' as const), timeoutMs: 12000,
  }

  // Every source contributes; nothing short-circuits except OData $metadata
  // (a different kind of API). Stopping at the first spec found was a root cause
  // of thin catalogues: FactoryOS's Swagger doc at /api/ lists 138 operations
  // while its route map lists 419, including every per-asset report.
  let specOps: DiscoveredCollection[] = []
  let specFrom = ''
  let excludedWrites = 0
  const takeSpec = (spec: unknown, from: string) => {
    const r = operationsFromOpenApi(spec)
    if (r.ops.length && !specOps.length) { specOps = r.ops; specFrom = from; excludedWrites += r.excludedWrites }
  }

  // 0. A spec the user handed us (a dropped OpenAPI/Swagger file, JSON or YAML).
  // This is the generic "company shares their spec" path — it works even when the
  // live server exposes no reachable spec (gated or absent).
  if (input.specText) {
    const spec = extractSpecFromMaterials(input.specText)
    if (spec) takeSpec(spec, 'the spec you provided')
  }

  // 1. Live OData $metadata (EDMX). A SAP on-prem / OData service root exposes its
  // whole shape at <base>/$metadata — no OpenAPI needed. This is the SAP-first
  // discovery path: point Mosaic at the service root and it reads the live entity
  // sets (which vary per SAP box), instead of relying on a curated preset.
  if (!specOps.length) {
    const svcUrl = input.baseUrl.replace(/\/+$/, '')
    const md = await runCandidateProbe({ ...common, basePath: '', path: '/$metadata' })
    const xml = typeof md.body === 'string' ? md.body : ''
    if (md.status >= 200 && md.status < 300 && isEdmx(xml)) {
      const { collections, odataVersion } = collectionsFromEdmx(xml, `${svcUrl}/$metadata`)
      if (collections.length) {
        const v = odataVersion === 'unknown' ? '' : ` (OData V${odataVersion})`
        return { source: 'metadata', collections, odataVersion, note: `Read ${collections.length} entity sets live from ${svcUrl}/$metadata${v}.` }
      }
    }
  }

  // 2. OpenAPI/Swagger spec fetched from the live server (JSON or YAML), authenticated.
  if (!specOps.length) {
    for (const sp of SPEC_PATHS) {
      const out = await runCandidateProbe({ ...common, basePath: '', path: sp })
      if (out.status >= 200 && out.status < 300) {
        let spec: unknown = out.body
        if (typeof spec === 'string') spec = parseSpec(spec)
        if (spec && typeof spec === 'object' && (spec as { paths?: unknown }).paths) {
          takeSpec(spec, `the OpenAPI spec at ${sp}`)
          if (specOps.length) break
        }
      }
    }
  }

  // 3. Server route map — a Django DEBUG 404 page lists every URL pattern. Read
  // even when a spec was found: specs are often partial.
  let routeOps: DiscoveredCollection[] = []
  let routePages = 0
  {
    const fetchPage = async (path: string) => {
      const out = await runCandidateProbe({ ...common, basePath: '', path })
      return typeof out.body === 'string' ? out.body : ''
    }
    const rm = await readDjangoRouteMap(fetchPage)
    routePages = rm.pages
    if (rm.routes.length) {
      const r = selectOperations(rm.routes)
      routeOps = r.ops
      excludedWrites = Math.max(excludedWrites, r.excludedWrites)
    }
  }

  // 4. Some APIs serve their spec straight from the base root (negotiated on Accept).
  let root: Awaited<ReturnType<typeof runCandidateProbe>> | null = null
  if (!specOps.length && !routeOps.length) {
    root = await runCandidateProbe({ ...common, basePath: '', path: '/' })
    if (root.status >= 200 && root.status < 300) {
      let spec: unknown = root.body
      if (typeof spec === 'string') spec = parseSpec(spec)
      if (spec && typeof spec === 'object' && (spec as { paths?: unknown }).paths) takeSpec(spec, 'the OpenAPI spec at the base root')
    }
  }

  const merged = mergeOperations(specOps, routeOps)
  if (merged.length) {
    const coverage: DiscoverCoverage = {
      spec: specOps.length, routeMap: routeOps.length, merged: merged.length,
      withParams: merged.filter(o => o.params?.length).length, excludedWrites,
    }
    const profile = detectProfile(merged.map(o => o.path))
    const parts: string[] = []
    if (specOps.length) parts.push(`${specOps.length} from ${specFrom}`)
    if (routeOps.length) parts.push(`${routeOps.length} from the server's URL map (${routePages} pages)`)
    const note = `Read ${merged.length} GET operations (${parts.join(', ')}; ${coverage.withParams} take path parameters` +
      (excludedWrites ? `; ${excludedWrites} write-like routes left out` : '') + ').' +
      (!specOps.length ? ' No machine-readable spec was reachable (it may be gated).' : '') +
      (profile ? ` Recognised backend: ${profile.name}.` : '')
    return { source: specOps.length ? 'spec' : 'route-map', collections: merged, note, coverage, ...(profile ? { profile: profile.id } : {}) }
  }

  // 5. Nothing discoverable. Before giving up, check whether this is a SAP
  // service root that simply isn't ACTIVATED — a very common SAP stumble — and
  // return the real fix instead of a generic "nothing found".
  {
    if (!root) root = await runCandidateProbe({ ...common, basePath: '', path: '/' })
    const act = diagnoseSapActivation(root.status, root.body)
    if (act.likelyInactive) return { source: 'none', collections: [], note: act.message }
  }

  return { source: 'none', collections: [], note: 'No OpenAPI spec was reachable and the server exposes no readable route map. Add endpoints manually, or expose the spec to this login.' }
}

// ---- SAP activation signal --------------------------------------------------
// A SAP OData service that exists in the system but has not been ACTIVATED in
// transaction /IWFND/MAINT_SERVICE answers its service root with a Gateway error
// (404/403) whose body carries a tell-tale signature — "Resource not found for
// the segment", "Service ... not active/registered", a /IWFND/ or /IWBEP/ error
// code, or a SICF reference. Distinguishing that from a plain dead URL lets us
// give the real fix ("ask Basis to activate it") instead of "not a data endpoint".
const SAP_INACTIVE_RE = /not found for the segment|is not active|not registered in the system|could not be found in the system|\/IWFND\/|\/IWBEP\/|SICF|MAINT_SERVICE|service is not active|resource not found/i

export interface SapActivation { likelyInactive: boolean; message?: string }

export function diagnoseSapActivation(status: number, body: unknown): SapActivation {
  if (status !== 404 && status !== 403 && status !== 501) return { likelyInactive: false }
  let text = ''
  if (typeof body === 'string') text = body
  else if (body && typeof body === 'object') { try { text = JSON.stringify(body) } catch { text = '' } }
  if (!SAP_INACTIVE_RE.test(text)) return { likelyInactive: false }
  return {
    likelyInactive: true,
    message: `The SAP service root answered HTTP ${status} with a Gateway "service not found/active" error. In SAP the OData service must be activated in transaction /IWFND/MAINT_SERVICE (add the service, then activate its ICF node). Ask your Basis team to activate it, then retry discovery.`,
  }
}

// ---- SAP service catalogue --------------------------------------------------
// "Every SAP implementation is different" — the set of ACTIVATED OData services
// is whatever that customer's Basis team switched on. Rather than ship a curated
// preset and hope, we read the SAP Gateway service catalogue live: it lists every
// activated service with its technical name and service-root URL. The user then
// picks one, and we discover its entity sets via $metadata (above).

export interface SapService { name: string; title?: string; serviceUrl: string; version?: '2' | '4' }
export interface SapCatalogResult { ok: boolean; services: SapService[]; note?: string }

// Known SAP Gateway catalogue endpoints. V2 gateway and the newer V4 catalogue
// differ in path and casing; we try each. $format=json so we get JSON, not XML.
const SAP_CATALOG_PATHS = [
  "/sap/opu/odata/IWFND/CATALOGSERVICE;v=2/ServiceCollection?$format=json",
  "/sap/opu/odata/iwfnd/catalogservice;v=2/ServiceCollection?$format=json",
  "/sap/opu/odata4/IWFND/CONFIG/default/IWFND/CATALOG_0002/ServiceGroups?$format=json",
]

/**
 * Parse a SAP Gateway catalogue response into a flat service list. Handles the
 * OData V2 shape ({ d: { results: [...] } }) and the V4 shape ({ value: [...] }).
 * Each service exposes a technical name and a service-root URL under varying
 * field names across gateway versions, so we read the common ones defensively.
 */
export function parseSapCatalog(body: unknown): SapService[] {
  const rows: unknown[] = (() => {
    if (!body || typeof body !== 'object') return []
    const d = (body as { d?: { results?: unknown[] } }).d
    if (d && Array.isArray(d.results)) return d.results
    const value = (body as { value?: unknown[] }).value
    if (Array.isArray(value)) return value
    return []
  })()
  const out: SapService[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue
    const o = r as Record<string, unknown>
    const name = String(o.TechnicalServiceName || o.ServiceId || o.ID || o.Name || o.ServiceGroupId || '').trim()
    const serviceUrl = String(o.ServiceUrl || o.Url || o.MetadataUrl || '').trim().replace(/\/\$metadata.*$/i, '').replace(/\/+$/, '')
    const title = String(o.Title || o.Description || '').trim() || undefined
    const verRaw = String(o.TechnicalServiceVersion || o.ODataVersion || '')
    const version = /4/.test(verRaw) ? '4' : /^\d/.test(verRaw) ? '2' : undefined
    if (!name && !serviceUrl) continue
    const key = serviceUrl || name
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ name: name || serviceUrl, title, serviceUrl, version: version as '2' | '4' | undefined })
  }
  return out
}

/**
 * Probe the SAP Gateway catalogue at a gateway root and return every activated
 * OData service. `gatewayBase` is the host root (e.g. https://host:44300). Uses
 * the production auth exactly as the probe does, so Basic / mTLS / OAuth all work.
 */
export async function discoverSapServices(input: {
  cacheKey: string
  gatewayBase: string
  authType: string
  authConfig: AuthConfig
  defaultHeaders?: Record<string, string>
  ssrf?: 'lan' | 'strict' | 'off'
}): Promise<SapCatalogResult> {
  const base = input.gatewayBase.replace(/\/+$/, '')
  const common = {
    cacheKey: input.cacheKey, baseUrl: base, authType: input.authType,
    authConfig: input.authConfig, defaultHeaders: input.defaultHeaders || {},
    method: 'GET', ssrf: input.ssrf ?? 'lan' as const, timeoutMs: 15000,
  }
  for (const p of SAP_CATALOG_PATHS) {
    const qIdx = p.indexOf('?')
    const path = qIdx >= 0 ? p.slice(0, qIdx) : p
    const queryParams = qIdx >= 0 ? Object.fromEntries(new URLSearchParams(p.slice(qIdx + 1))) : undefined
    const out = await runCandidateProbe({ ...common, basePath: '', path, queryParams })
    if (out.status >= 200 && out.status < 300) {
      let body: unknown = out.body
      if (typeof body === 'string') { try { body = JSON.parse(body) } catch { /* not json */ } }
      const services = parseSapCatalog(body)
      if (services.length) {
        return { ok: true, services, note: `Found ${services.length} activated OData service${services.length === 1 ? '' : 's'} in the SAP Gateway catalogue.` }
      }
    }
  }
  return { ok: false, services: [], note: 'No SAP Gateway catalogue was reachable at the standard paths (/sap/opu/odata/IWFND/CATALOGSERVICE). The gateway may be locked down, or this host is not an SAP Gateway — point at a specific service root and use $metadata instead.' }
}
