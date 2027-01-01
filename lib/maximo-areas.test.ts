// Maximo beyond the maintenance core: discovery from the server, field definitions, purchasing, labour, safety,
// downtime, service desk, health, refusals as on the real IBM MAS 9 trial, and people-data rules.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-ignore plain ES modules
import { makeTools, maximoError } from '../tools/maximo-connector/maximo-core.mjs'
// @ts-ignore
import { startSim, makeData } from '../tools/maximo-connector/sim/maximo-sim.mjs'
import { runMaximoChecks } from './maximo-check'

type Row = Record<string, any>
const DATA = makeData({ wo: 20000, assets: 2000, locations: 200, pms: 200, srs: 1000, items: 400 }) as Row
const NOW = DATA.now as number
let sim: { port: number; key: string; close: () => Promise<void> }
let base = ''
const get = async (rel: string, params: Record<string, unknown> = {}) => {
  const u = new URL(rel, base)
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, String(v))
  const r = await fetch(u, { headers: { apikey: sim.key, Accept: 'application/json' } })
  const body = await r.text()
  if (r.status !== 200) throw new Error(maximoError(r.status, body, rel))   // as the connector process does
  return JSON.parse(body)
}
const tools = (extra: Row = {}) => makeTools({ get, now: () => NOW, ...extra }) as { call: (n: string, a?: Row) => Promise<any> }
const ctl = (body: Row) => fetch(`http://127.0.0.1:${sim.port}/__sim`, { method: 'POST', body: JSON.stringify(body) })
const deep = (o: unknown): string => JSON.stringify(o)
const PRIVATE = /primaryemail|primaryphone|birthdate|pcardnum|procurementcardnum|bankaccount|banknum|checknum|addressline1|"phone"|"email"|voicephone|reportedphone|reportedemail|affectedemail|payrate|4111 1111|5500 0000/

beforeAll(async () => { sim = await startSim({ data: DATA }); base = `http://127.0.0.1:${sim.port}/maximo/api/` })
afterAll(async () => { await sim?.close() })

describe('Maximo areas: discovery and field definitions', () => {
  it('lists every area the server offers, never security or admin objects', async () => {
    const r = await tools().call('list_objects', {})
    expect(r.source).toMatch(/apimeta/)
    for (const [area, os] of [['purchasing', 'mxapipo'], ['purchasing', 'mxapivendor'], ['labour', 'mxapilabor'], ['labour', 'mxapiperson'], ['safety', 'mxapihazard'], ['servicedesk', 'mxapiincident'], ['assets', 'mxapiassetstatus'], ['finance', 'mxapigltxn'], ['health', 'mxapiahhistory'], ['kpi', 'mxapikpihistory'], ['documents', 'mxapidocinfo'], ['condition', 'mxapiinspresult']])
      expect(r.areas[area]?.object_structures, `${area} ${os}`).toContain(os)
    expect(deep(r)).not.toMatch(/mxapiperuser|mxapiapikey|mxapiautoscript|mxapiuser"/)
  })
  it('describes an object from Maximo itself, with child lists; people objects without personal fields', async () => {
    const po = await tools().call('describe_object', { object: 'purchase orders' })
    expect(po.object_structure).toBe('mxapipo')
    expect(po.fields.map((f: Row) => f.name)).toEqual(expect.arrayContaining(['ponum', 'status', 'vendor', 'requireddate', 'totalcost']))
    expect(po.children.map((c: Row) => c.name)).toContain('poline')
    const p = await tools().call('describe_object', { object: 'mxapiperson' })
    expect(p.fields.map((f: Row) => f.name)).toEqual(expect.arrayContaining(['personid', 'displayname']))
    expect(deep(p)).not.toMatch(/primaryemail|birthdate|pcardnum|addressline1|"phone"/)
  })
  it('never reads security objects, even asked by their real names', async () => {
    for (const os of ['mxapiperuser', 'mxapiapikey', 'mxapiautoscript'])
      await expect(tools().call('query_records', { object: os })).rejects.toThrow(/never read|not readable/)
  })
  it('older Maximo without apimeta keeps the built-in list', async () => {
    await ctl({ fault: { no_apimeta: true } })
    try {
      const r = await tools().call('list_objects', {})
      expect(r.source).toMatch(/built-in/)
      await expect(tools().call('query_records', { object: 'mxapipo' })).rejects.toThrow(/not readable/)
      expect((await tools().call('count_records', { object: 'workorders' })).total).toBe(DATA.mxapiwodetail.length)
    } finally { await ctl({ reset: true }) }
  })
})

describe('Maximo areas: data and privacy', () => {
  it('reads purchase orders by plain names and filters, and opens one by key_field', async () => {
    const open = DATA.mxapipo.filter((p: Row) => ['WAPPR', 'APPR', 'INPRG'].includes(p.status))
    const c = await tools().call('count_records', { object: 'purchase orders', filters: { status: ['WAPPR', 'APPR', 'INPRG'] } })
    expect(c.total).toBe(open.length)
    const g = await tools().call('get_record', { object: 'po', key: open[0].ponum, key_field: 'ponum' })
    expect(g.found).toBe(true); expect(g.record.poline[0].itemnum).toBe(open[0].poline[0].itemnum)
  })
  it('people, vendors, invoices and incidents never carry contact details, card or bank numbers', async () => {
    const t = tools()
    for (const [object, extra] of [['people', {}], ['vendors', {}], ['invoices', {}], ['incidents', {}], ['labor', {}]] as Array<[string, Row]>) {
      const r = await t.call('query_records', { object, limit: 20, ...extra })
      expect(r.rows.length, object).toBeGreaterThan(0)
      expect(deep(r), object).not.toMatch(PRIVATE)
    }
    const v = await t.call('get_record', { object: 'vendor', key: 'ACME', key_field: 'company' })
    expect(v.record.name).toBe('Acme Industrial Supply'); expect(deep(v)).not.toMatch(PRIVATE)
  })
  it('people data off: labour and person objects are refused, labour hours show codes only', async () => {
    const t = tools({ allowPeople: false })
    await expect(t.call('query_records', { object: 'people' })).rejects.toThrow(/people data is off/)
    const l = await t.call('list_objects', {})
    expect(deep(l)).not.toMatch(/mxapiperson|mxapilabor"/)
    const s = await t.call('labour_summary', { siteid: 'BEDFORD' })
    expect(s.by_person.every((p: Row) => p.name === undefined)).toBe(true)
  })
})

describe('Maximo areas: dedicated tools match the data', () => {
  it('purchasing_status: open, late, by vendor, and what is on order for one work order', async () => {
    const OPEN = ['WAPPR', 'APPR', 'INPRG', 'HOLD', 'REVISE', 'PNDREV']
    const nowIso = new Date(NOW).toISOString()
    const open = DATA.mxapipo.filter((p: Row) => OPEN.includes(p.status))
    const late = open.filter((p: Row) => p.receipts !== 'COMPLETE' && p.requireddate < nowIso)
    const r = await tools().call('purchasing_status', {})
    expect(r.purchase_orders).toBe(open.length); expect(r.late).toBe(late.length); expect(r.complete).toBe(true)
    const one = open[0]
    const w = await tools().call('purchasing_status', { wonum: one.poline[0].refwo, include_closed: true })
    expect(w.orders.map((p: Row) => p.ponum)).toContain(one.ponum)
    const waiting = DATA.mxapipr.filter((p: Row) => p.status === 'WAPPR' || (p.status === 'APPR' && !p.prline.some((l: Row) => l.ponum)))
    expect(r.requisitions_waiting.count).toBe(waiting.length)
  })
  it('labour_summary: hours by person and craft equal the LABTRANS on the work orders', async () => {
    const start = new Date(NOW - 30 * 864e5).toISOString()
    const ws = DATA.mxapiwodetail.filter((w: Row) => w.actfinish && Date.parse(w.actfinish) >= Date.parse(start) && Date.parse(w.actfinish) <= NOW)
    const total = ws.flatMap((w: Row) => w.labtrans || []).reduce((x: number, l: Row) => x + l.regularhrs + (l.premiumpayhours || 0), 0)
    const r = await tools().call('labour_summary', {})
    expect(r.hours).toBeCloseTo(total, 1)
    expect(r.by_person[0].name).toBeTruthy()
    expect(deep(r)).not.toMatch(PRIVATE)
  })
  it('safety_for_work: hazards, precautions and tag-outs on a work order; says when none', async () => {
    const w = DATA.mxapiwodetail.find((x: Row) => x.wosafetylink?.some((l: Row) => l.tagoutid))
    const r = await tools().call('safety_for_work', { wonum: w.wonum, siteid: w.siteid })
    expect(r.hazards[0].hazardid).toBe(w.wosafetylink[0].hazardid)
    expect(r.hazards[0].precaution.length).toBeGreaterThan(0)
    expect(r.lock_out_tag_out).toEqual([`TAG-${w.wonum}`])
    const none = DATA.mxapiwodetail.find((x: Row) => !x.wosafetylink)
    expect((await tools().call('safety_for_work', { wonum: none.wonum, siteid: none.siteid })).none_recorded).toMatch(/no hazards/)
  })
  it('asset_downtime: events and hours from asset status history', async () => {
    const st = DATA.mxapiassetstatus.find((s: Row) => s.isrunning === false && Date.parse(s.changedate) > NOW - 80 * 864e5)
    const list = DATA.mxapiassetstatus.filter((s: Row) => s.assetnum === st.assetnum && s.siteid === st.siteid && Date.parse(s.changedate) >= NOW - 90 * 864e5 && Date.parse(s.changedate) <= NOW)
      .sort((a: Row, b: Row) => a.changedate.localeCompare(b.changedate))
    let h = 0, down: Row | null = null
    for (const s of list) { if (!s.isrunning) { down ||= s } else if (down) { h += (Date.parse(s.changedate) - Date.parse(down.changedate)) / 3.6e6; down = null } }
    if (down) h += (NOW - Date.parse(down.changedate)) / 3.6e6
    const r = await tools().call('asset_downtime', { assetnum: st.assetnum, siteid: st.siteid })
    expect(r.downtime_hours).toBeCloseTo(h, 1)
    expect(r.availability_pct).toBeLessThan(100)
  })
  it('service desk, health, KPIs, GL and documents answer by plain names', async () => {
    const t = tools()
    expect((await t.call('count_records', { object: 'incidents' })).total).toBe(DATA.mxapiincident.length)
    expect((await t.call('count_records', { object: 'problems' })).total).toBe(DATA.mxapiproblem.length)
    expect((await t.call('count_records', { object: 'asset scores', filters: { risk: { gte: 50 } } })).total).toBe(DATA.mxapiaioassetscore.filter((x: Row) => x.risk >= 50).length)
    expect((await t.call('query_records', { object: 'kpis' })).rows.length).toBe(DATA.mxapikpimain.length)
    expect((await t.call('count_records', { object: 'gl transactions', filters: { transtype: 'LABOR' } })).total).toBe(DATA.mxapigltxn.filter((g: Row) => g.transtype === 'LABOR').length)
    expect((await t.call('count_records', { object: 'attachments' })).total).toBe(DATA.mxapidocinfo.length)
  })
})

describe('Maximo areas: refusals exactly as the IBM trial gives them', () => {
  it('no organisation, no site, count only and not authorised each say what to change', async () => {
    await ctl({ fault: { no_org: true, no_site: true, count_only: ['mxapiincident'], not_authorised: ['mxapiassetstatus'] } })
    try {
      const t = tools()
      await expect(t.call('query_records', { object: 'vendors' })).rejects.toThrow(/BMXAA9887E[\s\S]*organisation/)
      await expect(t.call('purchasing_status', {})).rejects.toThrow(/BMXAA9886E[\s\S]*site/)
      await expect(t.call('asset_downtime', { siteid: 'BEDFORD' })).rejects.toThrow(/BMXAA9301E[\s\S]*Object Structures/)
      const c = await t.call('count_records', { object: 'incidents', group_by: 'status' })
      expect(c.total).toBe(DATA.mxapiincident.length)
      await expect(t.call('query_records', { object: 'incidents' })).rejects.toThrow(/BMXAA0024E[\s\S]*count/)
    } finally { await ctl({ reset: true }) }
  })
  it('setup check: coverage by area, with each refusal and the fix', async () => {
    await ctl({ fault: { no_org: true, count_only: ['mxapiincident', 'mxapisr', 'mxapiproblem'] } })
    try {
      const r = await runMaximoChecks({ MAXIMO_URL: `http://127.0.0.1:${sim.port}/maximo`, MAXIMO_APIKEY: sim.key, MAXIMO_ALLOW_HTTP: '1' })
      const cov = r.steps.find(s => s.id === 'coverage')!
      expect(cov.status).toBe('warn')
      expect(r.coverage!.purchasing.access).toBe('read')        // POs readable; vendors refused at org level
      expect(r.coverage!.purchasing.objects.mxapivendor).toMatch(/no organisation access/)
      expect(r.coverage!.safety.access).toBe('no_org')
      expect(r.coverage!.servicedesk.access).toBe('count')
      expect(r.coverage!.work.access).toBe('read')
      expect(cov.fix).toMatch(/BMXAA9887E[\s\S]*BMXAA0024E/)
    } finally { await ctl({ reset: true }) }
  })
  it('count-only object where Maximo also refuses distinct: total kept, breakdown explained (IBM trial)', async () => {
    await ctl({ fault: { count_only: ['mxapiaioassetscore'], no_distinct: ['mxapiaioassetscore'] } })
    try {
      const r = await tools().call('count_records', { object: 'asset scores', group_by: 'status' })
      expect(r.total).toBe(DATA.mxapiaioassetscore.length)
      expect(r.complete).toBe(false)
      expect(r.reason).toMatch(/may not read[\s\S]*distinct status/)
    } finally { await ctl({ reset: true }) }
  })
})

describe('Maximo areas: a site\'s own (custom) object structures', () => {
  it('lists custom types by the application that secures them; hides IBM integration duplicates unless asked', async () => {
    const r = await tools().call('list_objects', {})
    expect(r.custom).toEqual(expect.arrayContaining([expect.objectContaining({ object_structure: 'ugxpumpcheck', area: 'work', secured_by_application: 'WOTRACK' })]))
    expect(r.areas.work.object_structures).toContain('ugxpumpcheck')
    expect(deep(r)).not.toMatch(/ugxsecrets|mxwodetail"/)
    expect(r.integration_hidden).toBeGreaterThan(0)
    const all = await tools().call('list_objects', { include_integration: true })
    expect(all.areas.work.object_structures).toContain('mxwodetail')
  })
  it('reads and describes a custom type; counts match', async () => {
    const t = tools()
    const d = await t.call('describe_object', { object: 'ugxpumpcheck' })
    expect(d).toMatchObject({ kind: 'custom', area: 'work', secured_by_application: 'WOTRACK' })
    expect(d.fields.map((f: Row) => f.name)).toEqual(expect.arrayContaining(['wonum', 'bearingtemp', 'result']))
    const c = await t.call('count_records', { object: 'ugxpumpcheck', filters: { result: 'FAIL' } })
    expect(c.total).toBe(DATA.ugxpumpcheck.filter((x: Row) => x.result === 'FAIL').length)
  })
  it('a custom type secured by a people application is people data: contact fields removed, refused when people data is off', async () => {
    const r = await tools().call('query_records', { object: 'zzcontractor', limit: 20 })
    expect(r.rows.length).toBe(12)
    expect(deep(r)).not.toMatch(/email|mobilephone|homeaddress|@example|555 07/)
    await expect(tools({ allowPeople: false }).call('query_records', { object: 'zzcontractor' })).rejects.toThrow(/not readable/)
  })
  it('a custom type secured by a security application is never read', async () => {
    await expect(tools().call('query_records', { object: 'ugxsecrets' })).rejects.toThrow(/not readable|never read/)
  })
  it('source_summary lists the areas this Maximo holds, for Mosaic\'s source description', async () => {
    const r = await tools().call('source_summary', {})
    expect(r.holds.map((h: Row) => h.area)).toEqual(expect.arrayContaining(['work', 'purchasing', 'labour', 'safety', 'health']))
    expect(r.holds.find((h: Row) => h.area === 'health').label).toMatch(/predicted risk/)
  })
})


describe('Maximo security recipe (least privilege) from the coverage check', () => {
  it('names the sites, organisation and applications to grant, from Maximo\'s own securing applications', async () => {
    await ctl({ fault: { no_org: true, no_site: true, count_only: ['mxapiincident', 'mxapisr', 'mxapiproblem'], not_authorised: ['mxapiassetstatus'] } })
    try {
      const { maximoReportMarkdown } = await import('./maximo-check')
      const r = await runMaximoChecks({ MAXIMO_URL: `http://127.0.0.1:${sim.port}/maximo`, MAXIMO_APIKEY: sim.key, MAXIMO_ALLOW_HTTP: '1', MAXIMO_SITES: 'BEDFORD,NASHUA' })
      const rec = r.security_recipe!
      expect(rec.needed).toBe(true)
      expect(rec.sites).toBe('BEDFORD, NASHUA')
      expect(rec.organisation).toBe(true)
      const apps = rec.read_applications.map(a => a.application)
      expect(apps).toEqual(expect.arrayContaining(['MXAPIINCIDENT', 'MXAPIPO', 'MXAPIVENDOR', 'MXAPIHAZARD']))
      expect(rec.object_structures).toEqual(['MXAPIASSETSTATUS'])
      expect(rec.text).toMatch(/Writes are off: grant no Insert/)
      expect(rec.text).toMatch(/Never grant: Users and Security Groups; API Keys/)
      const step = r.steps.find(s => s.id === 'security_recipe')!
      expect(step.status).toBe('warn'); expect(step.fix!.split('\n').length).toBeGreaterThan(4)
      const md = maximoReportMarkdown(r)
      expect(md).toMatch(/## For the Maximo administrator[\s\S]*- Security Groups → the connection's group → Sites: authorise BEDFORD, NASHUA/)
      expect(md).toMatch(/## Coverage by area/)
    } finally { await ctl({ reset: true }) }
  })
  it('full access: nothing to add, still says keep it read-only; writes and people settings change the advice', async () => {
    const r = await runMaximoChecks({ MAXIMO_URL: `http://127.0.0.1:${sim.port}/maximo`, MAXIMO_APIKEY: sim.key, MAXIMO_ALLOW_HTTP: '1', MAXIMO_ALLOW_WRITE: '1', MAXIMO_ALLOW_PEOPLE: '0' })
    expect(r.security_recipe!.needed).toBe(false)
    expect(r.steps.find(s => s.id === 'security_recipe')!.status).toBe('pass')
    expect(r.security_recipe!.text).toMatch(/Insert and Save on Work Order Tracking and Service Requests only; no Delete/)
    expect(r.security_recipe!.text).toMatch(/People data is off/)
  })
})

describe('Maximo list_assets (cross-system asset links)', () => {
  it('pages every live asset exactly once, in a stable order, with assetnum@site keys', async () => {
    const live = DATA.mxapiasset.filter((a: Row) => a.status !== 'DECOMMISSIONED')
    const seen = new Set<string>(); let page = 1, more = true
    while (more) {
      const r = await tools().call('list_assets', { page, limit: 700 })
      for (const a of r.assets) { expect(seen.has(a.key)).toBe(false); seen.add(a.key); expect(a.key).toBe(`${a.aliases[0]}@${a.site}`) }
      more = r.more; page++
      expect(page).toBeLessThan(20)
    }
    expect(seen.size).toBe(live.length)
  })
  it('filters by site and can include decommissioned assets', async () => {
    const site = DATA.mxapiasset[0].siteid
    const r = await tools().call('list_assets', { siteid: site, limit: 1000, include_decommissioned: true })
    expect(r.assets.every((a: Row) => a.site === site)).toBe(true)
    expect(r.assets.length).toBe(Math.min(1000, DATA.mxapiasset.filter((a: Row) => a.siteid === site).length))
  })
  it('caps a page at 1,000 and never returns personal fields', async () => {
    const r = await tools().call('list_assets', { limit: 50000 })
    expect(r.assets.length).toBeLessThanOrEqual(1000)
    expect(deep(r)).not.toMatch(PRIVATE)
  })
})
