// Agent event triggers on MCP sources, against the real Maximo connector tools and simulator:
// "a new emergency work order appears" (new_items) and "open EM backlog above a limit" (threshold).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { evaluateEventCondition, decideNewItems, eventPrompt, parseSeen, MAX_SEEN, type EventCondition } from './agent-events'
import { makeTools } from '../tools/maximo-connector/maximo-core.mjs'
import { startSim, makeData } from '../tools/maximo-connector/sim/maximo-sim.mjs'

type Row = Record<string, any>
const DATA = makeData({ wo: 4000, assets: 300 }) as Row
let sim: any
let exec: (name: string, input: Record<string, unknown>) => Promise<unknown>
const calls: Row[] = []
beforeAll(async () => {
  sim = await startSim({ data: DATA })
  const base = `http://127.0.0.1:${sim.port}/maximo/api/`
  const get = async (rel: string, params: Record<string, unknown> = {}) => {
    const u = new URL(rel, base); for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, String(v))
    const r = await fetch(u, { headers: { apikey: sim.key, Accept: 'application/json' } }); const j = await r.json(); if (r.status !== 200) throw new Error(JSON.stringify(j)); return j
  }
  const tools = makeTools({ get, now: () => DATA.now }) as { call: (n: string, a: Row) => Promise<unknown> }
  // As the gateway answers query_mcp: { result, … } or { error }.
  exec = async (name, input) => {
    calls.push({ name, input })
    if (name !== 'query_mcp') throw new Error('unexpected tool ' + name)
    try { return { result: await tools.call(String(input.tool_name), (input.arguments || {}) as Row), via: 'mcp' } } catch (e) { return { error: String((e as Error).message) } }
  }
})
afterAll(async () => { await sim?.close() })

const NEW_EM: EventCondition = { source_type: 'mcp', source_id: 'MX', tool_name: 'search_records', mode: 'new_items', key_field: 'wonum',
  arguments: { object: 'workorders', filters: { worktype: 'EM', siteid: 'BEDFORD' }, order: '-reportdate', limit: 50 } }

describe('MCP event trigger: a new record appears', () => {
  it('baseline first (no run), then exactly the new emergency work order fires once, with the record in the prompt', async () => {
    let seen: string[] | null = null
    const ev0 = await evaluateEventCondition(NEW_EM, exec)
    expect(ev0.error).toBeUndefined()
    expect(ev0.keys!.length).toBeGreaterThan(5)
    const d0 = decideNewItems(ev0.keys, seen, { nowMs: DATA.now, lastAt: null, cooldownSec: 0 })
    expect(d0).toMatchObject({ fire: false, reason: 'baseline' }); seen = d0.nextSeen
    // Nothing changed: no run.
    const d1 = decideNewItems((await evaluateEventCondition(NEW_EM, exec)).keys, seen, { nowMs: DATA.now, lastAt: null, cooldownSec: 0 })
    expect(d1).toMatchObject({ fire: false, reason: 'nothing_new' })
    // A new EM work order is reported in Maximo.
    const t = DATA.mxapiwodetail[0]
    DATA.mxapiwodetail.push({ ...t, wonum: 'EM-NEW-1', worktype: 'EM', siteid: 'BEDFORD', status: 'WAPPR', description: 'Conveyor 3 gearbox seized', reportdate: new Date(DATA.now + 60000).toISOString(), workorderid: 99999001 })
    const ev2 = await evaluateEventCondition(NEW_EM, exec)
    const d2 = decideNewItems(ev2.keys, seen, { nowMs: DATA.now, lastAt: null, cooldownSec: 0 })
    expect(d2).toMatchObject({ fire: true, newKeys: ['EM-NEW-1'], reason: 'new_items' }); seen = d2.nextSeen
    const prompt = eventPrompt(NEW_EM, { newKeys: d2.newKeys, items: ev2.items, sourceLabel: 'Maximo' })
    expect(prompt).toMatch(/1 new record\(s\) appeared in Maximo \(search_records\): EM-NEW-1/)
    expect(prompt).toMatch(/Conveyor 3 gearbox seized/)
    // Seen now: a second check does not fire again.
    expect(decideNewItems((await evaluateEventCondition(NEW_EM, exec)).keys, seen, { nowMs: DATA.now, lastAt: null, cooldownSec: 0 }).fire).toBe(false)
  })
  it('an error or a dropped connection never fires and never loses the baseline', async () => {
    const seen = ['A', 'B']
    const bad = await evaluateEventCondition({ ...NEW_EM, arguments: { object: 'no_such_thing' } }, exec)
    expect(bad.error).toBeTruthy()
    expect(decideNewItems(bad.keys, seen, { error: bad.error, nowMs: 0, lastAt: null, cooldownSec: 0 })).toMatchObject({ fire: false, nextSeen: seen })
    expect(decideNewItems(undefined, null, { nowMs: 0, lastAt: null, cooldownSec: 0 })).toMatchObject({ fire: false, nextSeen: null })
  })
  it('a record that drops out of the window and comes back is not news; a cooldown holds new records back, never loses them', () => {
    const s1 = decideNewItems(['A', 'B', 'C'], null, { nowMs: 0, lastAt: null, cooldownSec: 0 }).nextSeen
    expect(decideNewItems(['B', 'C'], s1, { nowMs: 0, lastAt: null, cooldownSec: 0 }).fire).toBe(false)
    expect(decideNewItems(['A', 'B', 'C'], s1, { nowMs: 0, lastAt: null, cooldownSec: 0 }).fire).toBe(false)
    const cd = decideNewItems(['A', 'D'], s1, { nowMs: 60_000, lastAt: new Date(0).toISOString(), cooldownSec: 600 })
    expect(cd).toMatchObject({ fire: false, reason: 'cooldown' }); expect(cd.nextSeen).not.toContain('D')
    // After the cooldown the held record still starts a run.
    expect(decideNewItems(['A', 'D'], cd.nextSeen, { nowMs: 700_000, lastAt: new Date(0).toISOString(), cooldownSec: 600 })).toMatchObject({ fire: true, newKeys: ['D'] })
  })
  it('the stored seen list is read whether the database returns it parsed or as text (lab bug: re-baselined every minute)', () => {
    expect(parseSeen(['1', 2])).toEqual(['1', '2'])
    expect(parseSeen('["A","B"]')).toEqual(['A', 'B'])
    expect(parseSeen(null)).toBeNull(); expect(parseSeen('')).toBeNull(); expect(parseSeen('not json')).toBeNull()
  })
  it('the seen set is capped (a busy source cannot grow it without bound)', () => {
    const many = Array.from({ length: MAX_SEEN + 500 }, (_, i) => `K${i}`)
    expect(decideNewItems(many, null, { nowMs: 0, lastAt: null, cooldownSec: 0 }).nextSeen).toHaveLength(MAX_SEEN)
  })
  it('records without the key field are ignored; a wrong key field finds nothing', async () => {
    const ev = await evaluateEventCondition({ ...NEW_EM, key_field: 'no_such_field' }, exec)
    expect(ev.keys).toEqual([])
    expect(ev.rows).toBeGreaterThan(0)
  })
  it('a missing tool name or key field is an error, not a silent never-firing trigger', async () => {
    expect((await evaluateEventCondition({ ...NEW_EM, tool_name: '' }, exec)).error).toMatch(/tool_name/)
    expect((await evaluateEventCondition({ ...NEW_EM, key_field: '' }, exec)).error).toMatch(/key_field/)
  })
  it('a tool that needs approval is refused by the evaluator too', async () => {
    const ex = async () => ({ error: '"create_workorder" can change data on Maximo, so it needs an administrator\'s approval and has NOT run.', blocked: true, rule: 'needs_approval' })
    const r = await evaluateEventCondition({ ...NEW_EM, tool_name: 'create_workorder' }, ex)
    expect(r.error).toMatch(/approval/)
  })
})

describe('MCP event trigger: a value crosses a limit', () => {
  it('a field the result does not have never fires (the builder\'s check shows the real fields)', async () => {
    const r = await evaluateEventCondition({ source_type: 'mcp', source_id: 'MX', tool_name: 'count_records', field: 'count', op: '>', value: -1, arguments: { object: 'workorders' } }, exec)
    expect(r.met).toBe(false); expect(r.value).toBeNull()
    expect(Object.keys(r.items![0])).toContain('total')
  })
  it('count of open emergency work orders above a limit; the evaluation reads the count the connector returns', async () => {
    const cond: EventCondition = { source_type: 'mcp', source_id: 'MX', tool_name: 'count_records', mode: 'threshold', field: 'total', op: '>', value: 0,
      arguments: { object: 'workorders', filters: { worktype: 'EM', siteid: 'BEDFORD' } } }
    const truth = DATA.mxapiwodetail.filter((w: Row) => w.worktype === 'EM' && w.siteid === 'BEDFORD').length
    const r = await evaluateEventCondition(cond, exec)
    expect(r.error).toBeUndefined()
    expect(r.value).toBe(truth)
    expect(truth).toBeGreaterThan(0)
    expect(r.met).toBe(true)
    expect((await evaluateEventCondition({ ...cond, value: truth }, exec)).met).toBe(false)
    expect(eventPrompt(cond, { value: truth, sourceLabel: 'Maximo' })).toMatch(new RegExp(`total > 0 became true \\(value ${truth}\\)`))
  })
})
