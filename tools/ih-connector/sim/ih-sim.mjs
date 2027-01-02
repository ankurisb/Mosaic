// tools/ih-connector/sim/ih-sim.mjs — a Siemens Insights Hub API simulator for testing the Mosaic connector without a
// tenant. Built from Siemens' published OpenAPI specs (see ../spec-index.json): same paths, parameters, limits,
// paging, error shapes and status codes for the services the connector uses. Not Siemens software.
//
// Serves on one host: the technical-user token endpoint (/oauth/token, Basic client credentials), the app-credential
// token endpoint (technicaltokenmanager), and the APIs under both the classic (/api/<svc>/<v>/) and the new
// (/<svc>-1000001700/<v>/) paths. Environment:
//   PORT (8871) · SIM_TLS_CERT / SIM_TLS_KEY (PEM files → HTTPS) · SIM_CLIENT_ID / SIM_CLIENT_SECRET (required)
//   SIM_TOKEN_TTL (s, 600) · SIM_RATE (requests/s before 429, 40) · SIM_FLAKY (share of 503s, 0)
//   SIM_PRIVATE=1 (private cloud: aggregates v4 missing, only v3) · SIM_ROLES (comma list of services the technical
//   user may read; default all) · SIM_EXTRA_ASSETS (extra sensor assets for scale tests) · SIM_STEP_S (60)

import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import crypto from 'node:crypto'
import * as M from './ih-model.mjs'

const PORT = Number(process.env.PORT || 8871)
const CID = process.env.SIM_CLIENT_ID || '', CSEC = process.env.SIM_CLIENT_SECRET || ''
if (!CID || !CSEC) { console.error('ih-sim: set SIM_CLIENT_ID and SIM_CLIENT_SECRET'); process.exit(1) }
const TTL = Number(process.env.SIM_TOKEN_TTL || 600)
const RATE = Number(process.env.SIM_RATE || 40)
const FLAKY = Number(process.env.SIM_FLAKY || 0)
const PRIVATE = process.env.SIM_PRIVATE === '1'
const ALL = ['assetmanagement', 'iottimeseries', 'iottsaggregates', 'iottsbulk', 'eventmanagement', 'agentmanagement', 'casemanagement', 'iotfile', 'usagetransparency']
const ROLES = (process.env.SIM_ROLES || ALL.join(',')).split(',').map(s => s.trim()).filter(Boolean)
const TENANT = process.env.SIM_TENANT || 'ugxdemo'

const b64u = o => Buffer.from(JSON.stringify(o)).toString('base64url')
const sign = p => `${b64u({ alg: 'RS256', typ: 'JWT', kid: 'sim' })}.${b64u(p)}.${crypto.createHmac('sha256', CSEC).update(b64u(p)).digest('base64url')}`
const tokens = new Map()   // token → exp
function issue(clientId) {
  const exp = Math.floor(Date.now() / 1000) + TTL
  const t = sign({ iss: `https://${TENANT}.piam.sim.mindsphere.io/oauth/token`, client_id: clientId, ten: TENANT, scope: ROLES.map(r => `mdsp:core:${r}.read`).concat('mdsp:core:StandardUser'), exp, iat: exp - TTL, jti: crypto.randomUUID() })
  tokens.set(t, exp * 1000); return t
}
let bucket = RATE, last = Date.now()
function limited() { const n = Date.now(); bucket = Math.min(RATE, bucket + (n - last) / 1000 * RATE); last = n; if (bucket < 1) return true; bucket -= 1; return false }

const send = (res, code, obj, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(obj == null ? '' : JSON.stringify(obj)) }
const gerr = (res, code, key, message) => send(res, code, { errors: [{ code: `mdsp.core.generic.${key}`, logref: crypto.randomUUID(), message }] })
const legacyErr = (res, code, message, path) => send(res, code, { timestamp: new Date().toISOString(), status: code, error: http.STATUS_CODES[code], message, path })
const page = (items, q, key, extra = {}) => {
  const size = Math.max(1, Math.min(Number(q.get('size') || 10), 1000)), pg = Math.max(0, Number(q.get('page') || 0))
  return { _embedded: { [key]: items.slice(pg * size, (pg + 1) * size) }, page: { size, totalElements: items.length, totalPages: Math.ceil(items.length / size), number: pg }, ...extra }
}
function jsonFilter(q, res) { const f = q.get('filter'); if (!f) return {}; try { return JSON.parse(f) } catch { gerr(res, 400, 'badRequest', 'filter is not valid JSON'); return null } }
const matchStr = (v, cond) => cond == null ? true : typeof cond === 'object' && !Array.isArray(cond) ? (cond.contains != null ? String(v ?? '').toLowerCase().includes(String(cond.contains).toLowerCase()) : cond.startsWith != null ? String(v ?? '').startsWith(cond.startsWith) : cond.eq != null ? String(v) === String(cond.eq) : cond.in ? cond.in.map(String).includes(String(v)) : true) : String(v) === String(cond)

// ---- asset management ------------------------------------------------------------------------------------
const assetRes = a => ({ assetId: a.assetId, tenantId: TENANT, name: a.name, typeId: a.typeId, parentId: a.parentId || undefined, description: a.description || '', location: a.location, timezone: 'UTC', twinType: 'performance', variables: [], aspects: [], _links: { self: { href: `/assets/${a.assetId}` } } })
function assetMgmt(res, p, q) {
  if (p === '/assets/root') return send(res, 200, assetRes(M.ROOT))
  if (p === '/assets') {
    const f = jsonFilter(q, res); if (!f) return
    let list = M.ASSETS
    if (f.name != null) list = list.filter(a => matchStr(a.name, f.name))
    if (f.typeId != null) list = list.filter(a => matchStr(a.typeId, f.typeId))
    if (f.hasType != null) list = list.filter(a => M.typeChain(a.typeId).includes(f.hasType))
    if (f.parentId != null) list = list.filter(a => a.parentId === f.parentId)
    return send(res, 200, page(list.map(q.get('basicFieldsOnly') === 'true' ? (a => ({ assetId: a.assetId, name: a.name, typeId: a.typeId, parentId: a.parentId })) : assetRes), q, 'assets'))
  }
  let m
  if ((m = p.match(/^\/assets\/([a-f0-9]{32})$/))) { const a = M.byId.get(m[1]); return a ? send(res, 200, assetRes(a)) : gerr(res, 404, 'notFound', `Asset with id ${m[1]} not found`) }
  if ((m = p.match(/^\/assets\/([a-f0-9]{32})\/aspects$/))) { const a = M.byId.get(m[1]); return a ? send(res, 200, page(M.aspectsOf(a), q, 'aspects')) : gerr(res, 404, 'notFound', 'Asset not found') }
  if ((m = p.match(/^\/assets\/([a-f0-9]{32})\/variables$/))) { const a = M.byId.get(m[1]); if (!a) return gerr(res, 404, 'notFound', 'Asset not found'); return send(res, 200, page(M.aspectsOf(a).flatMap(s => s.variables.map(v => ({ ...v, name: `${s.name}.${v.name}` }))), q, 'variableDefinitions')) }
  if (p === '/assettypes') {
    const f = jsonFilter(q, res); if (!f) return
    let list = Object.entries(M.ASSET_TYPES).map(([id, t]) => ({ id, name: t.name, parentTypeId: t.parent, aspects: t.aspects.map(x => ({ name: M.ASPECT_TYPES[x].name, aspectType: { id: x } })) }))
    if (f.or) list = list.filter(t => (f.or.id && t.id === f.or.id) || (f.or.name && t.name.toLowerCase() === String(f.or.name).toLowerCase()))
    return send(res, 200, page(list, q, 'assettypes'))
  }
  if (p === '/aspecttypes') return send(res, 200, page(Object.entries(M.ASPECT_TYPES).map(([id, t]) => ({ id, name: t.name, category: t.static ? 'static' : 'dynamic', variables: t.vars.map(v => ({ name: v[0], unit: v[1], dataType: v[5] || 'DOUBLE' })) })), q, 'aspecttypes'))
  if (p === '/' ) return send(res, 200, { _links: { assets: { href: '/assets' } } })
  return gerr(res, 404, 'notFound', 'no such resource')
}

// ---- time series ---------------------------------------------------------------------------------------------
function tsRead(res, p, q, bulk = false) {
  const m = p.match(/^\/timeseries\/([a-f0-9]{32})\/([A-Za-z0-9_]+)$/)
  if (!m) return legacyErr(res, 404, 'not found', p)
  const a = M.byId.get(m[1]); if (!a) return legacyErr(res, 404, `[6408] Unable to find the entity - ${m[1]}`, p)
  const asp = M.aspectsOf(a).find(s => s.name === m[2] && s.category === 'dynamic'); if (!asp) return legacyErr(res, 404, `[6409] Unable to find the property set - ${m[2]}`, p)
  const limit = Number(q.get('limit') || 2000); if (limit > 2000 || limit < 1) return legacyErr(res, 400, '[6013] limit must be between 1 and 2000', p)
  const select = q.get('select') ? new Set(q.get('select').split(',')) : null
  const now = Date.now()
  if (q.get('latestValue') === 'true') {
    let t = M.align(now - 5 * 60e3) - M.STEP * 1000
    while (t > M.DATA_START && !M.hasData(a, t)) t -= M.STEP * 1000   // back to the last stored minute
    if (!M.hasData(a, t) || now - t > 90 * 86400e3) return send(res, 200, [])
    const r = M.record(a, asp.aspectTypeId, t, select); return send(res, 200, [r])
  }
  const fromQ = q.get('from'), toQ = q.get('to')
  if (bulk && (!fromQ || !toQ)) return legacyErr(res, 400, 'from and to are required', p)
  if (!fromQ && !toQ) {   // latest record
    let t = M.align(now) - M.STEP * 1000; while (t > M.DATA_START && !M.hasData(a, t)) t -= M.STEP * 1000
    return send(res, 200, M.hasData(a, t) ? [M.record(a, asp.aspectTypeId, t, select)] : [])
  }
  const from = Date.parse(fromQ), to = Math.min(Date.parse(toQ || new Date(now).toISOString()), now)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return legacyErr(res, 400, `[6008] Invalid date format for request param - from/to`, p)
  const step = bulk ? 1000 : M.STEP * 1000
  const out = []; const desc = q.get('sort') === 'desc'
  let t = Math.floor(from / step) * step + step   // from is exclusive
  if (desc) { t = Math.floor(to / step) * step; for (; t > from && out.length < limit; t -= step) if (M.hasData(a, t)) out.push(M.record(a, asp.aspectTypeId, t, select)) }
  else for (; t <= to && out.length < limit; t += step) if (M.hasData(a, t)) out.push(M.record(a, asp.aspectTypeId, t, select))
  const headers = {}
  if (out.length === limit) headers.link = `<${p}?from=${encodeURIComponent(out[out.length - 1]._time)}&to=${encodeURIComponent(toQ || '')}&limit=${limit}>; rel="next"`
  return send(res, 200, out, headers)
}
const UNITMS = { minute: 60e3, hour: 3600e3, day: 86400e3, week: 604800e3, month: 2629800e3 }
const aggCache = new Map()
function aggregate(a, aspectTypeId, vars, s, e) {
  const key = `${a.assetId}|${aspectTypeId}|${[...vars].sort().join(",")}|${s}|${e}`
  if (aggCache.has(key)) return aggCache.get(key)
  const at = M.ASPECT_TYPES[aspectTypeId]; const out = { starttime: new Date(s).toISOString(), endtime: new Date(e).toISOString() }; let any = false
  at.vars.forEach(([name], vi) => {
    if (!vars.has(name)) return
    let cg = 0, cb = 0, sum = 0, min = Infinity, max = -Infinity, mint, maxt, first, firstt, last, lastt, sq = 0
    for (let t = s + M.STEP * 1000; t <= e; t += M.STEP * 1000) {
      if (!M.hasData(a, t)) continue
      const v = M.value(a, aspectTypeId, vi, t), q = M.qc(a, aspectTypeId, vi, t)
      if (q === '80000000') { cb++; continue }
      cg++; sum += v; sq += v * v
      if (v < min) { min = v; mint = t } if (v > max) { max = v; maxt = t }
      if (first == null) { first = v; firstt = t } last = v; lastt = t
    }
    if (!cg && !cb) return
    any = true
    const avg = cg ? sum / cg : null
    out[name] = { countgood: cg, countuncertain: 0, countbad: cb, sum: Math.round(sum * 1000) / 1000, average: avg == null ? null : Math.round(avg * 1e6) / 1e6, ...(cg ? { minvalue: min, mintime: new Date(mint).toISOString(), maxvalue: max, maxtime: new Date(maxt).toISOString(), firstvalue: first, firsttime: new Date(firstt).toISOString(), lastvalue: last, lasttime: new Date(lastt).toISOString(), sd: Math.round(Math.sqrt(Math.max(0, sq / cg - avg * avg)) * 1e6) / 1e6 } : {}) }
  })
  const r = any ? out : null
  if (aggCache.size > 200000) aggCache.clear()
  aggCache.set(key, r); return r
}
function aggregates(res, a, aspectName, q, v3 = false) {
  const asp = M.aspectsOf(a).find(s => s.name === aspectName && s.category === 'dynamic'); if (!asp) return gerr(res, 404, 'notFound', `aspect ${aspectName} not found`)
  const unit = String(q.get('intervalUnit') || 'day').toLowerCase(), value = Number(q.get('intervalValue') || 1)
  if (!UNITMS[unit]) return gerr(res, 400, 'badRequest', 'intervalUnit must be minute, hour, day, week or month')
  const iv = UNITMS[unit] * value
  const to = Date.parse(q.get('to') || new Date().toISOString()), from = Date.parse(q.get('from') || new Date(to - 7 * 86400e3).toISOString())
  const span = to - from
  const lim = unit === 'minute' ? 48 * 3600e3 : unit === 'hour' ? 30 * 86400e3 : 365 * 86400e3
  if (span > lim) return gerr(res, 400, 'badRequest', `The maximum time range for querying ${unit.toUpperCase()} aggregates is ${unit === 'minute' ? '48 hours' : unit === 'hour' ? '30 days' : '365 days'}.`)
  const s0 = Math.floor(from / iv) * iv
  const vars = new Set((q.get('select') || asp.variables.map(v => v.name).join(',')).split(',').map(x => x.split('.')[0]))
  const rows = []
  for (let s = s0; s < to; s += iv) { const r = aggregate(a, asp.aspectTypeId, vars, s, s + iv); if (r) rows.push(r) }
  if (rows.length > 200) return gerr(res, 400, 'badRequest', `The request would return ${rows.length} aggregates; at most 200 are allowed.`)
  return send(res, 200, v3 ? rows : { aggregates: rows })
}

// ---- events, agents, cases, files ----------------------------------------------------------------------------
function eventsApi(res, p, q) {
  if (p === '/eventTypes') return send(res, 200, page(M.EVENT_TYPES, q, 'eventTypes'))
  if (p !== '/events') return gerr(res, 404, 'notFound', 'no such resource')
  const size = Number(q.get('size') || 20); if (size > 500) return gerr(res, 400, 'badRequest', 'size must be at most 500')
  const f = jsonFilter(q, res); if (!f) return
  const now = Date.now()
  let [a, b] = [now - 7 * 86400e3, now]
  if (f.timestamp?.between) { const m = /^\[([^,]+),([^)\]]+)[)\]]$/.exec(f.timestamp.between); if (!m) return gerr(res, 400, 'badRequest', 'timestamp.between must look like [from,to)'); a = Date.parse(m[1]); b = Date.parse(m[2]) }
  let list = M.events(now).filter(e => { const t = Date.parse(e.timestamp); return t >= a && t < b })
  if (f.entityId) list = list.filter(e => e.entityId === f.entityId)
  if (f.parentAssetId) list = list.filter(e => M.byId.get(e.entityId)?.parentId === f.parentAssetId)
  for (const k of ['severity', 'code', 'source', 'acknowledged', 'typeId']) if (f[k] != null) list = list.filter(e => String(e[k]) === String(f[k]))
  return send(res, 200, page(list, new URLSearchParams({ size: String(size), page: q.get('page') || '0' }), 'events'))
}
function agentsApi(res, p, q) {
  if (p === '/agents') {
    const size = Math.max(1, Number(q.get('size') || 20)), pg = Number(q.get('page') || 0)
    const content = M.AGENTS.slice(pg * size, (pg + 1) * size).map(g => ({ id: g.id, name: g.name, entityId: g.entityId, securityProfile: g.securityProfile, eTag: 1 }))
    return send(res, 200, { content, last: (pg + 1) * size >= M.AGENTS.length, totalPages: Math.ceil(M.AGENTS.length / size), totalElements: M.AGENTS.length, numberOfElements: content.length, first: pg === 0, size, number: pg })
  }
  let m
  if ((m = p.match(/^\/agents\/([a-f0-9]{32})\/status$/))) { const g = M.AGENTS.find(x => x.id === m[1]); return g ? send(res, 200, { status: g.online ? 'ONLINE' : 'OFFLINE', since: g.since }) : gerr(res, 404, 'notFound', 'agent not found') }
  if ((m = p.match(/^\/agents\/([a-f0-9]{32})\/dataSourceConfiguration$/))) {
    const g = M.AGENTS.find(x => x.id === m[1]); if (!g) return gerr(res, 404, 'notFound', 'agent not found')
    const kids = (g.self ? [M.byId.get(g.entityId)] : M.ASSETS.filter(a => a.parentId === g.entityId && !(g.skip || []).includes(a.name))).filter(a => M.aspectsOf(a).some(s => s.category === 'dynamic'))
    return send(res, 200, { id: 'cfg-' + g.id, configurationId: 'c1', dataSources: kids.map(a => ({ name: a.name, description: a.description, customData: { protocol: g.protocol, readCycleInSeconds: g.cycle }, dataPoints: M.aspectsOf(a).filter(s => s.category === 'dynamic').flatMap(s => s.variables.map(v => ({ id: `${a.name}.${v.name}`, name: `${s.name}.${v.name}`, unit: v.unit, type: v.dataType, customData: { address: g.protocol === 'S7' ? `DB10.DBD${(v.name.length * 4) % 200}` : g.protocol === 'Modbus TCP' ? `4${String(30001 + v.name.length).slice(1)}` : `ns=3;s=${a.name}.${v.name}` } }))) })) })
  }
  return gerr(res, 404, 'notFound', 'no such resource')
}
function casesApi(res, p, q) {
  const all = M.CASES.map(c => ({ ...c, associations: [{ type: 'ASSET', id: M.find(c.asset).assetId }], eTag: '1' }))
  if (p === '/cases') {
    const f = jsonFilter(q, res); if (!f) return
    let list = all
    for (const k of ['status', 'priority', 'type']) if (f[k]) list = list.filter(c => c[k] === f[k])
    if (f.associations) list = list.filter(c => f.associations.every(z => c.associations.some(y => y.type === z.type && y.id === z.id)))
    if (f.createdDate?.gte) list = list.filter(c => c.createdDate >= f.createdDate.gte)
    const size = Number(q.get('size') || 10), pg = Number(q.get('page') || 0)
    return send(res, 200, { cases: list.slice(pg * size, (pg + 1) * size).map(({ asset, ...c }) => c), page: { size, totalElements: list.length, totalPages: Math.ceil(list.length / size), number: pg } })
  }
  const m = p.match(/^\/cases\/([A-Za-z0-9-]+)\/comments$/)
  if (m) return send(res, 200, { comments: m[1] === 'CA-102' ? [{ description: 'Pump replaced; pressure back to 180 bar.', createdDate: '2026-12-23T06:10:00Z' }] : [], page: { size: 50, totalElements: m[1] === 'CA-102' ? 1 : 0, totalPages: 1, number: 0 } })
  return gerr(res, 404, 'notFound', 'no such resource')
}
function filesApi(res, p, q) {
  const m = p.match(/^\/files\/([a-f0-9]{32})$/)
  if (!m) return legacyErr(res, 404, 'not found', p)
  const list = M.FILES[m[1]] || []
  return send(res, 200, list.slice(0, Number(q.get('limit') || 500)), { count: String(list.length) })
}

// ---- router ----------------------------------------------------------------------------------------------------
async function handle(req, res) {
  const u = new URL(req.url, 'http://x'); const q = u.searchParams
  let body = ''; for await (const c of req) body += c
  if (u.pathname === '/healthz') return send(res, 200, { ok: true })
  // token endpoints
  if (req.method === 'POST' && u.pathname === '/oauth/token') {
    const [id, sec] = Buffer.from(String(req.headers.authorization || '').replace(/^Basic\s+/i, ''), 'base64').toString().split(':')
    if (!/grant_type=client_credentials/.test(body)) return send(res, 400, { error: 'unsupported_grant_type' })
    if (id !== CID || sec !== CSEC) return send(res, 401, { error: 'invalid_client', error_description: 'Bad credentials' })
    return send(res, 200, { access_token: issue(id), token_type: 'bearer', expires_in: TTL, scope: ROLES.join(' ') })
  }
  if (req.method === 'POST' && /\/(api\/)?technicaltokenmanager(-\d+)?\/v3\/oauth\/token$/.test(u.pathname)) {
    const [id, sec] = Buffer.from(String(req.headers['x-space-auth-key'] || '').replace(/^Basic\s+/i, ''), 'base64').toString().split(':')
    let j = {}; try { j = JSON.parse(body) } catch { return send(res, 400, { error: 'invalid_request' }) }
    if (id !== CID || sec !== CSEC || !j.appName || !j.userTenant) return send(res, 401, { error: 'invalid_client' })
    return send(res, 200, { access_token: issue(id), token_type: 'bearer', expires_in: TTL })
  }
  const m = u.pathname.match(/^\/(?:api\/([a-z]+)|([a-zA-Z]+)-\d+)\/(v\d)(\/.*)?$/)
  if (!m) return send(res, 404, { message: 'no route' })
  const svc = m[1] || m[2], ver = m[3], p = (m[4] || '/').replace(/\/+$/, '') || '/'
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  const exp = tokens.get(auth)
  if (!exp) return send(res, 401, { id: crypto.randomUUID(), message: 'Not authorized to access this resource.' })
  if (exp < Date.now()) { tokens.delete(auth); return send(res, 401, { id: crypto.randomUUID(), message: 'Token expired.' }) }
  if (limited()) return send(res, 429, { message: 'API rate limit exceeded' }, { 'Retry-After': '1' })
  if (FLAKY && Math.random() < FLAKY) return send(res, 503, { message: 'Service not available.' })
  if (!ROLES.includes(svc)) return gerr(res, 403, 'forbidden', `the client is not allowed to access ${svc}`)
  if (req.method !== 'GET') return gerr(res, 405, 'methodNotAllowed', 'this simulator is read-only')
  const log = () => console.log(JSON.stringify({ svc, ver, p: p.replace(/[a-f0-9]{32}/g, '{id}'), q: [...q.keys()].join(',') }))
  log()
  if (svc === 'assetmanagement' && ver === 'v3') return assetMgmt(res, p, q)
  if (svc === 'iottimeseries' && ver === 'v3') return tsRead(res, p, q)
  if (svc === 'iottsbulk' && ver === 'v3') return tsRead(res, p, q, true)
  if (svc === 'iottsaggregates' && ver === 'v4' && !PRIVATE && p === '/aggregates') { const a = M.byId.get(q.get('assetId') || ''); if (!a) return gerr(res, 404, 'notFound', 'asset not found'); return aggregates(res, a, q.get('aspectName'), q) }
  if (svc === 'iottsaggregates' && ver === 'v3') { const mm = p.match(/^\/aggregates\/([a-f0-9]{32})\/([A-Za-z0-9_]+)$/); const a = mm && M.byId.get(mm[1]); if (!a) return legacyErr(res, 404, 'entity not found', p); return aggregates(res, a, mm[2], q, true) }
  if (svc === 'eventmanagement' && ver === 'v3') return eventsApi(res, p, q)
  if (svc === 'agentmanagement' && ver === 'v3') return agentsApi(res, p, q)
  if (svc === 'casemanagement' && ver === 'v3') return casesApi(res, p, q)
  if (svc === 'iotfile' && ver === 'v3') return filesApi(res, p, q)
  if (svc === 'usagetransparency') return send(res, 200, { usage: [] })
  return send(res, 404, { message: `no route for ${svc} ${ver}` })
}
const opts = process.env.SIM_TLS_CERT ? { cert: fs.readFileSync(process.env.SIM_TLS_CERT), key: fs.readFileSync(process.env.SIM_TLS_KEY) } : null
const server = opts ? https.createServer(opts, (q, r) => handle(q, r).catch(e => send(r, 500, { message: e.message }))) : http.createServer((q, r) => handle(q, r).catch(e => send(r, 500, { message: e.message })))
server.listen(PORT, () => console.log(`ih-sim on ${opts ? 'https' : 'http'}://:${PORT} (${M.ASSETS.length} assets; tenant ${TENANT}; ${PRIVATE ? 'private cloud: aggregates v3 only' : 'public cloud'}; roles ${ROLES.join(',')})`))
