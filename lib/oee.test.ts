import { describe, it, expect } from 'vitest'
import { computeOee, counterDelta, extractSeries, type AssetMap, type Sample } from './oee'

const T0 = Date.parse('2026-12-18T06:00:00Z'), M = 60_000
const at = (min: number) => T0 + min * M
const map: AssetMap = { name: 'M1', tags: { count: 'c', scrap: 's', state: 'st', reason: 'r' }, states: { running: ['RUN', 1], down: ['DOWN', 2], idle: ['IDLE'], planned_stop: ['BREAK'] }, ideal_cycle_s: 30 }

describe('OEE engine', () => {
  it('computes A, P, Q exactly for a hand-checked shift', () => {
    // 0–60 RUN, 60–80 DOWN (Tool), 80–90 DOWN (Material), 90–100 BREAK (planned), 100–120 RUN
    const state: Sample[] = [{ t: at(-30), v: 'RUN' }, { t: at(60), v: 'DOWN' }, { t: at(90), v: 'BREAK' }, { t: at(100), v: 'RUN' }]
    const reason: Sample[] = [{ t: at(60), v: 'Tool' }, { t: at(80), v: 'Material' }, { t: at(100), v: '' }]
    const count: Sample[] = [{ t: at(-1), v: 1000 }, { t: at(60), v: 1100 }, { t: at(120), v: 1140 }]
    const scrap: Sample[] = [{ t: at(0), v: 5 }, { t: at(120), v: 9 }]
    const r = computeOee(map, { count, scrap, state, reason }, new Date(at(0)).toISOString(), new Date(at(120)).toISOString())
    expect(r.minutes).toMatchObject({ running: 80, down: 30, planned_stop: 10, idle: 0, unknown: 0 })
    expect(r.planned_production_min).toBe(110)
    expect(r.parts).toBe(140)
    expect(r.scrap).toBe(4)
    expect(r.good).toBe(136)
    expect(r.availability).toBeCloseTo(80 / 110, 4)
    expect(r.performance).toBeCloseTo(140 * 30 / 60 / 80, 4)
    expect(r.quality).toBeCloseTo(136 / 140, 4)
    expect(r.oee).toBeCloseTo((80 / 110) * (70 / 80) * (136 / 140), 3)
    expect(r.downtime_by_reason).toEqual([{ reason: 'Tool', minutes: 20, share_pct: 66.7 }, { reason: 'Material', minutes: 10, share_pct: 33.3 }])
  })
  it('handles counter resets and ignores bad-quality samples', () => {
    const s: Sample[] = [{ t: at(0), v: 900 }, { t: at(10), v: 990 }, { t: at(11), v: 5 }, { t: at(12), v: 99999, q: 'BadSensorFailure' }, { t: at(20), v: 50 }]
    expect(counterDelta(s, at(0), at(20))).toEqual({ delta: 90 + 5 + 45, resets: 1, used: 4 })
    const r = computeOee(map, { count: s, state: [{ t: at(0), v: 'RUN' }] }, new Date(at(0)).toISOString(), new Date(at(20)).toISOString())
    expect(r.data_quality.excluded_bad_or_uncertain.count).toBe(1)
    expect(r.data_quality.notes.join(' ')).toMatch(/reset 1 time/)
    expect(r.data_quality.notes.join(' ')).toMatch(/quality assumed 100%/)
  })
  it('flags unmapped states and impossible performance instead of hiding them', () => {
    const r = computeOee({ ...map, ideal_cycle_s: 120 }, { count: [{ t: at(0), v: 0 }, { t: at(60), v: 100 }], state: [{ t: at(0), v: 'RUN' }, { t: at(30), v: 'MAINT' }] }, new Date(at(0)).toISOString(), new Date(at(60)).toISOString())
    expect(r.minutes.unknown).toBe(30)
    expect(r.planned_production_min).toBe(30)
    expect(r.data_quality.notes.join(' ')).toMatch(/not in the mapping/)
    expect(r.data_quality.notes.join(' ')).toMatch(/Performance above 100%/)
  })
  it('counts the time before the first state sample as unknown', () => {
    const r = computeOee(map, { count: [{ t: at(0), v: 0 }], state: [{ t: at(15), v: 1 }] }, new Date(at(0)).toISOString(), new Date(at(60)).toISOString())
    expect(r.minutes).toMatchObject({ unknown: 15, running: 45 })
  })
})

describe('extractSeries — common MCP history shapes', () => {
  it('reads flat, wrapped and per-node results', () => {
    expect(extractSeries({ result: [{ value: 1, timestamp: '2026-12-18T06:00:00Z', status: 'Good' }] })).toEqual([{ t: T0, v: 1, q: 'Good' }])
    const perNode = [{ nodeId: 'a', values: [{ t: '2026-12-18T06:01:00Z', v: 2, q: 'Good' }] }, { nodeId: 'b', values: [{ t: '2026-12-18T06:02:00Z', v: 3, q: 'Bad' }] }]
    expect(extractSeries(perNode, 'b')).toEqual([{ t: T0 + 2 * M, v: 3, q: 'Bad' }])
    expect(extractSeries({ data: { points: [{ sourceTimestamp: T0 / 1000, Value: 'RUN', statusCode: { name: 'Good' } }] } })).toEqual([{ t: T0, v: 'RUN', q: 'Good' }])
    expect(extractSeries({ nothing: true })).toEqual([])
    // InfluxDB 3 MCP: { rows: [{ time: "2026-12-18T06:00:00", value }] } — zone-less times are UTC
    expect(extractSeries({ ok: true, rows: [{ time: '2026-12-18T06:00:00', value: 0 }, { time: '2026-12-18T06:01:00.5', value: 9 }] })).toEqual([{ t: T0, v: 0, q: undefined }, { t: T0 + M + 500, v: 9, q: undefined }])
  })
})
