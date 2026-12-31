// Simulator fidelity: every field the Maximo connector reads must exist in the simulator's records, with the
// child lists get_record asks for. When a real Maximo shape has been captured (tools/maximo-connector/
// shape-capture.mjs, field names only), the simulator is also compared with it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
// @ts-ignore
import { OS, CHILD_SELECT } from '../tools/maximo-connector/maximo-core.mjs'
// @ts-ignore
import { shapeOf, diffShapes, neededFields } from '../tools/maximo-connector/shape.mjs'
// @ts-ignore
import { startSim, makeData } from '../tools/maximo-connector/sim/maximo-sim.mjs'

type Shape = Record<string, string | { child: Shape }>
let sim: { port: number; key: string; close: () => Promise<void> }
const shapes: Record<string, Shape> = {}

beforeAll(async () => {
  sim = await startSim({ data: makeData({ wo: 4000, assets: 400, locations: 40, pms: 60, srs: 300, items: 80 }) })
  for (const [name, o] of Object.entries(OS as Record<string, { os: string }>)) {
    const u = new URL(`http://127.0.0.1:${sim.port}/maximo/api/os/${o.os}`)
    u.searchParams.set('oslc.select', `*${(CHILD_SELECT as Record<string, string>)[name] || ''}`)
    u.searchParams.set('oslc.pageSize', '200'); u.searchParams.set('lean', '1')
    const j = await (await fetch(u, { headers: { apikey: sim.key } })).json()
    shapes[name] = shapeOf(j.member) as Shape
  }
})
afterAll(async () => { await sim?.close() })

describe('Maximo simulator fidelity', () => {
  it('has every field the connector reads, and every child list get_record asks for', () => {
    const need = neededFields(OS, CHILD_SELECT) as Record<string, { top: string[]; kids: Record<string, string[]> }>
    const gaps: string[] = []
    for (const [name, n] of Object.entries(need)) {
      const s = shapes[name] || {}
      for (const f of n.top) if (!(f in s)) gaps.push(`${name}.${f}`)
      for (const [kid, fs_] of Object.entries(n.kids)) {
        const k = s[kid]
        if (!k) { gaps.push(`${name}.${kid}{} absent`); continue }
        if (typeof k !== 'object') { gaps.push(`${name}.${kid}{} always empty`); continue }
        for (const f of fs_) if (!(f in k.child)) gaps.push(`${name}.${kid}.${f}`)
      }
    }
    expect(gaps).toEqual([])
  })
  const real = path.join(__dirname, 'test-fixtures', 'maximo-real-shape.json')
  it.skipIf(!fs.existsSync(real))('matches the captured shape of a real Maximo (fields the connector reads)', () => {
    const r = JSON.parse(fs.readFileSync(real, 'utf8')) as Record<string, Shape>
    const need = neededFields(OS, CHILD_SELECT) as Record<string, { top: string[] }>
    const out: string[] = []
    for (const [name, rs] of Object.entries(r).filter(([k]) => !k.startsWith('_'))) {
      const wanted = Object.fromEntries(Object.entries(rs).filter(([k]) => need[name]?.top.includes(k) || typeof rs[k] === 'object'))
      const d = diffShapes(wanted, shapes[name] || {})
      out.push(...d.missing.map((m: string) => `${name}: ${m} missing in sim`), ...d.mismatched.map((m: string) => `${name}: ${m}`))
    }
    expect(out).toEqual([])
  })
})
