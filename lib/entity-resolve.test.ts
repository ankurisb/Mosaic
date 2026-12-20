import { describe, it, expect } from 'vitest'
import { resolveEntities, suggestEntities, catalogNote } from './entity-resolve'
import type { GraphNode, NodeKind } from './graph-model'

const node = (source_type: string, source_id: string, kind: NodeKind, label: string): GraphNode => ({
  id: `${source_type}:${source_id}:${kind}:${label}`, source_type, source_id, kind, natural_key: label, label, props: {}, status: 'active',
})
const NODES: GraphNode[] = [
  node('api', 'FOS', 'tenant', 'LMAT'),
  node('api', 'FOS', 'tenant', 'Acme Forge'),
  node('api', 'FOS', 'tenant', 'User'),        // stopword-like name — must not resolve from ordinary words
  node('prism', 'P1', 'sensor', 'VMC-101'),
  node('db', 'D1', 'asset', 'VMC'),
  node('db', 'D1', 'asset', 'PRESS-01'),
  node('prism', 'P1', 'asset', 'PRESS-01'),
  node('db', 'D1', 'source', 'Plant DB'),      // sources resolve by name too
]
const LABELS = new Map([['FOS', 'Dev FactoryOS'], ['P1', 'Prism'], ['D1', 'Plant DB']])

describe('resolveEntities', () => {
  it('prefers a dedicated source over same-named tenant rows in multi-tenant systems', () => {
    const N = [node('api', 'FOS', 'tenant', 'ECHJAY'), node('api', 'ASK', 'tenant', 'ECHJAY'), node('api', 'EJ', 'source', 'Echjay')]
    const r = resolveEntities('main downtime reasons at Echjay', N, new Map([['EJ', 'Echjay']]))
    expect(r.ambiguous).toEqual([])
    expect(r.matches[0]).toMatchObject({ kind: 'source', source_id: 'EJ' })
  })
  it('stays ambiguous when two tenants share a name and no dedicated source exists', () => {
    const N = [node('api', 'FOS', 'tenant', 'ECHJAY'), node('api', 'ASK', 'tenant', 'ECHJAY')]
    expect(resolveEntities('downtime at Echjay', N).ambiguous).toHaveLength(1)
  })
  it('resolves a named tenant to its single home source, case-insensitively', () => {
    const r = resolveEntities('get the asset details of lmat', NODES, LABELS)
    expect(r.matches).toHaveLength(1)
    expect(r.matches[0]).toMatchObject({ label: 'LMAT', kind: 'tenant', source_type: 'api', source_id: 'FOS' })
    expect(r.ambiguous).toEqual([])
  })
  it('matches whole words only', () => {
    expect(resolveEntities('LMATRIX report', NODES, LABELS).matches).toEqual([])
  })
  it('ignores stopword names like "user"', () => {
    expect(resolveEntities('which user created the latest tenant?', NODES, LABELS).matches).toEqual([])
  })
  it('prefers the longer surface over one it contains', () => {
    const r = resolveEntities('spindle temp on VMC-101', NODES, LABELS)
    expect(r.matches.map(m => m.label)).toEqual(['VMC-101'])
  })
  it('flags a name present in several sources as ambiguous', () => {
    const r = resolveEntities('downtime for PRESS-01', NODES, LABELS)
    expect(r.matches).toEqual([])
    expect(r.ambiguous).toHaveLength(1)
    expect(r.ambiguous[0].candidates).toHaveLength(2)
  })
  it('returns nothing for an unknown entity', () => {
    const r = resolveEntities('details of ZZZ-99', NODES, LABELS)
    expect(r).toEqual({ matches: [], ambiguous: [] })
  })
})

describe('suggestEntities', () => {
  it('offers closest names for a near miss', () => {
    const s = suggestEntities('LMAT2', NODES, LABELS)
    expect(s[0]?.label).toBe('LMAT')
  })
})

describe('catalogNote', () => {
  it('is empty when nothing resolved', () => {
    expect(catalogNote({ matches: [], ambiguous: [] })).toBe('')
  })
  it('pins a match to its source and tells the model to ask on ambiguity', () => {
    const note = catalogNote(resolveEntities('LMAT and PRESS-01', NODES, LABELS))
    expect(note).toContain('"LMAT" is a tenant in the source "Dev FactoryOS"')
    expect(note).toContain('do NOT query other systems')
    expect(note).toContain('ask_user')
  })
})

describe('MCP asset maps join the catalog (live Ignition finding)', () => {
  // A VMC-89 lived both as a line in an API tenant (FactoryOS) and as an Ignition machine behind an
  // MCP server. The catalog only knew the API one, so "downtime Pareto for VMC-89" went to FactoryOS.
  const ignition = { id: 'MCP1', label: 'Ignition (plant)', enabled: 1, asset_map: JSON.stringify([{ name: 'VMC-89' }, { name: 'PRESS-77' }]) }
  const off = { id: 'MCP2', label: 'Old OPC UA', enabled: 0, asset_map: JSON.stringify([{ name: 'LATHE-12' }]) }
  it('turns asset maps into asset nodes of the MCP connection, skipping disabled connections', async () => {
    const { mcpAssetNodesFrom } = await import('./entity-resolve')
    const labels = new Map<string, string>()
    const nodes = mcpAssetNodesFrom([ignition, off, { id: 'MCP3', label: 'x', asset_map: 'not json' }], labels)
    expect(nodes.map(n => [n.label, n.kind, n.source_type, n.source_id])).toEqual([['VMC-89', 'asset', 'mcp', 'MCP1'], ['PRESS-77', 'asset', 'mcp', 'MCP1']])
    expect(labels.get('MCP1')).toBe('Ignition (plant)')
  })
  it('a name in an API tenant AND an MCP historian is ambiguous (ask), one only in MCP is pinned to it', async () => {
    const { mcpAssetNodesFrom } = await import('./entity-resolve')
    const labels = new Map<string, string>([['SVC', 'ASK Automative']])
    const nodes = [node('api', 'SVC', 'line', 'VMC-89'), ...mcpAssetNodesFrom([ignition], labels)]
    const r = resolveEntities('Downtime Pareto for VMC-89 and PRESS-77 last month', nodes, labels)
    expect(r.ambiguous.map(a => a.label)).toEqual(['VMC-89'])
    expect(r.matches.map(m => [m.label, m.source_type])).toEqual([['PRESS-77', 'mcp']])
    const note = catalogNote(r)
    expect(note).toContain('compute_oee')
    expect(note).toContain('connection_id MCP1')
    expect(note).toMatch(/VMC-89" exists in several places/)
  })
})
