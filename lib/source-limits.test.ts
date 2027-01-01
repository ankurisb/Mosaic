import { describe, it, expect } from 'vitest'
import { baseLimits, mergeLimits, clampLimit, cleanConnLimits, effectiveQueryTimeoutMs, LIMIT_DEFS } from './source-limits'
import { keyedLimiter } from './concurrency'

describe('source limits', () => {
  it('defaults match the previous hard-coded values', () => {
    const b = baseLimits({})
    expect(b).toMatchObject({ queries_per_source: 3, query_timeout_s: 30, entra_connect_timeout_s: 15, chat_rows: 200, file_rows: 100_000,
      schema_max_tables: 40, schema_max_columns: 30, schema_refresh_hours: 24, describe_sample_tables: 24, describe_batch_columns: 60, describe_parallel: 3, graph_rows_per_table: 1000 })
  })
  it('env < global < connection, connection only for per-source keys', () => {
    const b = baseLimits({ API_SOURCE_CONCURRENCY: '5' })
    expect(b.queries_per_source).toBe(5)
    const m = mergeLimits(b, { queries_per_source: '8', schema_max_tables: '200', describe_parallel: '4' }, { queries_per_source: 2, describe_parallel: 9 })
    expect(m.queries_per_source).toBe(2)        // connection wins
    expect(m.schema_max_tables).toBe(200)       // global
    expect(m.describe_parallel).toBe(4)         // not per-connection: connection value ignored
  })
  it('clamps to the allowed range and ignores junk', () => {
    expect(clampLimit('queries_per_source', 0)).toBe(1)
    expect(clampLimit('queries_per_source', 999)).toBe(32)
    expect(clampLimit('chat_rows', 'abc')).toBeNull()
    expect(clampLimit('chat_rows', '')).toBeNull()
    expect(mergeLimits(baseLimits({}), { chat_rows: 'x' }).chat_rows).toBe(200)
  })
  it('cleans connection overrides to known per-source keys', () => {
    expect(cleanConnLimits({ queries_per_source: '6', describe_parallel: 5, bogus: 1, chat_rows: '' })).toEqual({ queries_per_source: 6 })
    expect(cleanConnLimits({})).toBeNull()
    expect(cleanConnLimits('{"schema_max_tables":5000}')).toEqual({ schema_max_tables: 2000 })
  })
  it('query timeout: override, then a deliberately changed column, then global', () => {
    const lim = mergeLimits(baseLimits({}), { query_timeout_s: 90 })
    expect(effectiveQueryTimeoutMs({ query_timeout_ms: 30000 }, lim)).toBe(90_000)
    expect(effectiveQueryTimeoutMs({ query_timeout_ms: 45000 }, lim)).toBe(45_000)
    expect(effectiveQueryTimeoutMs({ query_timeout_ms: 45000, limits_json: '{"query_timeout_s":120}' }, lim)).toBe(120_000)
  })
  it('every definition has a default inside its range', () => {
    for (const d of LIMIT_DEFS) expect(d.default >= d.min && d.default <= d.max).toBe(true)
  })
})

describe('keyedLimiter with a per-key limit', () => {
  it('honours the limit passed at acquire, and a raised limit lets queued calls start', async () => {
    const lim = keyedLimiter(3)
    const a = await lim.acquire('k', 1)
    let started = false
    const p = lim.acquire('k', 1).then(r => { started = true; return r })
    await Promise.resolve(); await Promise.resolve()
    expect(started).toBe(false)
    expect(lim.stats('k')).toEqual({ active: 1, waiting: 1 })
    const c = await lim.acquire('k', 3)          // limit raised: this and the queued one start
    await p
    expect(started).toBe(true)
    expect(lim.stats('k').active).toBe(3)
    a(); c(); (await p)()
    expect(lim.stats('k')).toEqual({ active: 0, waiting: 0 })
  })
})
