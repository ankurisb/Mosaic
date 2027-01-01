// Cross-system asset links: Maximo assets and machines in other systems (Ignition/Kepware asset maps, FactoryOS)
// become graph nodes, same-as links are proposed by name, confirmed in the Asset Explorer, and chat treats a
// confirmed pair as one machine with data in both systems.
import { describe, it, expect, vi } from 'vitest'
import type { GraphNode } from './graph-model'
import { resolveIdentities, tokensOf, namesOf } from './graph-materialize'
import { resolveEntities, catalogNote } from './entity-resolve'

const node = (source_id: string, key: string, label: string, props: Record<string, unknown> = {}, source_type = 'mcp'): GraphNode =>
  ({ id: `${source_type}:${source_id}:asset:${key}`, source_type, source_id, kind: 'asset', natural_key: key, label, props, status: 'active' } as GraphNode)

describe('asset links: proposing same-as', () => {
  it('matches a Maximo asset to an Ignition machine by description, key or alias', () => {
    const mx = node('MX', '15754@BEDFORD', 'ROBOT 5754', { aliases: ['15754'] })
    const ig = node('IG', 'Robot_5754', 'Robot_5754')
    const fo = node('FOS', 'M-15754', 'M-15754', {}, 'api')
    const e = resolveIdentities([mx, ig, fo], new Set())
    const pair = (a: GraphNode, b: GraphNode) => e.find(x => (x.src === a.id && x.dst === b.id) || (x.src === b.id && x.dst === a.id))
    expect(pair(mx, ig)).toMatchObject({ type: 'same_as', status: 'pending', confidence: 1 })
    expect(pair(mx, fo)?.confidence).toBeGreaterThanOrEqual(0.7)          // "15754" inside "M-15754"
    expect(pair(mx, ig)!.evidence).toMatch(/ROBOT 5754|Robot_5754/)
  })
  it('never links two assets of the same source, or on a shared common word alone', () => {
    const a = node('MX', '1@BEDFORD', 'Centrifugal Pump'), b = node('MX', '2@BEDFORD', 'Centrifugal Pump')
    const pumps = Array.from({ length: 500 }, (_, i) => node('IG', `P${i}`, `Pump station`))
    const e = resolveIdentities([a, b, ...pumps], new Set())
    expect(e.some(x => x.src === a.id && x.dst === b.id)).toBe(false)
    expect(e.length).toBe(0)
  })
  it('skips pairs an administrator already decided', () => {
    const mx = node('MX', '15754@BEDFORD', 'ROBOT 5754'), ig = node('IG', 'Robot_5754', 'Robot_5754')
    const first = resolveIdentities([mx, ig], new Set())
    expect(resolveIdentities([mx, ig], new Set([first[0].id]))).toEqual([])
  })
  it('scales: 20,000 Maximo assets against 300 machines in well under the time of all pairs, finding each real pair', () => {
    const mx = Array.from({ length: 20000 }, (_, i) => node('MX', `${10000 + i}@BEDFORD`, `${['PUMP', 'ROBOT', 'PRESS', 'FAN'][i % 4]} ${i}`, { aliases: [String(10000 + i)] }))
    const ig = Array.from({ length: 300 }, (_, i) => node('IG', `${['Pump', 'Robot', 'Press', 'Fan'][(i * 7) % 4]}_${i * 7}`, `${['Pump', 'Robot', 'Press', 'Fan'][(i * 7) % 4]}_${i * 7}`))
    const t0 = Date.now()
    const e = resolveIdentities([...mx, ...ig], new Set())
    expect(Date.now() - t0).toBeLessThan(8000)
    const exact = e.filter(x => x.confidence === 1)
    expect(exact.length).toBe(300)
  })
  it('no junk links (seen on the lab graph): a UUID never contains an asset number; different numbers are different machines', async () => {
    const { matchScore } = await import('./graph-model')
    expect(matchScore('a11739bf-d31c-4425-aedd-91944076d3e9', '11739').score).toBe(0)
    expect(matchScore('CNC2', 'CNC 20').score).toBe(0)
    expect(matchScore('PUMP 101', 'PUMP 102').score).toBe(0)
    expect(matchScore('PUN-CNC-140', 'CNC 140').score).toBe(0.7)
    expect(matchScore('M-15754', '15754').score).toBe(0.7)
    expect(matchScore('Press_03', 'PRESS 3').score).toBeGreaterThanOrEqual(0.7)
    expect(matchScore('GM01000009P', 'GM01000009').score).toBe(0.85)
    const uuidRow = node('API', 'a11739bf-d31c-4425-aedd-91944076d3e9', 'GSB-26', {}, 'api')
    const mx = node('MX', '11739@BEDFORD', 'HVAC 16739', { aliases: ['11739'] })
    expect(resolveIdentities([uuidRow, mx], new Set())).toEqual([])
  })
  it('tokens split words from numbers and drop short noise', () => {
    expect(tokensOf('ROBOT5754-A')).toEqual(['robot', '5754', '=robot5754a'])
    expect(namesOf(node('MX', 'k', 'L', { aliases: ['A1', 'B2'] }))).toEqual(['L', 'k', 'A1', 'B2'])
  })
})

describe('asset links: chat treats a confirmed pair as one machine', () => {
  const mx = node('MX', '15754@BEDFORD', 'ROBOT 5754', { system: 'Maximo', aliases: ['15754'] })
  const ig = node('IG', 'Robot 5754', 'Robot 5754', { system: 'Ignition' })
  const link = (a: GraphNode, b: GraphNode, status: string) => [{ ...a, props: { ...a.props, links: [{ id: b.id, status }] } }, { ...b, props: { ...b.props, links: [{ id: a.id, status }] } }]
  it('confirmed: one match with linked, no question to the user, and a note to join both systems', () => {
    const r = resolveEntities('why did Robot 5754 stop yesterday?', link(mx, ig, 'verified'))
    expect(r.ambiguous).toEqual([])
    expect(r.matches).toHaveLength(1)
    expect(r.matches[0].linked?.[0].source_id).toBeDefined()
    expect(catalogNote(r)).toMatch(/one physical asset known in several systems[\s\S]*join them by this link; do not ask which one/)
  })
  it('suggested only: still ambiguous (a person has not confirmed it)', () => {
    const r = resolveEntities('why did Robot 5754 stop?', link(mx, ig, 'pending'))
    expect(r.ambiguous).toHaveLength(1)
  })
  it('one system named, a suggested link elsewhere: match with possible_links, flagged unconfirmed', () => {
    const [m2, i2] = link(node('MX', '20001@NASHUA', 'BOILER 77', { system: 'Maximo' }), node('IG', 'Boiler_77', 'Boiler_77', { system: 'Ignition' }), 'pending')
    const r = resolveEntities('show BOILER 77 work orders', [m2, i2])
    expect(r.matches[0].possible_links?.[0].label).toBe('Boiler_77')
    expect(catalogNote(r)).toMatch(/suggested link, not confirmed/)
    expect(catalogNote(r)).toMatch(/record key there is "20001@NASHUA" \(identifier@site\)/)
  })
  it('a description shared by several assets in one source is not a name; a number-only alias is never matched in text', () => {
    const a = node('MX', '1@BEDFORD', 'Centrifugal Pump', { aliases: ['10001'] }), b = node('MX', '2@BEDFORD', 'Centrifugal Pump', { aliases: ['10002'] })
    expect(resolveEntities('how is the Centrifugal Pump doing?', [a, b]).matches).toEqual([])
    expect(resolveEntities('assets with over 10001 hours', [a, b]).matches).toEqual([])
    expect(resolveEntities('asset 1@BEDFORD', [a, b]).matches).toHaveLength(1)
  })
})

describe('asset links: MCP sources in the graph build', () => {
  it('reads list_assets page by page when allowed, adds asset-map machines, and skips a source that has not allowed it', async () => {
    vi.resetModules()
    const calls: Array<{ id: string; page: number }> = []
    vi.doMock('./db', () => ({ getDb: () => Object.assign(async () => [{ id: 'MX', label: 'Maximo' }, { id: 'IG', label: 'Ignition' }, { id: 'NO', label: 'Not allowed' }], {}), nowExpr: () => 'now' }))
    vi.doMock('./mcp-gateway', () => ({
      refreshTools: async (id: string) => ({ snapshot: id === 'IG' ? {} : { list_assets: {} }, policy: id === 'MX' ? { list_assets: 'allow' } : { list_assets: 'confirm' } }),
      // As the real gateway: a big result without { raw: true } comes back as a preview only.
      callMcpTool: async (id: string, _t: string, a: { page: number }, _c: unknown, internal?: { raw?: boolean }) => { calls.push({ id, page: a.page }); if (!internal?.raw) return { preview: 'first rows only', spilled: true }; return { result: { assets: a.page <= 2 ? Array.from({ length: a.page === 1 ? 1000 : 3 }, (_, i) => ({ key: `${a.page}-${i}@S`, label: `A ${a.page}-${i}`, aliases: [`${a.page}-${i}`], site: 'S' })) : [], more: a.page === 1 } } },
    }))
    vi.doMock('./mcp-oee', () => ({ getAssetMaps: async (id: string) => id === 'IG' ? [{ name: 'Robot_5754' }, { name: 'Press_3' }] : [] }))
    const { adaptMcpSources } = await import('./graph-materialize')
    const out = await adaptMcpSources()
    const mx = out.find(o => o.id === 'MX')!, ig = out.find(o => o.id === 'IG')!
    expect(mx.out.nodes.filter(n => n.kind === 'asset')).toHaveLength(1003)
    expect(calls.filter(c => c.id === 'MX').map(c => c.page)).toEqual([1, 2])
    expect(calls.some(c => c.id === 'NO')).toBe(false)
    expect(ig.out.nodes.filter(n => n.kind === 'asset').map(n => n.label)).toEqual(['Robot_5754', 'Press_3'])
    expect(out.find(o => o.id === 'NO')).toBeUndefined()
    expect(mx.out.nodes.find(n => n.natural_key === '1-0@S')!.props).toMatchObject({ aliases: ['1-0'], site: 'S', from: 'list_assets' })
    vi.doUnmock('./db'); vi.doUnmock('./mcp-gateway'); vi.doUnmock('./mcp-oee')
  })
})

describe('graph props survive the database round trip', () => {
  it('loadGraph keeps props whether the adapter returns them parsed (SQLite) or as text (Postgres)', async () => {
    vi.resetModules()
    const rows = [
      { id: 'a', source_type: 'mcp', source_id: 'MX', kind: 'asset', natural_key: '1@S', label: 'PUMP 1', props: { system: 'Maximo', aliases: ['1'] }, status: 'active' },
      { id: 'b', source_type: 'mcp', source_id: 'MX', kind: 'asset', natural_key: '2@S', label: 'PUMP 2', props: '{"system":"Maximo","aliases":["2"]}', status: 'active' },
    ]
    let call = 0
    vi.doMock('./db', () => ({ getDb: () => (async () => (call++ === 0 ? rows : [])) as unknown, nowExpr: () => 'now' }))
    const { loadGraph } = await import('./graph-model')
    const g = await loadGraph()
    expect(g.nodes.map(n => n.props.system)).toEqual(['Maximo', 'Maximo'])
    expect(g.nodes[0].props.aliases).toEqual(['1'])
    vi.doUnmock('./db')
  })
})
