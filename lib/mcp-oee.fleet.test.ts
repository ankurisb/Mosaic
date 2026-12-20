// Fleet mode of compute_oee: one call ranks many machines, pages multi-tag history on the shared
// continuation (not one call per tag), flags machines whose data stopped, stops at its time budget
// and carries on from the cache on the next identical call.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const T0 = Date.parse('2026-12-18T00:00:00Z'), DAY = 86_400_000, MIN = 60_000
const p = (plant: string, m: string, t: string) => `[default]Fleet/${plant}/Line01/${m}/${t}`
const mk = (name: string, plant: string) => ({ name, tags: { count: p(plant, name, 'PartCount'), state: p(plant, name, 'State'), reason: p(plant, name, 'DowntimeReason') }, states: { running: [1], down: [3], idle: [2] }, ideal_cycle_s: 60 })
const maps = [mk('PUN-CNC-001', 'Pune'), mk('PUN-CNC-002', 'Pune'), mk('CHE-CNC-001', 'Chennai'), mk('CHE-CNC-002', 'Chennai')]
// minutes down in the day per machine; CHE-CNC-002 stops reporting 6 h before the end
const DOWN: Record<string, number> = { 'PUN-CNC-001': 60, 'PUN-CNC-002': 120, 'CHE-CNC-001': 300, 'CHE-CNC-002': 30 }
const STOP: Record<string, number> = { 'CHE-CNC-002': T0 + DAY - 6 * 3_600_000 }

function series(tag: string): Array<{ t: number; v: unknown }> {
  const name = tag.split('/')[3], kind = tag.split('/').pop()!
  const start = T0 - 12 * 3_600_000, end = STOP[name] ?? T0 + DAY
  const downFrom = T0 + 8 * 3_600_000, downTo = downFrom + (DOWN[name] ?? 30) * MIN
  // Ignition writes a value-less Good-quality point when a tag is (re)created: it is not the machine reporting
  const ghost = STOP[name] ? [{ t: T0 + DAY - 30 * MIN, v: null }] : []
  if (kind === 'State') return [...[{ t: start, v: 1 }, { t: downFrom, v: 3 }, { t: downTo, v: 1 }].filter(x => x.t < end), ...ghost]
  if (kind === 'DowntimeReason') return [...[{ t: start, v: '' }, { t: downFrom, v: name.startsWith('CHE') ? 'Material shortage' : 'Changeover' }].filter(x => x.t < end), ...ghost]
  const out: Array<{ t: number; v: number | null }> = []; let c = 0
  for (let t = start; t < end; t += MIN) { if (!(t >= downFrom && t < downTo)) c++; out.push({ t, v: c }) }
  return [...out, ...ghost]
}

let calls = 0, clock = Date.parse('2026-12-19T00:00:00Z'), tickPerCall = 0
let CAP = 1500, MAX_ITEMS: number | undefined
let mapsNow: unknown[] = maps
vi.mock('./db', () => ({ getDb: () => async () => [{ asset_map: JSON.stringify(mapsNow) }] }))
vi.mock('./generated-files', () => ({ saveGeneratedFile: async () => ({ id: 'FILE1', name: 'f', mime: 'x', size: 0 }) }))
vi.mock('./mcp-gateway', () => ({
  refreshTools: async () => {
    const schema = { properties: { paths: MAX_ITEMS ? { maxItems: MAX_ITEMS } : {}, start: {}, end: {}, max_points: { maximum: 100000 } } }
    return { tools: [{ name: 'query_tag_history', input_schema: schema }], snapshot: { query_tag_history: { cls: 'read', input_schema: schema } }, policy: { query_tag_history: 'allow' } }
  },
  connectionLimits: async () => ({ max_calls_per_min: 60, max_concurrency: 2, call_timeout_ms: 60000 }),
  partialInfo: (v: { completeness?: { complete: boolean; continuation?: unknown } }) => v?.completeness && v.completeness.complete === false ? { continuation: v.completeness.continuation } : null,
  callMcpTool: async (_id: string, _tool: string, args: { paths: string[]; start: string | number; end: string }) => {
    calls++; clock += tickPerCall
    if (MAX_ITEMS && args.paths.length > MAX_ITEMS) throw new Error(`too many paths: ${args.paths.length}`)
    const a = typeof args.start === 'number' ? args.start : Date.parse(args.start), b = Date.parse(args.end)
    const rows = args.paths.flatMap(tag => series(tag).filter(x => x.t >= a && x.t < b).map(x => ({ tag, ...x }))).sort((x, y) => x.t - y.t)
    let cut = rows, complete = true, next: number | undefined
    if (rows.length > CAP) { const last = rows[CAP - 1].t; cut = rows.filter(r => r.t <= last); complete = false; next = last + 1 }
    return { result: { history: args.paths.map(tag => ({ tag, values: cut.filter(r => r.tag === tag).map(r => ({ t: r.t, v: r.v })) })), completeness: complete ? { complete } : { complete, continuation: { start: next } } } }
  },
}))

const ctx = { userId: 'U1', userEmail: 'u@x', userRole: 'admin', conversationId: 'C1' }
const base = { connection_id: 'IGN', from: '2026-12-18T00:00:00Z', to: '2026-12-19T00:00:00Z' }

describe('compute_oee fleet mode', () => {
  let oee: typeof import('./mcp-oee')
  beforeEach(async () => {
    calls = 0; tickPerCall = 0
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    oee = await import('./mcp-oee'); oee._resetFleetCache()
  })

  it('ranks every machine in one call, worst first, with weighted per-plant rollups', async () => {
    const r = (await oee.computeOeeFleet({ ...base, assets: ['*'], rollup_by: 'path:2' }, ctx)).fleet as Record<string, any>
    expect(r.complete).toBe(true)
    expect(r.computed).toBe(4)
    expect(r.ranking.rows.map((x: { asset: string }) => x.asset)).toEqual(['CHE-CNC-001', 'PUN-CNC-002', 'PUN-CNC-001'])
    expect(r.ranking.rows[0].availability).toBeCloseTo(1 - 300 / 1440, 3)
    const che = r.rollups.find((g: { group: string }) => g.group === 'Chennai'), pun = r.rollups.find((g: { group: string }) => g.group === 'Pune')
    expect(pun.availability).toBeCloseTo(1 - 180 / 2880, 3)        // weighted by minutes, not an average of ratios
    expect(che.machines).toBe(1)
    expect(che.not_reporting).toBe(1)
    expect(r.data_file_id).toBe('FILE1')
    // reason minutes are summed across machines, so a plant's loss can be quantified
    expect(che.downtime_by_reason[0]).toMatchObject({ reason: 'Material shortage', minutes: 300, min_per_machine: 300 })
    expect(pun.downtime_by_reason[0]).toMatchObject({ reason: 'Changeover', minutes: 180, share_pct: 100 })
  })

  it('pages each machine\'s tags together (about two calls a machine, not one per tag per page)', async () => {
    await oee.computeOeeFleet({ ...base, assets: ['*'] }, ctx)
    // 36 h read window: ~2,160 counter points + a few state/reason points per machine, cap 1,500 → 2 pages
    expect(calls).toBeLessThanOrEqual(4 * 2)
  })

  it('lists machines whose data stopped separately, and keeps them out of the ranking', async () => {
    const r = (await oee.computeOeeFleet({ ...base, assets: ['*'] }, ctx)).fleet as Record<string, any>
    expect(r.data_stopped.machines.map((x: { asset: string }) => x.asset)).toEqual(['CHE-CNC-002'])
    expect(r.data_stopped.machines[0].last_sample_at).toBe('2026-12-18T17:59:00.000Z')
    expect(r.ranking.machines_ranked).toBe(3)
  })

  it('stops at the time budget, says NOT COMPLETE, and the same call carries on from the cache', async () => {
    tickPerCall = 40_000                                              // each history call "takes" 40 s
    const a = (await oee.computeOeeFleet({ ...base, assets: ['*'], budget_s: 60 }, ctx)).fleet as Record<string, any>
    expect(a.complete).toBe(false)
    expect(a.remaining).toBeGreaterThan(0)
    expect(a.continuation).toMatch(/same arguments/)
    let b = a
    for (let i = 0; i < 5 && !b.complete; i++) b = (await oee.computeOeeFleet({ ...base, assets: ['*'], budget_s: 60 }, ctx)).fleet as Record<string, any>
    expect(b.complete).toBe(true)
    expect(b.from_cache).toBeGreaterThan(0)
    expect(b.computed).toBe(4)
  })

  it('matches names, name globs and tag-path globs; refuses unknown names with examples', async () => {
    const all = maps as unknown as Parameters<typeof oee.matchAssets>[0]
    expect(oee.matchAssets(all, ['che-*']).map(m => m.name)).toEqual(['CHE-CNC-001', 'CHE-CNC-002'])
    expect(oee.matchAssets(all, ['*/Pune/*']).map(m => m.name)).toEqual(['PUN-CNC-001', 'PUN-CNC-002'])
    expect(oee.matchAssets(all, ['PUN-CNC-001']).map(m => m.name)).toEqual(['PUN-CNC-001'])
    expect(oee.matchAssets(all, ['CNC-001'])).toEqual([])
    const r = await oee.computeOeeFleet({ ...base, assets: ['NOPE-1'] }, ctx)
    expect(String(r.error)).toMatch(/No saved machine matches/)
  })

  it('list_only counts machines per group from the asset maps without reading any history', async () => {
    const r = (await oee.computeOeeFleet({ connection_id: 'IGN', assets: ['*'], from: '', to: '', list_only: true, rollup_by: 'path:2' }, ctx)).fleet as Record<string, any>
    expect(calls).toBe(0)
    expect(r.machines_matched).toBe(4)
    expect(r.by_group).toEqual([{ group: 'Chennai', machines: 2 }, { group: 'Pune', machines: 2 }])
  })

  it('stops early when the first machines all have no data (a window outside the recorded data)', async () => {
    const r = await oee.computeOeeFleet({ connection_id: 'IGN', assets: ['*'], from: '2025-01-01T00:00:00Z', to: '2025-01-01T01:00:00Z' }, ctx)
    // only 4 machines here, so no early stop: they are all reported as no data, none as failures
    const f = r.fleet as Record<string, any>
    expect(f.no_data).toBe(4); expect(f.failed).toBe(0); expect(f.computed).toBe(0); expect(f.complete).toBe(true)
  })

  it('stops early with one clear error when the first machines all have no data in the window', async () => {
    mapsNow = Array.from({ length: 40 }, (_, k) => mk(`PUN-CNC-${String(k + 100)}`, 'Pune'))
    try {
      const r = await oee.computeOeeFleet({ connection_id: 'IGN', assets: ['*'], from: '2025-01-01T00:00:00Z', to: '2025-01-01T01:00:00Z' }, ctx)
      expect(String(r.error)).toMatch(/No machine returned any history/)
      expect(r.stopped_early).toBe(true)
      expect(calls).toBeLessThan(20)                                   // not 40 machines' worth of reads
    } finally { mapsNow = maps }
  })

  it('batches several machines into one history call when the tool declares maxItems (short windows)', async () => {
    mapsNow = Array.from({ length: 40 }, (_, k) => mk(`PUN-CNC-${String(k + 100)}`, 'Pune'))
    MAX_ITEMS = 20; CAP = 100_000
    try {
      const r = (await oee.computeOeeFleet({ connection_id: 'IGN', assets: ['*'], from: '2026-12-18T20:00:00Z', to: '2026-12-18T22:00:00Z' }, ctx)).fleet as Record<string, any>
      expect(r.computed).toBe(40)
      expect(calls).toBeLessThanOrEqual(7)                           // 6 machines × 3 tags per call (was 40 calls)
      expect(r.ranking.rows[0].availability).toBe(1)
    } finally { mapsNow = maps; MAX_ITEMS = undefined; CAP = 1500 }
  })
})
