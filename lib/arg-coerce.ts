// Forgiving tool arguments, driven by each tool's own JSON schema.
//
// Real chat (Maximo, 31 Dec 2026): the model asked get_record for object "workorder"; the tool only knew
// "workorders", refused four times, and the answer could not say why the work orders were cancelled.
// Models routinely send near-miss arguments: singular for plural, other letter case, "5" for 5, a single
// value where a list is wanted, siteId for siteid. This module repairs those against the schema, only when
// exactly one repair fits, and reports what it changed. It never invents a value and never drops one: an
// argument it cannot place unambiguously is sent as given, and the server decides.
//
// Used by every built-in tool (lib/tools.ts) and every MCP tool call (lib/mcp-gateway.ts), so a fix here
// applies to Maximo, Kepware, Litmus, OPC UA, Ignition, FactoryOS and any customer MCP server alike.

type Schema = {
  type?: string | string[]
  enum?: unknown[]
  properties?: Record<string, Schema>
  required?: string[]
  items?: Schema
}

export interface Correction { path: string; from: unknown; to: unknown; why: string }
export interface EnumMiss { path: string; value: string; allowed: string[]; suggestion?: string }
export interface Coerced {
  args: Record<string, unknown>
  corrections: Correction[]
  misses: EnumMiss[]
  missingRequired: string[]
}

const flat = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')

function variants(s: string): string[] {
  const f = flat(s)
  const out = new Set([f])
  if (f.endsWith('ies')) out.add(f.slice(0, -3) + 'y')
  if (f.endsWith('es')) out.add(f.slice(0, -2))
  if (f.endsWith('s')) out.add(f.slice(0, -1))
  if (f.endsWith('y')) out.add(f.slice(0, -1) + 'ies')
  out.add(f + 's'); out.add(f + 'es')
  return [...out]
}

export function editDistance(a: string, b: string): number {
  if (a === b) return 0
  const m = a.length, n = b.length
  let prev = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    const cur = [i]
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = cur
  }
  return prev[n]
}

// The one allowed value this string means, or null. Exact → letter case/punctuation → singular/plural.
export function matchEnum(value: string, allowed: string[]): string | null {
  if (allowed.includes(value)) return value
  const byFlat = allowed.filter(a => flat(a) === flat(value))
  if (byFlat.length === 1) return byFlat[0]
  const vs = variants(value)
  const byVar = allowed.filter(a => vs.includes(flat(a)))
  return byVar.length === 1 ? byVar[0] : null
}

// Closest allowed value for a "did you mean" hint (never applied automatically).
export function closest(value: string, allowed: string[]): string | undefined {
  const f = flat(value)
  if (!f) return undefined
  let best: { a: string; d: number } | null = null
  for (const a of allowed) {
    const fa = flat(a)
    const d = fa.startsWith(f) || f.startsWith(fa) ? 1 : editDistance(f, fa)
    if (!best || d < best.d) best = { a, d }
  }
  return best && best.d <= Math.max(2, Math.floor(f.length / 3)) ? best.a : undefined
}

const typesOf = (s: Schema): string[] => Array.isArray(s.type) ? s.type : s.type ? [s.type] : []

function coerceValue(v: unknown, s: Schema | undefined, path: string, out: Coerced): unknown {
  if (!s || typeof s !== 'object' || v === undefined || v === null) return v
  const t = typesOf(s)
  if (Array.isArray(s.enum) && s.enum.length && typeof v === 'string') {
    const allowed = s.enum.filter((x): x is string => typeof x === 'string')
    if (allowed.length === s.enum.length && !allowed.includes(v)) {
      const m = matchEnum(v, allowed)
      if (m) { out.corrections.push({ path, from: v, to: m, why: 'allowed value' }); return m }
      out.misses.push({ path, value: v, allowed, suggestion: closest(v, allowed) })
      return v
    }
  }
  if (t.includes('array') && !Array.isArray(v) && !t.includes(typeof v)) {
    out.corrections.push({ path, from: v, to: [v], why: 'single value given for a list' })
    v = [v]
  }
  if (Array.isArray(v)) return s.items ? v.map((x, i) => coerceValue(x, s.items, `${path}[${i}]`, out)) : v
  if ((t.includes('number') || t.includes('integer')) && !t.includes('string') && typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) {
    const n = Number(v)
    if (!t.includes('integer') || t.includes('number') || Number.isInteger(n)) { out.corrections.push({ path, from: v, to: n, why: 'number given as text' }); return n }
  }
  if (t.includes('boolean') && !t.includes('string') && typeof v === 'string' && /^(true|false|yes|no)$/i.test(v.trim())) {
    const b = /^(true|yes)$/i.test(v.trim()); out.corrections.push({ path, from: v, to: b, why: 'true/false given as text' }); return b
  }
  if (t.length && t.every(x => x === 'string') && (typeof v === 'number' || typeof v === 'boolean')) {
    out.corrections.push({ path, from: v, to: String(v), why: 'value given as number' }); return String(v)
  }
  if (typeof v === 'object' && !Array.isArray(v) && s.properties) return coerceObject(v as Record<string, unknown>, s, path, out)
  return v
}

function coerceObject(obj: Record<string, unknown>, s: Schema, path: string, out: Coerced): Record<string, unknown> {
  const props = s.properties || {}
  const names = Object.keys(props)
  const res: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    let key = k
    if (names.length && !(k in props)) {
      const hits = names.filter(n => flat(n) === flat(k))
      if (hits.length === 1 && !(hits[0] in obj)) { key = hits[0]; out.corrections.push({ path: path ? `${path}.${k}` : k, from: k, to: key, why: 'argument name' }) }
    }
    res[key] = coerceValue(v, props[key], path ? `${path}.${key}` : key, out)
  }
  if (!path) for (const r of s.required || []) if (res[r] === undefined || res[r] === null || res[r] === '') out.missingRequired.push(r)
  return res
}

export function coerceArgs(schema: unknown, args: Record<string, unknown> | undefined | null): Coerced {
  const out: Coerced = { args: (args && typeof args === 'object' ? args : {}) as Record<string, unknown>, corrections: [], misses: [], missingRequired: [] }
  const s = schema as Schema | undefined
  if (!s || typeof s !== 'object' || !s.properties) return out
  try { out.args = coerceObject(out.args, s, '', out) } catch { /* a schema we can't read: send as given */ }
  return out
}

// One line for the model and the audit: what was reinterpreted, and how to ask next time.
export function correctionNote(c: Correction[]): string | undefined {
  if (!c.length) return undefined
  return `Arguments interpreted: ${c.slice(0, 6).map(x => `${x.path} ${JSON.stringify(x.from)} → ${JSON.stringify(x.to)}`).join('; ')}. Use these forms next time.`
}

// Text to add to a refused call so the next attempt is right.
export function usageHint(r: Pick<Coerced, 'misses' | 'missingRequired'>): string {
  const parts: string[] = []
  for (const m of r.misses.slice(0, 4)) parts.push(`${m.path} must be one of: ${m.allowed.slice(0, 25).join(', ')}${m.suggestion ? ` (did you mean "${m.suggestion}"?)` : ''}`)
  if (r.missingRequired.length) parts.push(`missing required argument(s): ${r.missingRequired.join(', ')}`)
  return parts.join('; ')
}
