// Tiny client-side GET cache + in-flight dedupe for read-mostly endpoints that
// several pages fetch on mount (notably /api/services, the full ~200 KB
// catalogue). Without it, every tab switch re-fetched the whole list, and N
// components mounting together fired N identical requests. Cache is per browser
// tab (module scope) with a short TTL, and concurrent callers share one in-flight
// request. Failures are never cached. Not for data that must be fresh right after
// a write — call the endpoint directly there, or bust() the key.
type Entry = { at: number; promise: Promise<unknown> }
const store = new Map<string, Entry>()
const DEFAULT_TTL = 30_000

export async function cachedJson<T = unknown>(url: string, ttlMs = DEFAULT_TTL): Promise<T> {
  const hit = store.get(url)
  if (hit && Date.now() - hit.at < ttlMs) return hit.promise as Promise<T>
  const promise = fetch(url)
    .then(r => { if (!r.ok) throw new Error(`${url} -> ${r.status}`); return r.json() })
    .catch(e => { store.delete(url); throw e })  // don't cache a failed fetch
  store.set(url, { at: Date.now(), promise })
  return promise as Promise<T>
}

/** Drop a cached entry (or all) — call after a write that changes the data. */
export function bustJson(url?: string): void { if (url) store.delete(url); else store.clear() }
