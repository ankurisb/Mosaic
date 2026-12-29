// run_digest: resolves a Digest by name, enforces the chat's source scope, and returns the engine's figures unchanged.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const SEC = JSON.stringify([{ id: 'dps', type: 'template', template_id: 'daily-performance-summary', service_id: 'SVC1', backend: 'factoryos-v1', timezone: 'Asia/Kolkata', options: { downtime_rule: 'legacy_last_per_period', commentary: true } }])
let reports: Array<Record<string, unknown>> = []
const calls: Array<Record<string, unknown>> = []
vi.mock('./db', () => ({ getDb: () => async (strings: TemplateStringsArray, ...vals: unknown[]) => {
  const q = strings.join('?')
  if (q.includes('FROM report_templates')) return reports
  if (q.includes('FROM api_connections')) return vals[0] === 'SVC1' ? [{ id: 'CONN1' }] : []
  if (q.includes('FROM api_services')) return vals[0] === 'SVC1' ? [{ label: 'Acme Works', operations_json: { profile: 'factoryos-v1' } }] : []
  return []
} }))
vi.mock('./tools', () => ({ callServiceApi: async () => ({}) }))
vi.mock('./report-engine', () => ({
  TEMPLATES: { 'daily-performance-summary': {} },
  renderTemplateReport: async (inp: Record<string, unknown>) => {
    calls.push(inp)
    return { title: 't', date: inp.date || '2030-01-16', html: '', partial: false, calls: 33, recon: [],
      models: [{ line: 'Line A', sections: [
        { kind: 'kpi', title: 'Line A Output', value: 120, previous: 110, previousDate: '2030-01-14', machine: 'M4', width: 'full', date: '2030-01-15' },
        { kind: 'bar', title: 'Line A Machine Wise Production', categories: ['M1'], series: [{ name: 'Shift 1', values: [60] }, { name: 'Shift 2', values: [55] }], axisLabel: 'Production Count', width: 'half', orientation: 'horizontal', stacked: true, decimals: 0 },
      ] }],
      facts: { lines: [{ line: 'Line A', output: 120, output_previous_day: 110, downtime_h: 4.5, downtime_by_reason_h: [], machines: [{ machine: 'M1', good: 118, setup_h: 1.25 }] }] } }
  },
}))

describe('run_digest', () => {
  beforeEach(() => { reports = [{ id: 'R1', name: 'Acme Daily Performance Summary', sections: SEC }, { id: 'R2', name: 'Other Weekly', sections: '[]' }]; calls.length = 0 })
  it('lists runnable Digests when called with nothing', async () => {
    const { runDigestTool } = await import('./digest-tool')
    const r = await runDigestTool({}) as { digests: Array<{ name: string }> }
    expect(r.digests.map(d => d.name)).toEqual(['Acme Daily Performance Summary'])
  })
  it('runs a Digest by partial name for a date with its own options, commentary off, figures unchanged', async () => {
    const { runDigestTool } = await import('./digest-tool')
    const r = await runDigestTool({ digest: 'acme daily', date: '2030-01-15' }) as Record<string, unknown>
    expect(calls[0]).toMatchObject({ template: 'daily-performance-summary', mapping: 'factoryos-v1', date: '2030-01-15', options: { downtime_rule: 'legacy_last_per_period', commentary: false } })
    const lines = r.lines as Array<{ sections: Array<Record<string, unknown>> }>
    expect(lines[0].sections[0]).toMatchObject({ kind: 'kpi', value: 120, previous: 110 })
    expect(lines[0].sections[1]).toMatchObject({ kind: 'chart', categories: ['M1'], series: [{ name: 'Shift 1', values: [60] }, { name: 'Shift 2', values: [55] }] })
    expect(r.date).toBe('2030-01-15')
  })
  it('refuses a Digest whose source is outside the chat scope; allows it when one of its connections is pinned', async () => {
    const { runDigestTool } = await import('./digest-tool')
    expect(await runDigestTool({ digest: 'Acme' }, { allowedSources: ['OTHER'] })).toMatchObject({ blocked: true })
    expect(await runDigestTool({ digest: 'Acme' }, { allowedSources: ['CONN1'] })).toMatchObject({ via: 'digest_engine' })
  })
  it('rejects a bad date and an unknown Digest', async () => {
    const { runDigestTool } = await import('./digest-tool')
    expect(await runDigestTool({ digest: 'Acme', date: '15/01/2030' })).toMatchObject({ error: expect.stringMatching(/YYYY-MM-DD/) })
    expect(await runDigestTool({ digest: 'Nope' })).toMatchObject({ error: expect.stringMatching(/No Digest/) })
  })
})
