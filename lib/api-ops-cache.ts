// Pure serialization + freshness logic for the list_operations endpoint cache
// (the api_services.operations_json column, B-lazy write-through). Kept in its
// own module — free of DB/network/SDK imports — so it can be unit-tested without
// pulling in the whole tools.ts runtime.
import type { DiscoverResult, DiscoverCoverage, OpParam } from '@/lib/api-discover'

export type PersistedOps = {
  source: DiscoverResult['source']
  at: number
  note?: string
  coverage?: DiscoverCoverage
  profile?: string
  /** What changed against the previous stored catalogue, when there was one. */
  changes?: { added: number; removed: number; previous: number }
  collections: { path: string; label: string; params?: OpParam[] }[]
}

/** Serialize a discovery for storage in operations_json, stamped at `now`.
 *  Pass the previously stored blob to record what changed. */
export function toPersistedOps(result: DiscoverResult, now: number, previousRaw?: unknown): PersistedOps {
  const collections = result.collections.map(c => ({ path: c.path, label: c.label, ...(c.params?.length ? { params: c.params } : {}) }))
  const out: PersistedOps = { source: result.source, at: now, note: result.note, collections }
  if (result.coverage) out.coverage = result.coverage
  if (result.profile) out.profile = result.profile
  const prev = readPersisted(previousRaw)
  if (prev) {
    const before = new Set(prev.collections.map(c => c.path))
    const after = new Set(collections.map(c => c.path))
    out.changes = {
      added: [...after].filter(p => !before.has(p)).length,
      removed: [...before].filter(p => !after.has(p)).length,
      previous: before.size,
    }
  }
  return out
}

function readPersisted(raw: unknown): PersistedOps | null {
  if (!raw) return null
  let p: PersistedOps
  try { p = (typeof raw === 'string' ? JSON.parse(raw) : raw) as PersistedOps } catch { return null }
  if (!p || !Array.isArray(p.collections) || typeof p.at !== 'number') return null
  return p
}

/**
 * Parse a persisted operations_json blob back into a DiscoverResult, or null if
 * it is missing, malformed, or older than ttlMs. Never throws.
 */
export function parsePersistedOps(raw: unknown, now: number, ttlMs: number): DiscoverResult | null {
  const p = readPersisted(raw)
  if (!p) return null
  if (now - p.at >= ttlMs) return null
  return { source: p.source, collections: p.collections, note: p.note, ...(p.coverage ? { coverage: p.coverage } : {}), ...(p.profile ? { profile: p.profile } : {}) }
}

/** The freshest usable blob among several (e.g. every tenant on the same backend). */
export function freshestPersisted(raws: unknown[], now: number, ttlMs: number): DiscoverResult | null {
  let best: { at: number; r: DiscoverResult } | null = null
  for (const raw of raws) {
    const p = readPersisted(raw)
    if (!p || now - p.at >= ttlMs || !p.collections.length) continue
    if (!best || p.at > best.at) best = { at: p.at, r: parsePersistedOps(raw, now, ttlMs)! }
  }
  return best ? best.r : null
}

/** Backend identity for sharing one catalogue across tenants: the base URL,
 *  lower-cased, without a trailing slash. Tenants of the same deployment share it. */
export function backendKey(baseUrl: string): string {
  return String(baseUrl || '').trim().replace(/\/+$/, '').toLowerCase()
}
