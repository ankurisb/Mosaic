// lib/report-engine/mapping.ts
// Interprets a backend data mapping (lib/backend-profiles/<profile>.mapping.json):
// turns a named dataset request ("machine_periods for machine X on date D") into
// API calls and flat rows. All backend knowledge (endpoints, field positions,
// response shapes) lives in the mapping file; this code knows none of it.
//
// A dataset spec:
//   request: { path: "/api/x/{machine_id}/date/{date}/", query: { line_id: "{line_id}" } }
//   walk:    steps that flatten the response into rows:
//              "path:a.b"   descend into a.b (no row column)
//              "key:name"   one row per object key; the key becomes column `name`
//              "index:name" one row per array item; the index becomes column `name`
//   fields:  column -> expression on the walked value ("a.b", "[7]", "a[2].b")
//   sort:    columns to sort by (numbers ascending)
//   constants: named values templates can refer to as "$name"
//   paginate: { next: "next", items: "results", max_pages?: 20 } — follow a page link
//            and concatenate the item arrays. The link's QUERY STRING is applied to
//            the dataset's own path (proxies often rewrite the link's host/prefix).

export type Row = Record<string, unknown>
export type FetchJson = (path: string) => Promise<unknown>

export interface DatasetSpec {
  scope: string[]
  request: { path: string; query?: Record<string, string> }
  walk: string[]
  fields: Record<string, string>
  sort?: string[]
  constants?: Record<string, string>
  paginate?: { next: string; items: string; max_pages?: number }
  columns?: string[]        // names of the positions in an unlabelled row ([0], [1], …), for chat and agents
  columns_note?: string
}
export interface DataMapping { profile: string; notes?: string; datasets: Record<string, DatasetSpec> }

/** Replace {name} placeholders; a missing value is an error, never a silent blank. */
export function fill(template: string, vars: Record<string, unknown>): string {
  return template.replace(/\{([A-Za-z_]\w*)\}/g, (_m, k: string) => {
    const v = vars[k]
    if (v === undefined || v === null || v === '') throw new Error(`Missing value for {${k}} in "${template}"`)
    return encodeURIComponent(String(v))
  })
}

/** The request path (with query string) for a dataset and its scope values. */
export function requestPath(spec: DatasetSpec, vars: Record<string, unknown>): string {
  const path = fill(spec.request.path, vars)
  const q = Object.entries(spec.request.query || {}).map(([k, t]) => `${encodeURIComponent(k)}=${fill(t, vars)}`)
  return q.length ? `${path}?${q.join('&')}` : path
}

/** Read "a.b", "[7]", "a[2].b" from a value. Empty expression returns the value. */
export function readExpr(value: unknown, expr: string): unknown {
  if (!expr) return value
  const tokens = expr.match(/[^.[\]]+|\[\d+\]/g) || []
  let cur: unknown = value
  for (const t of tokens) {
    if (cur == null) return undefined
    if (t.startsWith('[')) {
      const i = Number(t.slice(1, -1))
      cur = Array.isArray(cur) ? cur[i] : undefined
    } else {
      cur = typeof cur === 'object' ? (cur as Record<string, unknown>)[t] : undefined
    }
  }
  return cur
}

/** Flatten a response by the walk steps into {captures, leaf} items, in response order. */
export function walk(data: unknown, steps: string[]): { captures: Row; leaf: unknown }[] {
  let items: { captures: Row; leaf: unknown }[] = [{ captures: {}, leaf: data }]
  for (const step of steps) {
    const ci = step.indexOf(':')
    const kind = ci === -1 ? step : step.slice(0, ci)
    const arg = ci === -1 ? '' : step.slice(ci + 1)
    const next: { captures: Row; leaf: unknown }[] = []
    for (const it of items) {
      if (kind === 'path') {
        next.push({ captures: it.captures, leaf: readExpr(it.leaf, arg) })
      } else if (kind === 'key') {
        if (it.leaf && typeof it.leaf === 'object' && !Array.isArray(it.leaf)) {
          for (const [k, v] of Object.entries(it.leaf as Record<string, unknown>)) next.push({ captures: { ...it.captures, [arg]: k }, leaf: v })
        }
      } else if (kind === 'index') {
        if (Array.isArray(it.leaf)) it.leaf.forEach((v, i) => next.push({ captures: { ...it.captures, [arg]: i }, leaf: v }))
      } else {
        throw new Error(`Unknown walk step "${step}"`)
      }
    }
    items = next
  }
  return items
}

/** Rows from one response, per a dataset spec. Pure. */
export function rowsFrom(data: unknown, spec: DatasetSpec): Row[] {
  const rows = walk(data, spec.walk).map(({ captures, leaf }) => {
    const row: Row = { ...captures }
    for (const [col, expr] of Object.entries(spec.fields)) row[col] = readExpr(leaf, expr)
    return row
  })
  if (spec.sort?.length) {
    rows.sort((a, b) => {
      for (const k of spec.sort!) {
        const x = a[k], y = b[k]
        const d = typeof x === 'number' && typeof y === 'number' ? x - y : String(x ?? '').localeCompare(String(y ?? ''))
        if (d) return d
      }
      return 0
    })
  }
  return rows
}

/**
 * Load a dataset for one scope. Responses are cached per request path for the
 * run, so two datasets served by the same endpoint cost one call.
 */
export async function loadDataset(
  mapping: DataMapping, name: string, vars: Record<string, unknown>, fetchJson: FetchJson, cache: Map<string, Promise<unknown>>,
): Promise<Row[]> {
  const spec = mapping.datasets[name]
  if (!spec) throw new Error(`The ${mapping.profile} mapping has no dataset "${name}"`)
  const path = requestPath(spec, vars)
  if (!cache.has(path)) cache.set(path, spec.paginate ? fetchAllPages(path, spec.paginate, fetchJson) : fetchJson(path))
  const data = await cache.get(path)!
  return rowsFrom(data, spec)
}

/** The next page's path: the dataset's own path with the link's query string. */
export function nextPagePath(path: string, link: unknown): string | null {
  if (typeof link !== 'string' || !link) return null
  let search = ''
  try { search = new URL(link, 'http://x').search } catch { return null }
  if (!search) return null
  const base = path.split('?')[0]
  const params = new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : '')
  new URLSearchParams(search).forEach((v, k) => params.set(k, v))
  return `${base}?${params.toString()}`
}

async function fetchAllPages(path: string, pg: NonNullable<DatasetSpec['paginate']>, fetchJson: FetchJson): Promise<unknown> {
  const first = await fetchJson(path) as Record<string, unknown>
  const items = [...((readExpr(first, pg.items) as unknown[]) || [])]
  let link = readExpr(first, pg.next)
  let cur = path
  const seen = new Set([path])
  for (let i = 1; i < (pg.max_pages ?? 20); i++) {
    const nxt = nextPagePath(cur, link)
    if (!nxt || seen.has(nxt)) break
    seen.add(nxt)
    const page = await fetchJson(nxt) as Record<string, unknown>
    items.push(...((readExpr(page, pg.items) as unknown[]) || []))
    link = readExpr(page, pg.next)
    cur = nxt
  }
  return withPath(first, pg.items, items)
}

/** A copy of obj with the value at a dotted path replaced (e.g. "summaries.results"). */
function withPath(obj: Record<string, unknown>, dotted: string, value: unknown): Record<string, unknown> {
  const [head, ...rest] = dotted.split('.')
  if (!rest.length) return { ...obj, [head]: value }
  const inner = (obj[head] && typeof obj[head] === 'object') ? obj[head] as Record<string, unknown> : {}
  return { ...obj, [head]: withPath(inner, rest.join('.'), value) }
}

/** Every constant the mapping declares, for "$name" references in templates. */
export function mappingConstants(mapping: DataMapping): Record<string, string> {
  const out: Record<string, string> = {}
  for (const spec of Object.values(mapping.datasets)) Object.assign(out, spec.constants || {})
  return out
}
