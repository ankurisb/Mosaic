import { describe, it, expect } from 'vitest'
import { clusterGraph, CLUSTER_AT, EXPAND_MAX } from './graph-cluster'

const n = (id: string, kind = 'asset') => ({ id, source_type: 'mcp', source_id: 'MX', kind, natural_key: id, label: id, props: {} as Record<string, unknown>, status: 'active' })
const e = (src: string, dst: string, type = 'contains', status = 'verified') => ({ id: `${type}|${src}|${dst}`, src, dst, type, provenance: 'data', confidence: null, status, evidence: '' })

describe('asset map clustering (Maximo-sized sources)', () => {
  const src = n('SRC', 'source')
  const assets = Array.from({ length: 20000 }, (_, i) => n(`A${String(i).padStart(5, '0')}`))
  const other = n('IG:Robot_5754')
  const edges = [...assets.map(a => e('SRC', a.id)), e('A05754', 'IG:Robot_5754', 'same_as', 'pending'), e('A00007', 'X', 'same_as', 'rejected')]
  it('20,000 children become the linked ones plus one "N more" node; rejected links do not keep a node', () => {
    const t0 = Date.now()
    const g = clusterGraph([src, other, ...assets], edges, new Set(), null)
    expect(Date.now() - t0).toBeLessThan(1500)
    const ids = new Set(g.nodes.map(x => x.id))
    expect(ids.has('A05754')).toBe(true); expect(ids.has('A00007')).toBe(false)
    const c = g.nodes.find(x => x.id === 'cluster:SRC')!
    expect(c.props.count).toBe(19999); expect(c.label).toBe('19,999 more')
    expect(g.nodes.length).toBe(4)
    expect(g.edges.some(x => x.src === 'A05754' && x.dst === 'IG:Robot_5754')).toBe(true)
  })
  it('the selected asset is always on the map; expanding shows the first 200 and keeps the rest counted', () => {
    const g = clusterGraph([src, other, ...assets], edges, new Set(['SRC']), 'A19999')
    expect(g.nodes.some(x => x.id === 'A19999')).toBe(true)
    expect(g.nodes.find(x => x.id === 'cluster:SRC')!.props.count).toBe(20000 - 2 - EXPAND_MAX)
    expect(g.nodes.filter(x => x.kind === 'asset').length).toBe(EXPAND_MAX + 2 + 1)
  })
  it('small graphs are untouched', () => {
    const small = Array.from({ length: CLUSTER_AT }, (_, i) => n(`S${i}`))
    const g = clusterGraph([src, ...small], small.map(a => e('SRC', a.id)), new Set(), null)
    expect(g.nodes.length).toBe(CLUSTER_AT + 1)
  })
})
