// lib/concurrency.ts
// Bounded-concurrency primitives for the tool runtime. The chat loop can emit
// many tool calls in a single turn ("list all data sources and check them"),
// and running them all through an unbounded Promise.all stampedes shared
// resources — connection pools, per-host rate limits, and above all the auth
// login endpoints (many connections sharing one service all logging in at
// once). Running the fan-out through mapLimit caps how many execute at a time,
// so a wide turn degrades to "slower" instead of "mass timeouts".

/**
 * Run `fn` over `items` with at most `limit` in flight at once. Results are
 * returned in input order (out[i] matches items[i]). `fn` must not throw —
 * callers that can fail should resolve to an error result instead, so one bad
 * item never rejects the whole batch.
 */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  const n = Math.max(1, Math.min(limit, items.length || 1))
  let next = 0
  async function worker() {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}

/**
 * Max tool calls executed concurrently from a single assistant turn. The model
 * can still batch many tool calls (parallel data fetches are encouraged); this
 * only bounds how many actually run at once. Tuned low enough to avoid auth /
 * connection-pool stampedes, high enough to keep genuinely parallel work fast.
 * Overridable via env for a deployment with unusually fast or slow sources.
 */
export const TOOL_FANOUT_CONCURRENCY: number = (() => {
  const v = parseInt(process.env.TOOL_FANOUT_CONCURRENCY || '', 10)
  return Number.isInteger(v) && v >= 1 && v <= 64 ? v : 6
})()

/**
 * Per-key concurrency limiter: at most `limit` holders per key at once, the rest wait in FIFO order.
 * Used to pace calls to one external API source across chat turns, agents and Digests, so a slow
 * source (FactoryOS) is not sent a burst it answers with timeouts.
 */
export function keyedLimiter(limit: number) {
  // `limit` is the default; acquire(key, n) may pass the key's current limit (configurable per source, so it
  // can change while calls are queued: a raised limit lets waiting calls start at the next release or acquire).
  const state = new Map<string, { active: number; limit: number; queue: Array<() => void> }>()
  const wake = (s: { active: number; limit: number; queue: Array<() => void> }) => {
    while (s.queue.length && s.active < s.limit) { s.active++; s.queue.shift()!() }
  }
  const acquire = async (key: string, keyLimit?: number): Promise<() => void> => {
    let s = state.get(key)
    if (!s) { s = { active: 0, limit, queue: [] }; state.set(key, s) }
    if (keyLimit != null && Number.isFinite(keyLimit)) s.limit = Math.max(1, Math.floor(keyLimit))
    wake(s)
    if (s.active >= s.limit) await new Promise<void>(r => s!.queue.push(r))   // the waker counted us in
    else s.active++
    let released = false
    return () => {
      if (released) return
      released = true
      s!.active--
      wake(s!)
      if (s!.active === 0 && !s!.queue.length) state.delete(key)
    }
  }
  const stats = (key: string) => { const s = state.get(key); return { active: s?.active ?? 0, waiting: s?.queue.length ?? 0 } }
  return { acquire, stats }
}

/**
 * Concurrent calls to ONE external API source (service). Overridable per deployment.
 */
export const API_SOURCE_CONCURRENCY: number = (() => {
  const v = parseInt(process.env.API_SOURCE_CONCURRENCY || '', 10)
  return Number.isInteger(v) && v >= 1 && v <= 32 ? v : 3
})()
