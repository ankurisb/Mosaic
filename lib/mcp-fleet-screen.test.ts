// screen_fleet_tags: one tag across a fleet — rising machines found against the fleet, batched by the
// tool's maxItems, no-data machines reported, fleet-wide drift not flagged, budget + continuation.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const DAY = 86_400_000, T0 = Date.parse('2026-12-06T00:00:00Z')
const mk = (name: string) => ({ name, tags: { count: `[default]Fleet/P/L1/${name}/PartCount`, state: `[default]Fleet/P/L1/${name}/State` }, states: { running: [1], down: [3] }, ideal_cycle_s: 60 })
let maps: unknown[] = []
const browsed: Array<{ path?: string; limit?: number }> = []
let rawCalls = 0
let stopStart = false
let calls = 0, maxPerCall = 0, clock = Date.parse('2026-12-20T00:00:00Z'), tick = 0, fleetDrift = 0
const RISING = new Set(['M-007', 'M-023']), NODATA = new Set(['M-030'])

vi.mock('./db', () => ({ getDb: () => async () => [{ asset_map: JSON.stringify(maps) }] }))
vi.mock('./generated-files', () => ({ saveGeneratedFile: async () => ({ id: 'F2' }) }))
vi.mock('./mcp-gateway', () => ({
  refreshTools: async () => {
    const schema = { properties: { paths: { maxItems: 20 }, start: {}, end: {}, interval_minutes: {}, aggregation: { enum: ['Average', 'SimpleAverage', 'Minimum', 'Maximum'] }, max_buckets: {} } }
    const browse = { properties: { path: {}, limit: { maximum: 20000 } } }
    const raw = { properties: { paths: { maxItems: 20 }, start: {}, end: {}, max_points: { maximum: 100000 } } }
    return { tools: [{ name: 'query_tag_history_aggregated', input_schema: schema }, { name: 'list_tags', input_schema: browse }, { name: 'query_tag_history', input_schema: raw }],
      snapshot: { query_tag_history_aggregated: { cls: 'read', input_schema: schema }, list_tags: { cls: 'read', input_schema: browse }, query_tag_history: { cls: 'read', input_schema: raw } },
      policy: { query_tag_history_aggregated: 'allow', list_tags: 'allow', query_tag_history: 'allow' } }
  },
  connectionLimits: async () => ({ max_calls_per_min: 60, max_concurrency: 2, call_timeout_ms: 60000 }),
  partialInfo: (v: { completeness?: { complete: boolean; continuation?: unknown } }) => v?.completeness && v.completeness.complete === false ? { continuation: v.completeness.continuation } : null,
  callMcpTool: async (_id: string, tool: string, a: { paths: string[]; start: string; end: string; interval_minutes: number; aggregation: string; path?: string; limit?: number }) => {
    if (tool === 'list_tags') {
      browsed.push(a)
      const tags = (maps as Array<{ tags: { state: string } }>).flatMap(m => ['Vibration', 'SpindleTemp', 'State'].map(t => ({ path: m.tags.state.replace(/State$/, t) })))
      return { result: { tags: tags.filter(t => t.path.startsWith(String(a.path))), complete: true } }
    }
    if (tool === 'query_tag_history') {
      // raw samples with quality: M-007 drops 02:00–02:30 and comes back; M-023 drops at 05:00 and stays Bad
      rawCalls++
      const s = Date.parse(a.start), e = Date.parse(a.end)
      return { result: { history: a.paths.map(p => {
        const name = p.split('/')[3]
        const pts: Array<{ t: number; v: number; q: string }> = []
        for (let t = s; t < e; t += 600_000) {
          const h = (t - T0) / 3_600_000
          const bad = (name === 'M-007' && h >= 2 && h < 2.5) || (name === 'M-023' && h >= 5)
          pts.push({ t, v: 1, q: bad ? 'Bad_NotConnected' : 'Good' })
        }
        return { tag: p, values: NODATA.has(name) ? [] : pts }
      }), completeness: { complete: true } } }
    }
    calls++; clock += tick; maxPerCall = Math.max(maxPerCall, a.paths.length)
    const s = Date.parse(a.start), e = Date.parse(a.end), iv = a.interval_minutes * 60_000
    // stop/start fleet: M-007 wears only while running (runs 2 of 3 buckets, one bucket half-and-half);
    // M-011 restarts mid-window (a step, not wear). State 1 = running, 3 = down.
    const runs = (name: string, d: number, n: number) => name === 'M-007' ? d % 3 !== 0 : name === 'M-011' ? d >= n / 2 : true
    if (a.paths[0].endsWith('/State')) {
      expect(['Minimum', 'Maximum']).toContain(a.aggregation)
      return { result: { history: a.paths.map(p => {
        const name = p.split('/')[3], n = Math.ceil((e - s) / iv), values = []
        for (let t = s, d = 0; t < e; t += iv, d++) values.push({ t, v: name === 'M-007' && d === 5 ? (a.aggregation === 'Minimum' ? 1 : 3) : runs(name, d, n) ? 1 : 3 })  // M-011's restart bucket shows only the new state (1)
        return { tag: p, values }
      }) } }
    }
    expect(a.aggregation).toBe('SimpleAverage')                     // never Ignition's time-weighted Average
    if (stopStart) return { result: { history: a.paths.map(p => {
      const name = p.split('/')[3], n = Math.ceil((e - s) / iv), values = []
      for (let t = s, d = 0; t < e; t += iv, d++) values.push({ t, v: name === 'M-011' && d === Math.ceil(n / 2) ? 1.0 /* restart bucket: half idle */ : runs(name, d, n) ? 1.8 + ((d * 7 + name.charCodeAt(4)) % 5 - 2) * 0.01 + (name === 'M-007' ? 0.05 * d : 0) : 0.2 })
      return { tag: p, values }
    }) } }
    return { result: { history: a.paths.map(p => {
      const name = p.split('/')[3]
      if (NODATA.has(name)) return { tag: p, values: [] }
      const values = []
      for (let t = s, d = 0; t < e; t += iv, d++) {
        const noise = ((d * 7 + name.charCodeAt(4)) % 5 - 2) * 0.01
        values.push({ t, v: 1.8 + noise + (RISING.has(name) ? 0.2 * d : 0) + fleetDrift * d })
      }
      return { tag: p, values, ...(p.endsWith('/Vibration') ? { unit: 'mm/s' } : {}) }
    }) } }
  },
}))

const base = { connection_id: 'C', tag: 'Vibration', from: new Date(T0).toISOString(), to: new Date(T0 + 14 * DAY).toISOString() }

describe('screen_fleet_tags', () => {
  let sc: typeof import('./mcp-fleet-screen')
  beforeEach(async () => {
    maps = Array.from({ length: 60 }, (_, i) => mk(`M-${String(i).padStart(3, '0')}`))
    calls = 0; maxPerCall = 0; tick = 0; fleetDrift = 0; stopStart = false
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

  it('gives raw first/last buckets and change, so counters are not under-counted by the smoothed levels', () => {
    const pts = Array.from({ length: 15 }, (_, d) => ({ t: T0 + d * DAY, v: 1000 + 400 * d }))   // a kWh meter
    const tr = sc.trendOf(pts)!
    expect(tr.change).toBe(5600)                       // 14 days × 400
    expect(tr.last - tr.first).toBe(4800)              // smoothed levels span 12 days: the old under-count
    expect([tr.first_bucket, tr.last_bucket]).toEqual([1000, 6600])
  })

  it('carries the engineering unit from the history answer, and finds it in nested shapes', async () => {
    const r = (await sc.screenFleetTags(base)).screen as Record<string, any>
    expect(r.unit).toBe('mm/s'); expect(r.unit_note).toMatch(/mm\/s/)
    expect(sc.unitOf({ history: [{ tag: 'a', unit: 'mm/s' }, { tag: 'b', engUnit: '°C' }] }, 'b')).toBe('°C')
    expect(sc.unitOf({ data: { series: [{ nodeId: 'x', eng_unit: 'kWh' }] } }, 'x')).toBe('kWh')
    expect(sc.unitOf({ history: [{ tag: 'a', unit: '' }] }, 'a')).toBeUndefined()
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

  it('quality mode: comm losses from Bad-quality periods in raw history, incl. still-bad machines', async () => {
    const r = (await sc.screenFleetTags({ connection_id: 'C', tag: 'State', measure: 'quality', from: new Date(T0).toISOString(), to: new Date(T0 + 6 * 3_600_000).toISOString() })).screen as Record<string, any>
    expect(r.complete).toBe(true)
    expect(r.machines_with_bad_quality).toBe(2)
    expect(r.still_bad_now).toEqual([{ asset: 'M-023', since: new Date(T0 + 5 * 3_600_000).toISOString() }])
    const m7 = r.rows.find((x: { asset: string }) => x.asset === 'M-007')
    expect(m7.bad_periods).toEqual([{ from: new Date(T0 + 2 * 3_600_000).toISOString(), to: new Date(T0 + 2.5 * 3_600_000).toISOString(), minutes: 30, quality: 'Bad_NotConnected' }])
    expect(r.no_data_in_window.machines).toEqual(['M-030'])
    expect(rawCalls).toBe(3)                                           // 60 machines, 20 tags per raw call
  })

  it('minute buckets: a one-hour window screens with interval "5m"', async () => {
    const one = { connection_id: 'C', tag: 'Vibration', from: new Date(T0).toISOString(), to: new Date(T0 + 3_600_000).toISOString() }
    expect(String((await sc.screenFleetTags({ ...one, interval: 'hour' })).error)).toMatch(/fewer than 3 buckets/)
    const r = (await sc.screenFleetTags({ ...one, interval: '5m' })).screen as Record<string, any>
    expect(r.interval).toBe('5m')
    expect(r.screened).toBeGreaterThan(0)
  })

  it('when (running only): finds wear hidden by stops, drops the restart step and mixed buckets', async () => {
    stopStart = true
    const plain = (await sc.screenFleetTags({ ...base, top: 5 })).screen as Record<string, any>
    // without the condition the restart step ranks first and the wearing machine is not flagged
    expect(plain.ranking.rows[0].asset).toBe('M-011')
    expect(plain.rising.machines.map((x: { asset: string }) => x.asset)).not.toContain('M-007')
    sc._resetScreenCache()
    const r = (await sc.screenFleetTags({ ...base, when: { tag: 'State', min: 1, max: 1 } })).screen as Record<string, any>
    expect(r.rising.machines.map((x: { asset: string }) => x.asset)).toEqual(['M-007'])
    expect(r.rising.machines[0].slope_per_day).toBeCloseTo(0.05, 2)
    expect(r.condition.tag).toBe('State')
    expect(r.condition.buckets_dropped).toBeGreaterThan(0)
    // M-011: restart bucket (state min = max = 1 inside it, but it began stopped) is dropped → flat, not rising
    const m11 = (r.ranking.rows as Array<{ asset: string; first: number }>).find(x => x.asset === 'M-011')
    if (m11) expect(m11.first).toBeGreaterThan(1.7)
    expect((await sc.screenFleetTags({ ...base, when: { tag: 'State' } })).error).toMatch(/min and\/or max/)
  })

  it('long windows: a year of daily buckets in one call; limits by bucket count', async () => {
    const yr = { connection_id: 'C', tag: 'Vibration', from: new Date(T0 - 300 * 86_400_000).toISOString(), to: new Date(T0).toISOString() }
    const r = await sc.screenFleetTags({ ...yr, interval: 'day' })
    expect(r.error).toBeUndefined()
    expect((r.screen as Record<string, any>).interval).toBe('day')
    expect(String((await sc.screenFleetTags({ ...yr, interval: 'hour' })).error)).toMatch(/more than 3000 buckets/)
    expect(String((await sc.screenFleetTags({ ...yr, from: new Date(T0 - 401 * 86_400_000).toISOString() })).error)).toMatch(/longer than 400 days/)
  })
})
