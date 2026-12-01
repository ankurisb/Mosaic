// Pure serialization + freshness logic for the list_operations endpoint cache
// (the api_services.operations_json column, B-lazy write-through). Kept in its
// own module — free of DB/network/SDK imports — so it can be unit-tested without
// pulling in the whole tools.ts runtime.
import type { DiscoverResult } from '@/lib/api-discover'

export type PersistedOps = {
  source: DiscoverResult['source']
  at: number
  note?: string
  collections: { path: string; label: string }[]
}

/** Serialize a discovery for storage in operations_json, stamped at `now`. */
export function toPersistedOps(result: DiscoverResult, now: number): PersistedOps {
  return {
    source: result.source,
    at: now,
    note: result.note,
    collections: result.collections.map(c => ({ path: c.path, label: c.label })),
  }
}

/**
 * Parse a persisted operations_json blob back into a DiscoverResult, or null if
 * it is missing, malformed, or older than ttlMs. Never throws.
 */
export function parsePersistedOps(raw: unknown, now: number, ttlMs: number): DiscoverResult | null {
  if (!raw) return null
  let p: PersistedOps
  try { p = JSON.parse(String(raw)) as PersistedOps } catch { return null }
  if (!p || !Array.isArray(p.collections) || typeof p.at !== 'number') return null
  if (now - p.at >= ttlMs) return null
  return { source: p.source, collections: p.collections, note: p.note }
}
