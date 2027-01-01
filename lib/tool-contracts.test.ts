// Tool contract tests, generated from each tool's own schema.
//
// Real chat (Maximo, 31 Dec 2026): the model called get_record with object "workorder" and the tool only knew
// "workorders". Per-tool tests used the exact names and never caught it. These tests take every tool Mosaic
// exposes (built-in tools, the Maximo connector, and the recorded tool lists of the official OPC UA and
// Litmus MCP servers) and check, mechanically:
//   1. the schema is sound: every required argument is declared, enum values are unambiguous;
//   2. the near-misses models actually send (singular/plural, letter case, spaced words, numbers as text,
//      a single value for a list, the wrong case in an argument name) are repaired to the valid call;
//   3. a correct call is left exactly as it is;
//   4. for the Maximo connector, every object name variant reaches the right object in the simulator and an
//      impossible one fails as a usage error that says how to fix it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { coerceArgs, matchEnum } from './arg-coerce'
import { isUsageError } from './tool-breaker'
import { TOOLS as BUILTIN } from './tools'
// @ts-ignore: plain ES module
import { TOOLS as MX_TOOLS, makeTools } from '../tools/maximo-connector/maximo-core.mjs'
// @ts-ignore
import { WRITE_TOOLS as MX_WRITE } from '../tools/maximo-connector/maximo-write.mjs'
// @ts-ignore
import { startSim, makeData } from '../tools/maximo-connector/sim/maximo-sim.mjs'

type S = { type?: string | string[]; enum?: unknown[]; properties?: Record<string, S>; required?: string[]; items?: S }
type Tool = { set: string; name: string; schema: S; ours: boolean }

const fixture = (f: string) => JSON.parse(fs.readFileSync(path.join(__dirname, 'test-fixtures', f), 'utf8')) as Array<{ name: string; inputSchema?: S }>
const ALL: Tool[] = [
  ...BUILTIN.map(t => ({ set: 'built-in', name: t.name, schema: t.input_schema as S, ours: true })),
  ...(MX_TOOLS as Array<{ name: string; inputSchema: S }>).map(t => ({ set: 'maximo', name: t.name, schema: t.inputSchema, ours: true })),
  ...(MX_WRITE as Array<{ name: string; inputSchema: S }>).map(t => ({ set: 'maximo-write', name: t.name, schema: t.inputSchema, ours: true })),
  ...fixture('opcua-official-mcp-tools.json').filter(t => t.inputSchema).map(t => ({ set: 'opcua-official', name: t.name, schema: t.inputSchema!, ours: false })),
  ...fixture('litmus-official-mcp-tools.json').filter(t => t.inputSchema).map(t => ({ set: 'litmus-official', name: t.name, schema: t.inputSchema!, ours: false })),
]

const typesOf = (s: S) => Array.isArray(s.type) ? s.type : s.type ? [s.type] : []
// A valid value for a schema node (enum first, then by type). null = can't make one safely.
function sample(s: S | undefined): unknown {
  if (!s) return 'x'
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0]
  const t = typesOf(s)
  if (t.includes('string') || !t.length) return 'x'
  if (t.includes('integer') || t.includes('number')) return 7
  if (t.includes('boolean')) return true
  if (t.includes('array')) { const v = sample(s.items); return v === null ? [] : [v] }
  if (t.includes('object')) return s.properties ? sampleObj(s) : {}
  return null
}
function sampleObj(s: S): Record<string, unknown> {
  const o: Record<string, unknown> = {}
  for (const [k, p] of Object.entries(s.properties || {})) { const v = sample(p); if (v !== null) o[k] = v }
  return o
}
// Ways models misspell an allowed value.
function nearMisses(v: string): string[] {
  const out = new Set([v.toUpperCase(), v.toLowerCase(), v.replace(/_/g, ' '), v.replace(/[_ ]/g, '')])
  if (/s$/i.test(v) && v.length > 3) out.add(v.slice(0, -1))
  else if (/[a-z]$/i.test(v) && v.length > 2) out.add(v + 's')
  out.delete(v)
  return [...out]
}

describe('tool contracts: schemas', () => {
  it(`covers every tool (${ALL.length})`, () => {
    expect(ALL.length).toBeGreaterThan(40)
    for (const set of ['built-in', 'maximo', 'maximo-write', 'opcua-official', 'litmus-official']) expect(ALL.some(t => t.set === set)).toBe(true)
  })
  it('every required argument is declared', () => {
    const bad = ALL.filter(t => (t.schema.required || []).some(r => !(r in (t.schema.properties || {})))).map(t => `${t.set}/${t.name}`)
    expect(bad).toEqual([])
  })
  it('our enums are unambiguous: every near-miss of a value maps back to that value or to nothing', () => {
    const bad: string[] = []
    const walk = (t: Tool, s: S | undefined, p: string) => {
      if (!s) return
      if (Array.isArray(s.enum) && s.enum.every(x => typeof x === 'string')) {
        const allowed = s.enum as string[]
        for (const v of allowed) for (const m of nearMisses(v)) {
          const got = matchEnum(m, allowed)
          if (got !== null && got !== v && !allowed.includes(m)) bad.push(`${t.set}/${t.name}.${p}: "${m}" → "${got}", meant "${v}"`)
        }
      }
      for (const [k, c] of Object.entries(s.properties || {})) walk(t, c, p ? `${p}.${k}` : k)
      if (s.items) walk(t, s.items, `${p}[]`)
    }
    for (const t of ALL.filter(x => x.ours)) walk(t, t.schema, '')
    expect(bad).toEqual([])
  })
})

describe('tool contracts: argument repair', () => {
  for (const t of ALL) {
    const valid = sampleObj(t.schema)
    it(`${t.set}/${t.name}: a correct call is left as it is`, () => {
      const r = coerceArgs(t.schema, structuredClone(valid))
      expect(r.corrections).toEqual([])
      expect(r.args).toEqual(valid)
    })
    it(`${t.set}/${t.name}: near-miss calls are repaired to the correct call`, () => {
      const props = t.schema.properties || {}
      for (const [k, p] of Object.entries(props)) {
        const v = valid[k]
        if (v === undefined) continue
        const mutants: unknown[] = []
        if (typeof v === 'string' && Array.isArray(p.enum)) mutants.push(...nearMisses(v).filter(m => !(p.enum as unknown[]).includes(m) && matchEnum(m, p.enum as string[]) === v))
        if (typeof v === 'number') mutants.push(String(v))
        if (typeof v === 'boolean') mutants.push(String(v))
        if (Array.isArray(v) && v.length === 1 && typeof v[0] !== 'object') mutants.push(v[0])
        for (const m of mutants) {
          const r = coerceArgs(t.schema, { ...structuredClone(valid), [k]: m })
          expect(r.args, `${k}=${JSON.stringify(m)}`).toEqual(valid)
        }
        // Argument name in the wrong letter case, when that can't clash with another argument.
        const odd = k.toUpperCase() === k ? k.toLowerCase() : k.toUpperCase()
        if (odd !== k && !Object.keys(props).some(n => n.toLowerCase() === odd.toLowerCase() && n !== k)) {
          const bent: Record<string, unknown> = {}
          for (const [kk, vv] of Object.entries(structuredClone(valid))) bent[kk === k ? odd : kk] = vv
          expect(coerceArgs(t.schema, bent).args, `name ${odd}`).toEqual(valid)
        }
      }
    })
  }
})

describe('tool contracts: Maximo connector end to end (simulator)', () => {
  const DATA = makeData({ wo: 3000, assets: 400, locations: 40, pms: 40, srs: 200, items: 60 })
  let sim: { port: number; key: string; close: () => Promise<void> }
  let call: (n: string, a: Record<string, unknown>) => Promise<Record<string, unknown>>
  beforeAll(async () => {
    sim = await startSim({ data: DATA })
    const base = `http://127.0.0.1:${sim.port}/maximo/api/`
    const get = async (rel: string, params: Record<string, string> = {}) => {
      const u = new URL(rel, base); for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, String(v))
      const r = await fetch(u, { headers: { apikey: sim.key, Accept: 'application/json' } })
      const j = await r.json(); if (r.status !== 200) throw new Error(`HTTP ${r.status} ${JSON.stringify(j).slice(0, 200)}`); return j
    }
    const getFile = async (rel: string) => { const r = await fetch(new URL(rel, base), { headers: { apikey: sim.key } }); if (r.status !== 200) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`); return { buf: Buffer.from(await r.arrayBuffer()), mime: r.headers.get('content-type') || '' } }
    const tools = makeTools({ get, getFile, now: () => DATA.now })
    // As the gateway does it: repair against the schema, then call.
    call = async (n, a) => {
      const schema = (MX_TOOLS as Array<{ name: string; inputSchema: S }>).find(t => t.name === n)!.inputSchema
      try { return await tools.call(n, coerceArgs(schema, a).args) } catch (e) { return { error: (e as Error).message } }
    }
  })
  afterAll(async () => { await sim?.close() })

  const W = () => (DATA.mxapiwodetail as unknown as Array<Record<string, string>>).find(w => w.siteid === "BEDFORD")!
  const VARIANTS: Record<string, string[]> = {
    workorders: ['workorders', 'workorder', 'WorkOrder', 'work orders', 'WO', 'wos', 'mxapiwodetail'],
    assets: ['assets', 'asset', 'ASSET', 'mxapiasset'],
    srs: ['srs', 'sr', 'service request', 'servicerequests', 'ticket', 'mxapisr'],
    pms: ['pms', 'pm', 'preventive maintenance', 'mxapipm'],
    locations: ['locations', 'location', 'mxapioperloc'],
  }
  for (const [obj, names] of Object.entries(VARIANTS)) {
    it(`search, count and get_record accept every name for ${obj}`, async () => {
      const truth = await call('count_records', { object: obj, filters: { siteid: 'BEDFORD' } })
      expect(truth.error).toBeUndefined()
      for (const n of names) {
        const c = await call('count_records', { object: n, filters: { siteid: 'BEDFORD' } })
        expect(c.count ?? c.total, `count ${n}`).toBe(truth.count ?? truth.total)
        const s = await call('search_records', { object: n, filters: { siteid: 'BEDFORD' }, limit: 2 })
        expect(s.error, `search ${n}`).toBeUndefined()
      }
      if (obj === 'workorders') for (const n of names) {
        const g = await call('get_record', { object: n, key: W().wonum, siteid: 'BEDFORD' })
        expect(g.found, `get_record ${n}`).toBe(true)
      }
    })
  }
  it('every read tool runs with its generated sample arguments or fails as a usage error with a reason', async () => {
    for (const t of MX_TOOLS as Array<{ name: string; inputSchema: S }>) {
      const r = await call(t.name, { ...sampleObj(t.inputSchema), object: 'workorders', siteid: 'BEDFORD' })
      if (r.error) expect(isUsageError(String(r.error)) || /not found|no .* match/i.test(String(r.error)), `${t.name}: ${r.error}`).toBe(true)
    }
  })
  it('an impossible object fails as a usage error that names the allowed objects', async () => {
    const r = await call('get_record', { object: 'spaceships', key: '1' })
    expect(String(r.error)).toMatch(/workorders/)
    expect(isUsageError(String(r.error))).toBe(true)
    const q = await call('search_records', { object: 'spaceships' })
    expect(isUsageError(String(q.error))).toBe(true)
  })
})
