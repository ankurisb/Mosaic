// Template report engine, on synthetic data shaped like a legacy FactoryOS
// backend (invented plant, lines, machines and numbers; no customer data).
import { describe, it, expect } from 'vitest'
import { walk, rowsFrom, requestPath, readExpr, fill } from './mapping'
import { applyRule, resolveOptions, reportDate, addDays } from './template'
import { renderBarChart, niceMax } from './svg-chart'
import { untracedNumbers } from './commentary'
import { renderTemplateReport, TEMPLATES, MAPPINGS } from './index'

// runtime-report row: [tenant, company, plant, division, line, station, date, good(7), ng, pass, fail, qty(11), cycle_s(12), downtime_s(13), prod_dt, setup_s(15), avail(16), util, quality, oee(19)]
const rt = (good: number, cycle: number, down: number, setup: number, avail = 80, oee = 70) =>
  ['T', 'Co', 'Plant', 'Div', 'L', 'M', 'D', good, 0, good, 0, good, cycle, down, 0, setup, avail, 100, 100, oee]
const dt = (reason: string, secs: number) => ({ [reason]: ['T', 'Co', 'Plant', 'Div', 'L', 'M', 'D', 'S', reason, secs, 0] })

const D = '2030-05-10', P = '2030-05-09'
const site: Record<string, unknown> = {
  [`/api/monitoring/get-daily-summary/?date=${D}`]: { lines: [{ id: 'la', name: 'Line A' }, { id: 'lb', name: 'Line B' }], summaries: { results: [] } },
  [`/api/monitoring/get-daily-summary/?date=${D}&line_id=la`]: { summaries: { results: [
    { asset_id: 'm2', asset_name: 'Press 2', line_serial: 2 }, { asset_id: 'm1', asset_name: 'Press 1', line_serial: 1 }] } },
  [`/api/monitoring/get-daily-summary/?date=${D}&line_id=lb`]: { summaries: { results: [{ asset_id: 'm3', asset_name: 'Lathe 1', line_serial: 1 }] } },
  [`/api/reporting/runtime-report/m1/date/${D}/`]: { All: rt(100, 36000, 7200, 3600), 'Shift 1': rt(60, 18000, 3600, 1800), 'Break 1': rt(5, 900, 0, 0), 'Shift 2': rt(35, 17100, 3600, 1800) },
  [`/api/reporting/runtime-report/m2/date/${D}/`]: { All: rt(90, 30000, 10800, 1800), 'Shift 1': rt(50, 15000, 5400, 900), 'Break 1': rt(0, 0, 0, 0), 'Shift 2': rt(40, 15000, 5400, 900) },
  [`/api/reporting/runtime-report/m3/date/${D}/`]: { All: rt(0, 0, 84600, 0, 0, 0), 'Shift 1': rt(0, 0, 43200, 0, 0, 0), 'Shift 2': rt(0, 0, 41400, 0, 0, 0) },
  [`/api/reporting/runtime-report/m2/date/${P}/`]: { All: rt(80, 1, 1, 1) },
  [`/api/reporting/runtime-report/m3/date/${P}/`]: { All: rt(5, 1, 1, 1) },
  [`/api/reporting/downtime-report/m1/date/${D}/`]: { 'Shift 1': [dt('Tool change', 1800), dt('No operator', 1800)], 'Break 1': [], 'Shift 2': [dt('Breakdown', 3600)] },
  [`/api/reporting/downtime-report/m2/date/${D}/`]: { 'Shift 1': [dt('Breakdown', 3600), dt('Tool change', 1800)], 'Shift 2': [dt('Unlabelled', 5400)] },
  [`/api/reporting/downtime-report/m3/date/${D}/`]: { 'Shift 1': [dt('Unlabelled', 43200)], 'Shift 2': [dt('Unlabelled', 41400)] },
}
const calls: string[] = []
const fetchJson = async (p: string) => { calls.push(p); if (!(p in site)) throw new Error(`404 ${p}`); return site[p] }

describe('mapping interpreter', () => {
  it('fills placeholders, refusing missing values', () => {
    expect(fill('/x/{id}/', { id: 'a b' })).toBe('/x/a%20b/')
    expect(() => fill('/x/{id}/', {})).toThrow(/Missing value/)
  })
  it('reads dotted and indexed expressions', () => {
    expect(readExpr({ a: [{ b: 5 }] }, 'a[0].b')).toBe(5)
    expect(readExpr([1, 2, 3], '[2]')).toBe(3)
  })
  it('walks keys, indexes and paths into rows, in response order', () => {
    const items = walk({ s1: [{ r1: 1 }, { r2: 2 }], s2: [{ r3: 3 }] }, ['key:period', 'index:seq', 'key:reason'])
    expect(items.map(i => i.captures)).toEqual([
      { period: 's1', seq: 0, reason: 'r1' }, { period: 's1', seq: 1, reason: 'r2' }, { period: 's2', seq: 0, reason: 'r3' }])
  })
  it('builds the request path with query from the mapping', () => {
    expect(requestPath(MAPPINGS['factoryos-v1'].datasets.machines, { date: D, line_id: 'la' })).toBe(`/api/monitoring/get-daily-summary/?date=${D}&line_id=la`)
  })
  it('sorts machines by line order', () => {
    const rows = rowsFrom(site[`/api/monitoring/get-daily-summary/?date=${D}&line_id=la`], MAPPINGS['factoryos-v1'].datasets.machines)
    expect(rows.map(r => r.machine)).toEqual(['Press 1', 'Press 2'])
  })
})

describe('template helpers', () => {
  it('computes yesterday in the tenant time zone', () => {
    // 20:00 UTC on 10 May is already 11 May in India → report date 10 May.
    expect(reportDate(TEMPLATES['daily-performance-summary'], new Date('2030-05-10T20:00:00Z'), 'Asia/Kolkata')).toBe('2030-05-10')
    expect(reportDate(TEMPLATES['daily-performance-summary'], new Date('2030-05-10T20:00:00Z'), 'Europe/London')).toBe('2030-05-09')
    expect(addDays('2030-03-01', -1)).toBe('2030-02-28')
  })
  it('validates options against the template choices', () => {
    expect(resolveOptions(TEMPLATES['daily-performance-summary']).downtime_rule).toBe('all')
    expect(() => resolveOptions(TEMPLATES['daily-performance-summary'], { downtime_rule: 'bogus' })).toThrow(/must be one of/)
  })
  it('legacy rule keeps only the last reason per machine and period', () => {
    const rows = [
      { machine: 'A', period: 'S1', reason: 'x' }, { machine: 'A', period: 'S1', reason: 'y' },
      { machine: 'A', period: 'S2', reason: 'z' }, { machine: 'B', period: 'S1', reason: 'w' }]
    expect(applyRule(rows, 'legacy_last_per_period').map(r => r.reason)).toEqual(['y', 'z', 'w'])
    expect(applyRule(rows, 'all')).toHaveLength(4)
  })
})

describe('svg chart', () => {
  it('draws stacked bars with labels and a legend, escaping text', () => {
    const svg = renderBarChart({ kind: 'bar', title: 'T', width: 'half', orientation: 'vertical', stacked: true, categories: ['A<1>', 'B'], series: [{ name: 'S1', values: [10, 20] }, { name: 'S2', values: [5, 0] }], decimals: 0 })
    expect(svg).toContain('<svg')
    expect(svg).toContain('A&lt;1&gt;')
    expect(svg).toContain('>15<')       // stack total
    expect(svg).toContain('S2')
  })
  it('says so when there is nothing to draw', () => {
    expect(renderBarChart({ kind: 'bar', title: 'T', width: 'half', orientation: 'vertical', stacked: true, categories: ['A'], series: [{ name: 'S', values: [0] }], decimals: 0 })).toMatch(/No data/)
  })
  it('picks tidy axis maxima', () => { expect(niceMax(73)).toBe(80); expect(niceMax(25.4)).toBe(30); expect(niceMax(21)).toBe(25); expect(niceMax(0)).toBe(1) })
})

describe('renderTemplateReport (daily performance summary)', () => {
  it('repeats per line, uses line order, last machine for output, previous day', async () => {
    const out = await renderTemplateReport({ template: 'daily-performance-summary', mapping: 'factoryos-v1', fetchJson, timeZone: 'Asia/Kolkata', date: D })
    expect(out.models.map(m => m.line)).toEqual(['Line A', 'Line B'])
    const kpi = out.models[0].sections[0] as { kind: string; value: number; previous: number; machine: string }
    expect(kpi).toMatchObject({ kind: 'kpi', value: 90, previous: 80, machine: 'Press 2' })
    const prod = out.models[0].sections[1] as { categories: string[]; series: { name: string; values: number[] }[] }
    expect(prod.categories).toEqual(['Press 1', 'Press 2'])
    expect(prod.series.map(s => s.name)).toEqual(['Shift 1', 'Break 1', 'Shift 2'])     // whole-day row excluded
    expect(prod.series[0].values).toEqual([60, 50])
    const split = out.models[0].sections[3] as { series: { name: string; values: number[] }[] }
    expect(split.series.map(s => s.values)).toEqual([[10, 30000 / 3600], [2, 3], [1, 0.5]])
    expect(out.html).toContain('Line A Machine Wise Production')
    expect(out.html).not.toContain('Downtime reconciliation')   // only with the legacy rule
  })
  it('all-reasons downtime reconciles with the 24 h split', async () => {
    const out = await renderTemplateReport({ template: 'daily-performance-summary', mapping: 'factoryos-v1', fetchJson, timeZone: 'Asia/Kolkata', date: D })
    for (const r of out.recon) expect(Math.abs(r.all_reasons_h - r.total_h)).toBeLessThan(1e-9)
    expect(out.recon[0].hidden_h).toBe(0)
  })
  it('legacy rule under-counts, and the reconciliation table says by how much', async () => {
    const out = await renderTemplateReport({ template: 'daily-performance-summary', mapping: 'factoryos-v1', fetchJson, timeZone: 'Asia/Kolkata', date: D, options: { downtime_rule: 'legacy_last_per_period' } })
    const a = out.recon[0]
    // Press 1: S1 keeps "No operator" 0.5 h (drops Tool change 0.5 h), S2 Breakdown 1 h; Press 2: S1 keeps Tool change 0.5 h (drops Breakdown 1 h), S2 Unlabelled 1.5 h
    expect(a.chart_h).toBeCloseTo(3.5, 9)
    expect(a.hidden_h).toBeCloseTo(1.5, 9)
    const dtChart = out.models[0].sections[2] as { categories: string[]; series: { name: string; values: number[] }[] }
    expect(dtChart.categories).not.toContain('Tool change'.toUpperCase())
    expect(out.html).toContain('Downtime reconciliation')
    expect(out.facts.lines[0].downtime_not_in_legacy_chart_h).toBe(1.5)
  })
  it('adds grounded commentary and flags numbers it cannot trace', async () => {
    let prompt = ''
    const out = await renderTemplateReport({
      template: 'daily-performance-summary', mapping: 'factoryos-v1', fetchJson, timeZone: 'Asia/Kolkata', date: D,
      generate: async (p) => { prompt = p; return 'Line A made 90 parts, up 10 from 80. Press 2 lost 3 hours.\n\nLine B was down all day (23.5 h). Output rose 42 percent.' },
    })
    expect(prompt).toContain('FACTS:')
    expect(out.commentary!.untraced).toEqual(['42'])
    expect(out.html).toContain('could not be traced')
  })
  it('makes one call per endpoint per scope (shared responses are cached)', async () => {
    calls.length = 0
    await renderTemplateReport({ template: 'daily-performance-summary', mapping: 'factoryos-v1', fetchJson, timeZone: 'Asia/Kolkata', date: D })
    expect(new Set(calls).size).toBe(calls.length)
    expect(calls.length).toBe(1 + 1 + 2 + 3 + 3 + 2)    // shift calendar, lines, machines×2 lines, runtime×3, downtime×3, previous day×2
  })
})

describe('untracedNumbers', () => {
  const facts = { date: D, previous_date: P, plant_output_note: '', legacy_rule_in_use: false, lines: [{ line: 'Cell 2', output: 667, output_previous_day: 650, output_change: 17, output_change_pct: 2.6, downtime_h: 11.46, downtime_by_reason_h: [], machines: [{ machine: 'OP20-2', good: 667, downtime_h: 1.71, cycle_h: 14.95, setup_h: 6.83, availability_pct: 63.6, oee_pct: 63.6 }] }] }
  it('accepts numbers written at lower precision and ignores names, dates and list markers', () => {
    expect(untracedNumbers(`On ${D}, Cell 2 made 667 (+17, 2.6%). OP20-2 lost 1.7 h; downtime 11.5 h. 1) Fix it.`, facts)).toEqual([])
  })
  it('flags numbers that are not in the facts', () => {
    expect(untracedNumbers('Cell 2 lost 14.2 hours to job changes.', facts)).toEqual(['14.2'])
  })
})

describe('untracedNumbers: dates in words', () => {
  const facts = { date: '2030-05-10', previous_date: '2030-05-09', plant_output_note: '', legacy_rule_in_use: false, lines: [] }
  it('ignores day numbers in written dates', () => {
    expect(untracedNumbers('Overall, 26 December: output rose. On December 26, 2026 and 3rd Jan it fell.', facts)).toEqual([])
  })
})

import { orderByClock } from './template'
import { nextPagePath, loadDataset } from './mapping'

describe('shift periods in time order', () => {
  const ref = [
    { period: 'S2', start: '19:00:00', is_shift: true }, { period: 'Shift Change 1', start: '07:00:00', is_shift: false },
    { period: 'Dinner', start: '21:00:00', is_shift: false }, { period: 'S1', start: '07:00:00', is_shift: true },
    { period: 'Tea Break', start: '10:00:00', is_shift: false }, { period: 'Lunch', start: '12:30:00', is_shift: false },
    { period: 'Tea Break 3', start: '01:00:00', is_shift: false },
  ]
  it('orders by start within the plant day, wrapping past midnight; shifts before same-time breaks', () => {
    expect(orderByClock(['Tea Break 3', 'Dinner', 'S1', 'Shift Change 1', 'S2', 'Lunch', 'Tea Break', 'Unknown'], ref, 'period', 'start'))
      .toEqual(['S1', 'Shift Change 1', 'Tea Break', 'Lunch', 'S2', 'Dinner', 'Tea Break 3', 'Unknown'])
  })
  it('keeps the given order without a calendar', () => {
    expect(orderByClock(['b', 'a'], [], 'period', 'start')).toEqual(['b', 'a'])
  })
})

describe('pagination', () => {
  it('applies the next link query to the dataset path (proxy-safe)', () => {
    expect(nextPagePath('/api/settings/shifts/', 'https://host/settings/shifts/?page=2')).toBe('/api/settings/shifts/?page=2')
    expect(nextPagePath('/api/x/?date=1', 'https://h/x/?date=1&page=3')).toBe('/api/x/?date=1&page=3')
    expect(nextPagePath('/api/x/', null)).toBeNull()
  })
  it('follows pages and concatenates items', async () => {
    const pages: Record<string, unknown> = {
      '/api/settings/shifts/': { next: 'https://h/settings/shifts/?page=2', results: [{ shift_name: 'A', start_time: '07:00', is_shift: true }] },
      '/api/settings/shifts/?page=2': { next: null, results: [{ shift_name: 'B', start_time: '12:00', is_shift: false }] },
    }
    const rows = await loadDataset(MAPPINGS['factoryos-v1'], 'shift_periods', {}, async p => pages[p], new Map())
    expect(rows.map(r => r.period)).toEqual(['A', 'B'])
  })
  it('follows nested pages: machines on a line come four per page (GPP, 10 machines)', async () => {
    const base = '/api/monitoring/get-daily-summary/?date=2026-12-27&line_id=L1'
    const page = (names: string[], next: string | null) => ({ lines: [{ id: 'L1', name: 'Balancer Shaft' }], summaries: { count: 10, next, results: names.map(n => ({ asset_id: `id-${n}`, asset_name: n, line_serial: 1 })) } })
    const pages: Record<string, unknown> = {
      [base]: page(['VM-92', 'L1625', 'L1630', 'L1609'], 'https://h/monitoring/get-daily-summary/?date=2026-12-27&line_id=L1&page=2'),
      [base + '&page=2']: page(['L1631', 'VM-91', 'VM-73', 'CL2554'], 'https://h/monitoring/get-daily-summary/?date=2026-12-27&line_id=L1&page=3'),
      [base + '&page=3']: page(['CL2559', 'QC-1'], null),
    }
    const rows = await loadDataset(MAPPINGS['factoryos-v1'], 'machines', { date: '2026-12-27', line_id: 'L1' }, async p => pages[p], new Map())
    expect(rows.map(r => r.machine)).toEqual(['VM-92', 'L1625', 'L1630', 'L1609', 'L1631', 'VM-91', 'VM-73', 'CL2554', 'CL2559', 'QC-1'])
  })
})

describe('axis ticks', () => {
  const labels = (svg: string) => [...svg.matchAll(/text-anchor="end">([\d.,]+)<\/text>/g)].map(m => m[1])
  it('never repeats a tick label for small values', () => {
    const svg = renderBarChart({ kind: 'bar', title: 'T', width: 'half', orientation: 'vertical', stacked: true, categories: ['A', 'B'], series: [{ name: 'S', values: [0.11, 0.17] }], decimals: 2 })
    const l = labels(svg)
    expect(l.length).toBe(6)
    expect(new Set(l).size).toBe(6)
  })
  it('uses whole numbers for large values', () => {
    const svg = renderBarChart({ kind: 'bar', title: 'T', width: 'half', orientation: 'vertical', stacked: true, categories: ['A'], series: [{ name: 'S', values: [73] }], decimals: 0 })
    expect(labels(svg)).toEqual(['0', '16', '32', '48', '64', '80'])
  })
})

import { plantDayIncomplete, dayStartSeconds } from './template'

describe('incomplete plant day', () => {
  it('finds the day start from the shift calendar', () => {
    expect(dayStartSeconds([{ start: '19:00:00', is_shift: true }, { start: '07:00:00', is_shift: true }, { start: '01:00:00', is_shift: false }])).toBe(7 * 3600)
  })
  it('flags a run before the next day-start in the tenant time zone', () => {
    const at = (iso: string) => plantDayIncomplete('2026-12-27', new Date(iso), 'Asia/Kolkata', 7 * 3600)
    expect(at('2026-12-27T23:38:00Z')).toBe(true)     // 05:08 IST on the 28th: night shift still running
    expect(at('2026-12-28T03:15:00Z')).toBe(false)    // 08:45 IST on the 28th: scheduled run, day complete
    expect(at('2026-12-27T10:00:00Z')).toBe(true)     // same day
  })
  it('banners the report and tells the commentary', async () => {
    let prompt = ''
    const out = await renderTemplateReport({ template: 'daily-performance-summary', mapping: 'factoryos-v1', fetchJson, timeZone: 'Asia/Kolkata', date: D, now: new Date('2030-05-10T12:00:00Z'), generate: async p => { prompt = p; return 'Figures are incomplete.' } })
    expect(out.partial).toBe(true)
    expect(out.html).toContain('Incomplete day.')
    expect(prompt).toContain('generated before the plant day ended')
  })
  it('no banner for a finished day', async () => {
    const out = await renderTemplateReport({ template: 'daily-performance-summary', mapping: 'factoryos-v1', fetchJson, timeZone: 'Asia/Kolkata', date: D, now: new Date('2030-05-12T12:00:00Z') })
    expect(out.partial).toBe(false)
    expect(out.html).not.toContain('Incomplete day.')
  })
})
