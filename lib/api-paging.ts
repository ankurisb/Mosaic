// lib/api-paging.ts
// Pagination helpers for API entity-list harvesting. FactoryOS returns
//   { data: { records: [...], pagination: { page, total_pages, total_records } } }
// and ignores `limit` but honours `page_size` (default page = 10 rows), so a
// one-shot fetch silently misses everything past page 1 (e.g. the newest tenant).
// DRF-style APIs return { count, next, results }. These pure helpers find the
// primary record array, how many more pages exist, and merge pages together.

type Json = Record<string, unknown>
const ARRAY_PATHS: string[][] = [['data', 'records'], ['records'], ['results'], ['data', 'items'], ['items'], ['data', 'rows'], ['rows'], ['data']]

function getPath(o: unknown, path: string[]): unknown {
  let cur: unknown = o
  for (const k of path) { if (!cur || typeof cur !== 'object') return undefined; cur = (cur as Json)[k] }
  return cur
}

/** Path to the primary record array in a list response, or null. */
export function recordArrayPath(json: unknown): string[] | null {
  if (Array.isArray(json)) return []
  for (const p of ARRAY_PATHS) if (Array.isArray(getPath(json, p))) return p
  return null
}

export function recordArray(json: unknown): unknown[] {
  const p = recordArrayPath(json)
  if (p === null) return []
  const v = p.length ? getPath(json, p) : json
  return Array.isArray(v) ? v : []
}

/** Total page count advertised by the response (FactoryOS/common shapes), else 1. */
export function totalPages(json: unknown): number {
  for (const p of [['data', 'pagination', 'total_pages'], ['pagination', 'total_pages'], ['total_pages'], ['meta', 'total_pages'], ['data', 'pagination', 'totalPages'], ['pagination', 'totalPages']]) {
    const v = Number(getPath(json, p))
    if (Number.isFinite(v) && v >= 1) return Math.floor(v)
  }
  return 1
}

/** DRF-style absolute `next` URL, if any. */
export function nextUrl(json: unknown): string | null {
  const v = getPath(json, ['next'])
  return typeof v === 'string' && /^https?:\/\//.test(v) ? v : null
}

/** Append the records of `more` into `base`'s record array (mutates & returns base). */
export function mergeRecords(base: unknown, more: unknown): unknown {
  const p = recordArrayPath(base)
  const extra = recordArray(more)
  if (p === null || !extra.length) return base
  if (p.length === 0) { (base as unknown[]).push(...extra); return base }
  const arr = getPath(base, p) as unknown[]
  arr.push(...extra)
  return base
}

/** Add page-size hints understood by common APIs (FactoryOS uses page_size). */
export function withPageSize(url: string, size: number): string {
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}page_size=${size}&limit=${size}&per_page=${size}`
}

export function withPage(url: string, page: number): string {
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}page=${page}`
}
