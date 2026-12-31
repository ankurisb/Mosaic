// Record shapes: field names and value kinds only, never values. Used to compare the simulator with a real
// Maximo (a shape is safe to keep in the repository: it holds no customer data).
//   shapeOf(records)       → { field: 'string'|'number'|'boolean'|'null'|{ child: shape } }
//   diffShapes(real, sim)  → fields the real system has that the simulator lacks, and kind mismatches
//   neededFields(OS, childSel) → every field the connector reads, per object (from its own field lists)
export function kindOf(v) {
  if (v === null || v === undefined) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'object') return 'object'
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) return 'datetime'
  return typeof v
}
export function shapeOf(records) {
  const out = {}
  for (const r of records || []) for (const [k, v] of Object.entries(r || {})) {
    if (k.startsWith('_') || k === 'href' || k.endsWith('_collectionref') || k === 'localref') continue
    if (Array.isArray(v) && !v.length) { if (!out[k]) out[k] = 'array'; continue }
    if (Array.isArray(v) && v.some(x => x && typeof x === 'object')) { const prev = out[k]?.child || {}; out[k] = { child: { ...prev, ...shapeOf(v) } }; continue }
    const kind = kindOf(v)
    if (!out[k] || out[k] === 'null') out[k] = kind
  }
  return out
}
export function diffShapes(real, sim, path = '') {
  const missing = [], mismatched = []
  for (const [k, rk] of Object.entries(real || {})) {
    const sk = sim?.[k], p = path ? `${path}.${k}` : k
    if (sk === undefined) { missing.push(p); continue }
    if (typeof rk === 'object' && rk?.child) {
      if (typeof sk !== 'object' || !sk.child) { mismatched.push(`${p}: child list in real, ${JSON.stringify(sk)} in sim`); continue }
      const d = diffShapes(rk.child, sk.child, p); missing.push(...d.missing); mismatched.push(...d.mismatched); continue
    }
    if (rk !== 'null' && sk !== 'null' && rk !== sk && !(rk === 'number' && sk === 'string')) mismatched.push(`${p}: ${rk} in real, ${sk} in sim`)
  }
  return { missing, mismatched }
}
// Fields named in the connector's own catalog and child selects, per object name.
export function neededFields(OS, childSel = {}) {
  const out = {}
  for (const [name, o] of Object.entries(OS)) {
    const top = String(o.fields || '').split(',').map(s => s.trim()).filter(Boolean)
    const kids = {}
    for (const m of String(childSel[name] || '').matchAll(/([a-z_]+)\{([^}]*)\}/g)) kids[m[1]] = m[2].split(',').map(s => s.trim()).filter(Boolean)
    out[name] = { os: o.os, top, kids }
  }
  return out
}
