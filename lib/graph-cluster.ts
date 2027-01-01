// Readable asset maps at any size: a parent with more than CLUSTER_AT children shows only the children that matter
// (a cross-system link, the selection) plus one "N more" node; expanding shows the first EXPAND_MAX.
// Pure, so the Asset Explorer and tests share it.
type GNode = { id: string; source_type: string; source_id: string; kind: string; natural_key: string; label: string; props: Record<string, unknown>; status: string }
type GEdge = { id: string; src: string; dst: string; type: string; provenance: string; confidence: number | null; status: string; evidence: string }

export const CLUSTER_AT = 40, EXPAND_MAX = 200
/** Collapse parents with many children (see the component). Pure: the same input gives the same map. */
export function clusterGraph<N extends GNode, E extends GEdge>(nodes: N[], edges: E[], expanded: Set<string>, sel: string | null): { nodes: N[]; edges: E[] } {
  const kids = new Map<string, string[]>()
  for (const e of edges) if (e.type === 'contains') { const a = kids.get(e.src); if (a) a.push(e.dst); else kids.set(e.src, [e.dst]) }
  if (![...kids.values()].some(k => k.length > CLUSTER_AT)) return { nodes, edges }
  const keep = new Set<string>()
  for (const e of edges) if (e.type !== 'contains' && e.status !== 'rejected') { keep.add(e.src); keep.add(e.dst) }
  if (sel) keep.add(sel)
  const byId = new Map(nodes.map(n => [n.id, n]))
  const hidden = new Set<string>(), extraN: N[] = [], extraE: E[] = []
  for (const [pid, ch] of kids) {
    if (ch.length <= CLUSTER_AT) continue
    const rest = ch.filter(id => !keep.has(id)).sort((a, b) => String(byId.get(a)?.label).localeCompare(String(byId.get(b)?.label)))
    const shown = expanded.has(pid) ? rest.slice(0, EXPAND_MAX) : []
    const more = rest.slice(shown.length)
    for (const id of more) hidden.add(id)
    if (more.length) {
      const p = byId.get(pid)
      const cid = `cluster:${pid}`
      extraN.push({ id: cid, source_type: p?.source_type || '', source_id: p?.source_id || '', kind: 'other', natural_key: cid, label: `${more.length.toLocaleString()} more`, props: { cluster_of: pid, count: more.length }, status: 'active' } as unknown as N)
      extraE.push({ id: `contains|${pid}|${cid}`, src: pid, dst: cid, type: 'contains', provenance: 'data', confidence: null, status: 'verified', evidence: '' } as unknown as E)
    }
  }
  return { nodes: [...nodes.filter(n => !hidden.has(n.id)), ...extraN], edges: [...edges.filter(e => !hidden.has(e.src) && !hidden.has(e.dst)), ...extraE] }
}

