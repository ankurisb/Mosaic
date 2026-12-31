// tools/maximo-connector/maximo-write.mjs — Maximo write tools for the Mosaic bridge. Off unless the connection
// sets MAXIMO_ALLOW_WRITE=1; Mosaic additionally holds every call for a person's approval (write tools are never
// auto-allowed). Rules enforced here, whatever the caller asks:
//   - no deletes: only POST (create) and POST + x-method-override: PATCH (update / changeStatus) are ever sent
//   - writes only in the connection's sites (MAXIMO_SITES), only to allowed object structures, never to DENY
//   - keys, site/org and href are never changed; status only through Maximo's changeStatus (its rules apply)
//   - an identical write within 10 minutes returns the first result instead of writing again (model retries)
//   - every write is followed by a read-back of the record, returned with what changed
// Sending is injected (send) so the rules are unit-tested against the simulator.
import crypto from 'node:crypto'
import { osFor, buildWhere } from './maximo-core.mjs'

const DENY = /user|apikey|apitoken|maxgroup|grouplist|security|esig|password|sysprop|maxprop|loginid|person$/i
const NAME = /^[A-Za-z][A-Za-z0-9_]*$/
const KEYS = { mxapiwodetail: 'wonum', mxapisr: 'ticketid', mxapiasset: 'assetnum', mxapioperloc: 'location', mxapipm: 'pmnum', mxapiinventory: 'itemnum', mxapiitem: 'itemnum', mxapijobplan: 'jpnum' }
const NEVER = new Set(['href', 'siteid', 'orgid', 'status', 'statusdate', 'changeby', 'changedate', 'rowstamp', 'workorderid', 'ticketuid', 'assetuid', 'historyflag'])
const TEXT_MAX = 100                       // Maximo DESCRIPTION length
const LONG_MAX = 32000
const DEDUPE_MS = 10 * 60 * 1000
const READBACK = { mxapiwodetail: 'wonum,siteid,status,statusdate,description,worktype,wopriority,assetnum,location,reportdate,reportedby', mxapisr: 'ticketid,siteid,status,statusdate,description,assetnum,location,reportdate,reportedby,reportedpriority' }

const str = (v, max, what) => { const s = String(v ?? '').replace(/\r\n?/g, '\n'); if (s.length > max) throw bad(`${what} is ${s.length} characters; Maximo allows ${max}${max === TEXT_MAX ? ' (put the rest in long_description)' : ''}`); return s }
const bad = m => Object.assign(new Error(m), { code: -32602 })
const WHO = 'Written by Mosaic after approval in Mosaic chat.'

export const WRITE_TOOLS = [
  { name: 'create_workorder', description: 'Create a Maximo work order (it starts in Maximo\'s first status, normally WAPPR, waiting approval). Needs siteid and a description of at most 100 characters; put details in long_description. Optional assetnum, location, worktype (CM, PM, EM…), wopriority (1 highest), failurecode, problemcode, targstartdate, targcompdate (ISO dates). Mosaic asks a person to approve every call. Returns the new wonum and the record as Maximo stored it.',
    inputSchema: { type: 'object', properties: { siteid: { type: 'string' }, description: { type: 'string' }, long_description: { type: 'string' }, assetnum: { type: 'string' }, location: { type: 'string' }, worktype: { type: 'string' }, wopriority: { type: 'integer' }, failurecode: { type: 'string' }, problemcode: { type: 'string' }, targstartdate: { type: 'string' }, targcompdate: { type: 'string' } }, required: ['siteid', 'description'] } },
  { name: 'create_service_request', description: 'Create a Maximo service request (ticket, status NEW). Needs siteid and a description of at most 100 characters; details in long_description. Optional assetnum, location, reportedpriority (1 highest). Mosaic asks a person to approve every call.',
    inputSchema: { type: 'object', properties: { siteid: { type: 'string' }, description: { type: 'string' }, long_description: { type: 'string' }, assetnum: { type: 'string' }, location: { type: 'string' }, reportedpriority: { type: 'integer' } }, required: ['siteid', 'description'] } },
  { name: 'add_worklog', description: 'Add a work log entry (note) to a work order (wonum) or service request (ticketid): a summary of at most 100 characters and optional details, e.g. findings from an analysis. Existing log entries are kept. Mosaic asks a person to approve every call.',
    inputSchema: { type: 'object', properties: { object: { type: 'string', enum: ['workorder', 'service_request'] }, record: { type: 'string', description: 'wonum or ticketid' }, siteid: { type: 'string' }, summary: { type: 'string' }, details: { type: 'string' }, logtype: { type: 'string', description: 'Maximo log type, default CLIENTNOTE' } }, required: ['object', 'record', 'siteid', 'summary'] } },
  { name: 'change_status', description: 'Change the status of a work order (wonum) or service request (ticketid) through Maximo\'s own status change, so Maximo\'s rules apply (e.g. a closed or cancelled work order cannot be reopened). Optional memo is kept with the status history. Mosaic asks a person to approve every call.',
    inputSchema: { type: 'object', properties: { object: { type: 'string', enum: ['workorder', 'service_request'] }, record: { type: 'string', description: 'wonum or ticketid' }, siteid: { type: 'string' }, status: { type: 'string', description: 'e.g. APPR, INPRG, WMATL, COMP, CLOSE, CAN for work orders' }, memo: { type: 'string' } }, required: ['object', 'record', 'siteid', 'status'] } },
  { name: 'update_record', description: 'Change plain fields of one record (work order, service request, asset, location, PM, item, job plan…) by its key (record) and site. Key fields, site, organisation and status cannot be changed here (use change_status). Text fields of at most 100 characters for description. Mosaic asks a person to approve every call. Returns each changed field before and after.',
    inputSchema: { type: 'object', properties: { object: { type: 'string' }, record: { type: 'string', description: 'the record\'s key: wonum, ticketid, assetnum, location, pmnum, itemnum…' }, siteid: { type: 'string' }, changes: { type: 'object', description: 'attribute → new value (strings, numbers, booleans; no lists)' } }, required: ['object', 'record', 'siteid', 'changes'] } },
]
export const WRITE_TOOL_NAMES = new Set(WRITE_TOOLS.map(t => t.name))

/**
 * makeWriter({ send, get, sites, extraOs, now })
 *   send({ method:'POST', rel, params, headers, body }) → { status, json } ; rel is relative to the API root
 *   get(rel, params) → json (the bridge's read path, with retries)
 */
export function makeWriter({ send, get, sites = [], extraOs = '', now = () => Date.now() }) {
  const allow = new Set(['mxapiwodetail', 'mxapiasset', 'mxapioperloc', 'mxapipm', 'mxapisr', 'mxapiinventory', 'mxapiitem', 'mxapijobplan', 'mxapifailurelist', 'mxapimeter', 'mxapisite',
    ...String(extraOs).split(',').map(x => x.trim().toLowerCase()).filter(Boolean)])
  const recent = new Map()
  const siteOk = s => { const v = String(s || '').trim().toUpperCase(); if (!v) throw bad('siteid is required'); if (sites.length && !sites.includes(v)) throw bad(`site ${v} is outside this connection's sites (${sites.join(', ')})`); return v }
  const osOf = o => { const n = String(o || '').toLowerCase(); const os = n === 'service_request' ? 'mxapisr' : n === 'workorder' ? 'mxapiwodetail' : osFor(n, allow); if (DENY.test(os)) throw bad(`${os} cannot be changed through this connector`); return os }
  const relOf = href => { const m = /\/os\/([a-z0-9_]+\/_[A-Za-z0-9_\-=]+)/i.exec(String(href || '')); if (!m) throw new Error('Maximo returned no record link (href) for this record'); return `os/${m[1]}` }

  async function find(os, key, siteid, select) {
    const k = KEYS[os]; if (!k) throw bad(`no key known for ${os}; use query_records to find the record first`)
    const j = await get(`os/${os}`, { lean: '1', 'oslc.select': select || `${k},siteid`, 'oslc.where': buildWhere({ [k]: String(key), siteid }), 'oslc.pageSize': '2' })
    const rows = j?.member || []
    if (!rows.length) throw bad(`${os === 'mxapiwodetail' ? 'work order' : os === 'mxapisr' ? 'service request' : 'record'} ${key} not found at site ${siteid}`)
    if (rows.length > 1) throw bad(`more than one ${os} record ${key} at site ${siteid}`)
    return rows[0]
  }
  async function once(name, args, fn) {
    const sig = crypto.createHash('sha256').update(name + JSON.stringify(args, Object.keys(args).sort())).digest('hex')
    const t = now(); for (const [k, v] of recent) if (t - v.at > DEDUPE_MS) recent.delete(k)
    const prev = recent.get(sig)
    if (prev) return { ...prev.result, duplicate: `identical ${name} already done ${Math.round((t - prev.at) / 1000)} s ago; not written again` }
    const result = await fn()
    recent.set(sig, { at: t, result })
    return result
  }
  const post = async (rel, body, headers = {}, params = {}) => {
    const r = await send({ method: 'POST', rel, params: { lean: '1', ...params }, headers, body })
    return r
  }

  async function createWO(a) {
    const siteid = siteOk(a.siteid)
    const body = { siteid, description: str(a.description, TEXT_MAX, 'description') }
    if (a.long_description) body.description_longdescription = `${str(a.long_description, LONG_MAX, 'long_description')}\n\n${WHO}`
    else body.description_longdescription = WHO
    for (const k of ['assetnum', 'location', 'worktype', 'failurecode', 'problemcode', 'targstartdate', 'targcompdate']) if (a[k] != null && a[k] !== '') body[k] = String(a[k])
    if (a.wopriority != null) { const p = Number(a.wopriority); if (!Number.isInteger(p) || p < 0 || p > 999) throw bad('wopriority must be a whole number'); body.wopriority = p }
    const r = await post('os/mxapiwodetail', body, { properties: READBACK.mxapiwodetail })
    const rec = r.json && r.json.wonum ? r.json : await get(relOf(r.location || r.json?.href), { lean: '1', 'oslc.select': READBACK.mxapiwodetail })
    return { created: 'work order', wonum: rec.wonum, siteid: rec.siteid, status: rec.status, record: strip(rec), link: rec.href }
  }
  async function createSR(a) {
    const siteid = siteOk(a.siteid)
    const body = { siteid, description: str(a.description, TEXT_MAX, 'description'), description_longdescription: `${a.long_description ? str(a.long_description, LONG_MAX, 'long_description') + '\n\n' : ''}${WHO}` }
    for (const k of ['assetnum', 'location']) if (a[k]) body[k] = String(a[k])
    if (a.reportedpriority != null) body.reportedpriority = Number(a.reportedpriority)
    const r = await post('os/mxapisr', body, { properties: READBACK.mxapisr })
    const rec = r.json && r.json.ticketid ? r.json : await get(relOf(r.location || r.json?.href), { lean: '1', 'oslc.select': READBACK.mxapisr })
    return { created: 'service request', ticketid: rec.ticketid, siteid: rec.siteid, status: rec.status, record: strip(rec), link: rec.href }
  }
  async function worklog(a) {
    const os = osOf(a.object); if (os !== 'mxapiwodetail' && os !== 'mxapisr') throw bad('work logs go on a workorder or service_request')
    const siteid = siteOk(a.siteid)
    const rec = await find(os, recOf(a), siteid)
    const entry = { description: str(a.summary, TEXT_MAX, 'summary'), description_longdescription: `${a.details ? str(a.details, LONG_MAX, 'details') + '\n\n' : ''}${WHO}`, logtype: String(a.logtype || 'CLIENTNOTE').toUpperCase() }
    if (!NAME.test(entry.logtype)) throw bad('logtype must be a Maximo log type such as CLIENTNOTE')
    await post(relOf(rec.href), { worklog: [entry] }, { 'x-method-override': 'PATCH', patchtype: 'MERGE' })
    const after = await get(relOf(rec.href), { lean: '1', 'oslc.select': `${KEYS[os]},siteid,status,worklog{description,logtype,createdate,createby}` })
    const logs = after.worklog || []
    return { added: 'work log', object: os === 'mxapisr' ? 'service request' : 'work order', key: recOf(a), siteid, entry: { summary: entry.description, logtype: entry.logtype }, log_entries_now: logs.length, latest: logs.slice(-1).map(strip)[0], link: rec.href }
  }
  async function changeStatus(a) {
    const os = osOf(a.object); if (os !== 'mxapiwodetail' && os !== 'mxapisr') throw bad('status changes are for a workorder or service_request')
    const siteid = siteOk(a.siteid)
    const to = String(a.status || '').trim().toUpperCase(); if (!NAME.test(to)) throw bad('status must be a Maximo status such as APPR or COMP')
    const before = await find(os, recOf(a), siteid, `${KEYS[os]},siteid,status,statusdate`)
    if (String(before.status).toUpperCase() === to) return { unchanged: true, key: recOf(a), siteid, status: to, note: 'already in that status; nothing written' }
    const body = { status: to }; if (a.memo) body.memo = str(a.memo, 2000, 'memo')
    await post(relOf(before.href), body, { 'x-method-override': 'PATCH' }, { action: 'wsmethod:changeStatus' })
    const after = await get(relOf(before.href), { lean: '1', 'oslc.select': `${KEYS[os]},siteid,status,statusdate` })
    return { changed: 'status', object: os === 'mxapisr' ? 'service request' : 'work order', key: recOf(a), siteid, from: before.status, to: after.status, statusdate: after.statusdate, confirmed: String(after.status).toUpperCase() === to, link: before.href }
  }
  async function update(a) {
    const os = osOf(a.object); const siteid = siteOk(a.siteid)
    const ch = a.changes && typeof a.changes === 'object' && !Array.isArray(a.changes) ? a.changes : null
    if (!ch || !Object.keys(ch).length) throw bad('changes must be an object of attribute → new value')
    const body = {}
    for (const [k0, v] of Object.entries(ch)) {
      const k = String(k0).toLowerCase()
      if (!NAME.test(k)) throw bad(`attribute ${k0} is not a valid Maximo attribute name`)
      if (k === KEYS[os] || NEVER.has(k) || DENY.test(k)) throw bad(`${k} cannot be changed here${k === 'status' ? ' (use change_status)' : ''}`)
      if (v !== null && typeof v === 'object') throw bad(`${k}: only plain values can be set (no lists or child records)`)
      body[k] = k === 'description' ? str(v, TEXT_MAX, 'description') : typeof v === 'string' ? str(v, LONG_MAX, k) : v
    }
    const fields = Object.keys(body).join(',')
    const before = await find(os, recOf(a), siteid, `${KEYS[os]},siteid,${fields}`)
    await post(relOf(before.href), body, { 'x-method-override': 'PATCH' })
    const after = await get(relOf(before.href), { lean: '1', 'oslc.select': `${KEYS[os]},siteid,${fields}` })
    const diff = Object.fromEntries(Object.keys(body).map(k => [k, { before: before[k] ?? null, after: after[k] ?? null, as_requested: String(after[k] ?? '') === String(body[k] ?? '') }]))
    return { updated: os, key: recOf(a), siteid, fields: diff, link: before.href }
  }

  async function call(name, args = {}) {
    const fn = { create_workorder: createWO, create_service_request: createSR, add_worklog: worklog, change_status: changeStatus, update_record: update }[name]
    if (!fn) throw Object.assign(new Error(`unknown tool ${name}`), { code: -32602 })
    return once(name, args, () => fn(args))
  }
  return { call }
}
// The record id is called "record" (an argument named "key" is masked as a secret in Mosaic's audit log); "key" still accepted.
const recOf = a => { const v = a.record ?? a.key; if (v == null || String(v).trim() === '') throw Object.assign(new Error('record (wonum / ticketid / key) is required'), { code: -32602 }); return String(v).trim() }
const strip = r => { const o = {}; for (const [k, v] of Object.entries(r || {})) if (!k.startsWith('_') && k !== 'href' && !k.endsWith('_collectionref')) o[k] = v; return o }
