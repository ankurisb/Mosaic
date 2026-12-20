// screen_fleet_tags: one tag across a fleet — rising machines found against the fleet, batched by the
// tool's maxItems, no-data machines reported, fleet-wide drift not flagged, budget + continuation.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const DAY = 86_400_000, T0 = Date.parse('2026-12-06T00:00:00Z')
const mk = (name: string) => ({ name, tags: { count: `[default]Fleet/P/L1/${name}/PartCount`, state: `[default]Fleet/P/L1/${name}/State` }, states: { running: [1], down: [3] }, ideal_cycle_s: 60 })
let maps: unknown[] = []
const browsed: Array<{ path?: string; limit?: number }> = []
let calls = 0, maxPerCall = 0, clock = Date.parse('2026-12-20T00:00:00Z'), tick = 0, fleetDrift = 0
const RISING = new Set(['M-007', 'M-023']), NODATA = new Set(['M-030'])

vi.mock('./db', () => ({ getDb: () => async () => [{ asset_map: JSON.stringify(maps) }] }))
vi.mock('./generated-files', () => ({ saveGeneratedFile: async () => ({ id: 'F2' }) }))
vi.mock('./mcp-gateway', () => ({
  refreshTools: async () => {
    const schema = { properties: { paths: { maxItems: 20 }, start: {}, end: {}, interval_minutes: {}, aggregation: { enum: ['Average', 'SimpleAverage', 'Maximum'] }, max_buckets: {} } }
    const browse = { properties: { path: {}, limit: { maximum: 20000 } } }
    return { tools: [{ name: 'query_tag_history_aggregated', input_schema: schema }, { name: 'list_tags', input_schema: browse }],
      snapshot: { query_tag_history_aggregated: { cls: 'read', input_schema: schema }, list_tags: { cls: 'read', input_schema: browse } },
      policy: { query_tag_history_aggregated: 'allow', list_tags: 'allow' } }
  },
  connectionLimits: async () => ({ max_calls_per_min: 60, max_concurrency: 2, call_timeout_ms: 60000 }),
  callMcpTool: async (_id: string, tool: string, a: { paths: string[]; start: string; end: string; interval_minutes: number; aggregation: string; path?: string; limit?: number }) => {
    if (tool === 'list_tags') {
      browsed.push(a)
      const tags = (maps as Array<{ tags: { state: string } }>).flatMap(m => ['Vibration', 'SpindleTemp', 'State'].map(t => ({ path: m.tags.state.replace(/State$/, t) })))
      return { result: { tags: tags.filter(t => t.path.startsWith(String(a.path))), complete: true } }
    }
    calls++; clock += tick; maxPerCall = Math.max(maxPerCall, a.paths.length)
    expect(a.aggregation).toBe('SimpleAverage')                     // never Ignition's time-weighted Average
    const s = Date.parse(a.start), e = Date.parse(a.end), iv = a.interval_minutes * 60_000
    return { result: { history: a.paths.map(p => {
      const name = p.split('/')[3]
      if (NODATA.has(name)) return { tag: p, values: [] }
      const values = []
      for (let t = s, d = 0; t < e; t += iv, d++) {
        const noise = ((d * 7 + name.charCodeAt(4)) % 5 - 2) * 0.01
        values.push({ t, v: 1.8 + noise + (RISING.has(name) ? 0.2 * d : 0) + fleetDrift * d })
      }
      return { tag: p, values }
    }) } }
  },
}))

const base = { connection_id: 'C', tag: 'Vibration', from: new Date(T0).toISOString(), to: new Date(T0 + 14 * DAY).toISOString() }

describe('screen_fleet_tags', () => {
  let sc: typeof import('./mcp-fleet-screen')
  beforeEach(async () => {
    maps = Array.from({ length: 60 }, (_, i) => mk(`M-${String(i).padStart(3, '0')}`))
    calls = 0; maxPerCall = 0; tick = 0; fleetDrift = 0
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    sc = await import('./mcp-fleet-screen'); sc._resetScreenCache()
  })

  it('finds exactly the machines rising against the fleet, in batches of the tool\'s maxItems', async () => {
    const r = (await sc.screenFleetTags(base)).screen as Record<string, any>
    expect(r.complete).toBe(true)
    expect(r.rising.machines.map((x: { asset: string }) => x.asset).sort()).toEqual(['M-007', 'M-023'])
    expect(r.rising.machines[0].slope_per_day).toBeCloseTo(0.2, 2)
    expect(r.rising.machines[0].tag).toMatch(/^\[default\]Fleet\/P\/L1\/M-0(07|23)\/Vibration$/)
    expect(r.no_data_in_window.machines).toEqual(['M-030'])
    expect(maxPerCall).toBe(20)
    expect(calls).toBe(3)                                             // 60 machines / 20 tags per call
  })

  it('does not flag a drift the whole fleet shares (ambient), only machines leaving the pack', async () => {
    fleetDrift = 0.05
    const r = (await sc.screenFleetTags(base)).screen as Record<string, any>
    expect(r.rising.machines.map((x: { asset: string }) => x.asset).sort()).toEqual(['M-007', 'M-023'])
    expect(r.fleet_baseline.median_slope_per_day).toBeCloseTo(0.05, 2)
  })

  it('stops at the time budget, says NOT COMPLETE, and continues from the cache', async () => {
    tick = 50_000
    const a = (await sc.screenFleetTags({ ...base, budget_s: 60 })).screen as Record<string, any>
    expect(a.complete).toBe(false)
    expect(a.continuation).toMatch(/same arguments/)
    let b = a
    for (let i = 0; i < 5 && !b.complete; i++) b = (await sc.screenFleetTags({ ...base, budget_s: 60 })).screen as Record<string, any>
    expect(b.complete).toBe(true)
    expect(b.from_cache).toBeGreaterThan(0)
    expect(b.rising.count).toBe(2)
  })

  it('resolves sibling tags for folder paths, dotted OPC UA ids and templates', () => {
    expect(sc.siblingTag(mk('X') as never, 'Vibration')).toBe('[default]Fleet/P/L1/X/Vibration')
    expect(sc.siblingTag({ name: 'PRESS-77', tags: { count: 'c', state: 'ns=1;s=PRESS-77.State' } } as never, 'Vibration')).toBe('ns=1;s=PRESS-77.Vibration')
    expect(sc.siblingTag(mk('X') as never, '{folder}/Spindle/Temp')).toBe('[default]Fleet/P/L1/X/Spindle/Temp')
  })

  it('fits slope, r² and first/last levels', () => {
    const t = sc.trendOf(Array.from({ length: 10 }, (_, i) => ({ t: T0 + i * DAY, v: 2 + 0.5 * i })))!
    expect(t.slope_per_day).toBeCloseTo(0.5, 6); expect(t.r2).toBeCloseTo(1, 6); expect(t.first).toBeCloseTo(2.5, 6); expect(t.last).toBeCloseTo(6, 6)
    expect(sc.trendOf([{ t: 0, v: 1 }, { t: 1, v: 2 }])).toBeNull()
  })

  it('without asset maps: finds the machines by browsing for a tag-path pattern', async () => {
    const saved = maps; maps = []
    try {
      const noMaps = await sc.screenFleetTags(base)
      expect(String(noMaps.error)).toMatch(/tag_pattern/)
      maps = saved
      // the browse below reads the fixture from `maps`, but asset maps must be empty for the pattern path:
      const r = (await sc.screenFleetTags({ ...base, tag: '', tag_pattern: '[default]Fleet/**/Vibration' })).screen as Record<string, any>
      expect(browsed.at(-1)).toEqual({ path: '[default]Fleet', limit: 20000 })
      expect(r.machines_from).toMatch(/browsing/)
      expect(r.screened + r.no_data).toBe(60)
      expect(r.rising.machines.map((x: { asset: string }) => x.asset).sort()).toEqual(['M-007', 'M-023'])
    } finally { maps = saved }
  })

  it('tag globs: ** spans folders, * stays in one segment', () => {
    expect(sc.tagGlobRe('[default]Fleet/**/Vibration').test('[default]Fleet/PUN/Line01/M1/Vibration')).toBe(true)
    expect(sc.tagGlobRe('[default]Fleet/*/Vibration').test('[default]Fleet/PUN/Line01/M1/Vibration')).toBe(false)
    expect(sc.tagGlobRe('[default]Fleet/*/*/*/Vibration').test('[default]Fleet/PUN/Line01/M1/Vibration')).toBe(true)
  })
})
