// lib/semantic-keys.ts
// The AI drafting a semantic model does not always echo keys the way the schema spells them:
// on SQL Server / Fabric it returned `dbo.fact_oee.oee`, `fact_oee.oee` and bare `oee` in the
// same draft. A key that doesn't match the schema is never used by chat, the graph or
// dashboards, so every draft key is mapped back to the schema's own spelling; keys that can't
// be mapped unambiguously are dropped rather than stored as junk.

interface DraftItem { object_type: string; object_key: string; role?: string | null; description?: string | null }

function tableOfKey(k: string): string { const i = k.lastIndexOf('.'); return i > 0 ? k.slice(0, i) : '' }

export function normalizeDraftKeys<T extends DraftItem>(items: T[], knownColumnKeys: Iterable<string>): { items: T[]; remapped: number; dropped: number } {
  const known = new Set(knownColumnKeys)
  if (!known.size) return { items, remapped: 0, dropped: 0 }
  const colVariants = new Map<string, Set<string>>()
  const tableVariants = new Map<string, Set<string>>()
  const add = (m: Map<string, Set<string>>, v: string, k: string) => { const lv = v.toLowerCase(); const s = m.get(lv) || new Set<string>(); s.add(k); m.set(lv, s) }
  for (const k of known) {
    const parts = k.split('.')
    for (let i = 0; i < parts.length; i++) add(colVariants, parts.slice(i).join('.'), k)   // dbo.t.c, t.c, c
    const t = tableOfKey(k)
    if (t) { const tp = t.split('.'); for (let i = 0; i < tp.length; i++) add(tableVariants, tp.slice(i).join('.'), t) }
  }
  let remapped = 0, dropped = 0
  const byKey = new Map<string, T>()
  for (const it of items) {
    const key = String(it.object_key || '').trim()
    const isCol = it.object_type === 'column'
    let target: string | null = null
    if (isCol ? known.has(key) : [...known].some(k => tableOfKey(k) === key)) target = key
    else {
      const hits = (isCol ? colVariants : tableVariants).get(key.toLowerCase())
      if (hits && hits.size === 1) { target = [...hits][0]; remapped++ }
    }
    if (!target) { dropped++; continue }
    const id = `${isCol ? 'c' : 't'}:${target}`
    const next = { ...it, object_key: target }
    const prev = byKey.get(id)
    // Keep the richer of two drafts for the same field: one with a role, then the longer description.
    if (!prev || (!prev.role && next.role) || (!!prev.role === !!next.role && String(next.description || '').length > String(prev.description || '').length)) byKey.set(id, next)
  }
  return { items: [...byKey.values()], remapped, dropped }
}
