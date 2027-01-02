// tools/cdf-connector/sim/cdf-sim.mjs — a Cognite Data Fusion API simulator (as used by Rockwell FactoryTalk DataMosaix)
// for testing Mosaic's connector without a project. Built from Cognite's published OpenAPI spec for the endpoints the
// connector uses: same paths, bodies, cursors, limits, status codes and error shapes. Not Cognite or Rockwell software.
//
// Token endpoints on the same host: POST /oauth/token (DataMosaix / Auth0 style: JSON with audience) and
// POST /<tenant>/oauth2/v2.0/token (Entra style: form with scope; SIM_TENANT, if set, is the only tenant that exists). API under /api/v1/projects/<SIM_PROJECT>/.
//   PORT (8872) · SIM_TLS_CERT / SIM_TLS_KEY · SIM_CLIENT_ID / SIM_CLIENT_SECRET (required) · SIM_PROJECT (riverside)
//   SIM_MODE classic | datamodel · SIM_TOKEN_TTL (s) · SIM_RATE (req/s before 429) · SIM_CAPS (comma list of ACLs the
//   client has, default all read ACLs) · SIM_EXTRA_ASSETS · SIM_STEP_S
import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import crypto from 'node:crypto'
import * as M from './cdf-model.mjs'

const PORT = Number(process.env.PORT || 8872)
const CID = process.env.SIM_CLIENT_ID || '', CSEC = process.env.SIM_CLIENT_SECRET || ''
if (!CID || !CSEC) { console.error('cdf-sim: set SIM_CLIENT_ID and SIM_CLIENT_SECRET'); process.exit(1) }
const PROJECT = process.env.SIM_PROJECT || 'riverside'
const MODE = process.env.SIM_MODE === 'datamodel' ? 'datamodel' : 'classic'
const TTL = Number(process.env.SIM_TOKEN_TTL || 3600)
const RATE = Number(process.env.SIM_RATE || 50)
const ALL = ['assetsAcl', 'timeSeriesAcl', 'eventsAcl', 'filesAcl', 'relationshipsAcl', 'dataModelsAcl', 'dataModelInstancesAcl', 'datasetsAcl', 'projectsAcl', 'groupsAcl']
const CAPS = (process.env.SIM_CAPS || ALL.join(',')).split(',').map(s => s.trim()).filter(Boolean)
const SP_A = 'riverside_assets', SP_T = 'riverside_ts'
const V = { asset: 'CogniteAsset/v1', ts: 'CogniteTimeSeries/v1' }

const tokens = new Map()
const b64u = o => Buffer.from(JSON.stringify(o)).toString('base64url')
function issue(sub) { const exp = Math.floor(Date.now() / 1000) + TTL; const t = `${b64u({ alg: 'RS256', typ: 'JWT' })}.${b64u({ iss: 'https://datamosaix-sim.us.auth0.com/', sub: `${sub}@clients`, azp: sub, aud: 'https://cognitedata.com', exp, iat: exp - TTL })}.${crypto.randomBytes(16).toString('base64url')}`; tokens.set(t, exp * 1000); return t }
let bucket = RATE, last = Date.now()
const limited = () => { const n = Date.now(); bucket = Math.min(RATE, bucket + (n - last) / 1000 * RATE); last = n; if (bucket < 1) return true; bucket--; return false }
const send = (res, code, obj, h = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...h }); res.end(obj == null ? '' : JSON.stringify(obj)) }
const err = (res, code, message, extra = {}) => send(res, code, { error: { code, message, ...extra } })
const cur = n => Buffer.from(String(n)).toString('base64url'), uncur = c => c ? Number(Buffer.from(String(c), 'base64url').toString()) : 0
const page = (list, body, res) => { const limit = Math.min(Number(body.limit || 100), 1000); const off = uncur(body.cursor); const items = list.slice(off, off + limit); return send(res, 200, { items, ...(off + limit < list.length ? { nextCursor: cur(off + limit) } : {}) }) }

// ---- resources -----------------------------------------------------------------------------------------------------
const childCount = new Map(); for (const a of M.ASSETS) if (a.parentId) childCount.set(a.parentId, (childCount.get(a.parentId) || 0) + 1)
const assetOut = (a, agg) => ({ id: a.id, externalId: a.externalId, name: a.name, parentId: a.parentId, rootId: M.pathIds(a)[0], description: a.description, metadata: a.metadata, source: a.source, labels: [], createdTime: M.DATA_START, lastUpdatedTime: M.DATA_START, ...(agg && agg.length ? { aggregates: { ...(agg.includes('childCount') ? { childCount: childCount.get(a.id) || 0 } : {}), ...(agg.includes('path') ? { path: M.pathIds(a).map(id => ({ id })) } : {}), ...(agg.includes('depth') ? { depth: M.pathIds(a).length - 1 } : {}) } } : {}) })
const iid = t => ({ space: SP_T, externalId: t.externalId })
const tsOut = t => ({ id: t.id, externalId: t.externalId, name: t.name, unit: t.unit, isString: t.isString, isStep: t.isStep, assetId: MODE === 'classic' ? t.assetId : undefined, description: t.description, metadata: t.metadata, createdTime: M.DATA_START, lastUpdatedTime: M.DATA_START, ...(MODE === 'datamodel' ? { instanceId: iid(t) } : {}) })
const subtree = id => new Set(M.ASSETS.filter(a => M.pathIds(a).includes(id)).map(a => a.id))
function assetFilter(list, f = {}) {
  if (f.root) list = list.filter(a => !a.parentId)
  if (f.parentIds) list = list.filter(a => f.parentIds.includes(a.parentId))
  if (f.name) list = list.filter(a => a.name === f.name)
  if (f.assetSubtreeIds) { const s = new Set(f.assetSubtreeIds.flatMap(x => [...subtree(x.id)])); list = list.filter(a => s.has(a.id)) }
  if (f.metadata) list = list.filter(a => Object.entries(f.metadata).every(([k, v]) => a.metadata?.[k] === v))
  return list
}
function tsFilter(list, f = {}) {
  if (f.assetIds) list = list.filter(t => f.assetIds.includes(t.assetId))
  if (f.assetSubtreeIds) { const s = new Set(f.assetSubtreeIds.flatMap(x => [...subtree(x.id)])); list = list.filter(t => s.has(t.assetId)) }
  if (f.unit) list = list.filter(t => t.unit === f.unit)
  if (f.isString != null) list = list.filter(t => t.isString === f.isString)
  if (f.metadata) list = list.filter(t => Object.entries(f.metadata).every(([k, v]) => t.metadata?.[k] === v))
  return list
}
const words = q => String(q || '').toLowerCase().split(/\s+/).filter(Boolean)
const score = (text, q) => { const w = words(q); const s = String(text || '').toLowerCase(); return w.filter(x => s.includes(x)).length / (w.length || 1) }
function resolveTsItem(it) {
  if (it.id != null) return M.tsById.get(Number(it.id))
  if (it.externalId) return M.TS.find(t => t.externalId === it.externalId && MODE === 'classic')
  if (it.instanceId) return M.TS.find(t => t.externalId === it.instanceId.externalId && it.instanceId.space === SP_T && MODE === 'datamodel')
}
// ---- datapoints --------------------------------------------------------------------------------------------------
const STEP = M.STEP * 1000
const tzOffset = (tz, at) => { if (!tz || tz === 'UTC') return 0; const m = /^UTC([+-])(\d{2}):(\d{2})$/.exec(tz); if (m) return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60000; const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(at)).reduce((o, x) => (o[x.type] = x.value, o), {}); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(at / 60000) * 60000 }
const GMS = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }
function buckets(start, end, g, tz) {
  const m = /^(\d+)(s|m|h|d|w|mo|q|y)$/.exec(g); const n = Number(m[1]), u = m[2]; const out = []
  if (u in GMS && u !== 'd' && u !== 'w') { const s0 = Math.floor(start / (n * GMS[u])) * n * GMS[u]; for (let s = s0; s < end; s += n * GMS[u]) out.push([s, s + n * GMS[u]]); return out }
  // calendar units aligned to local midnight in tz
  const local = x => x + tzOffset(tz, x)
  const d = new Date(local(start)); d.setUTCHours(0, 0, 0, 0)
  if (u === 'w') d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  if (u === 'mo' || u === 'q' || u === 'y') d.setUTCDate(1)
  if (u === 'q') d.setUTCMonth(Math.floor(d.getUTCMonth() / 3) * 3)
  if (u === 'y') d.setUTCMonth(0)
  for (let x = new Date(d); ;) {
    const s = x.getTime() - tzOffset(tz, x.getTime() - tzOffset(tz, x.getTime()))
    const nx = new Date(x); if (u === 'd') nx.setUTCDate(nx.getUTCDate() + n); else if (u === 'w') nx.setUTCDate(nx.getUTCDate() + 7 * n); else nx.setUTCMonth(nx.getUTCMonth() + (u === 'mo' ? n : u === 'q' ? 3 * n : 12 * n))
    const e = nx.getTime() - tzOffset(tz, nx.getTime() - tzOffset(tz, nx.getTime()))
    if (s >= end) break
    out.push([s, e]); x = nx
  }
  return out
}
export function aggOf(t, s, e, aggs) {
  let n = 0, good = 0, badN = 0, sum = 0, min = Infinity, max = -Infinity
  for (let at = Math.ceil(s / STEP) * STEP; at < e; at += STEP) {
    if (!M.hasData(t, at)) continue
    const st = M.status(t, at); n++
    if (st) { badN++; continue }
    const v = M.value(t, at); good++; sum += v; if (v < min) min = v; if (v > max) max = v
  }
  if (!n) return null
  const r = { timestamp: s }
  for (const a of aggs) {
    if (a === 'average' && good) r.average = Math.round(sum / good * 1e6) / 1e6
    if (a === 'min' && good) r.min = min; if (a === 'max' && good) r.max = max
    if (a === 'count') r.count = good; if (a === 'sum' && good) r.sum = Math.round(sum * 1e3) / 1e3
    if (a === 'countGood') r.countGood = good; if (a === 'countBad') r.countBad = badN; if (a === 'countUncertain') r.countUncertain = 0
  }
  return r
}
const aggCache = new Map()
function dataList(body, res) {
  const out = []; let total = 0
  for (const it0 of body.items || []) {
    const it = { ...body, ...it0 }; delete it.items
    const t = resolveTsItem(it)
    if (!t) { if (body.ignoreUnknownIds) continue; return err(res, 400, 'Time series not found', { missing: [it0.instanceId || (it0.id != null ? { id: it0.id } : { externalId: it0.externalId })] }) }
    const start = Number(it.start ?? 0), end = Math.min(Number(it.end ?? Date.now()), Date.now())
    const agg = !!(it.aggregates && it.aggregates.length)
    const limit = Number(it.limit ?? (agg ? 100 : 100))
    if (agg && limit > 10000) return err(res, 400, 'Maximum limit for aggregates is 10000')
    if (!agg && limit > 100000) return err(res, 400, 'Maximum limit for raw data points is 100000')
    total += limit; if (total > (agg ? 10000 : 100000)) return err(res, 400, `Total limit across items exceeds ${agg ? 10000 : 100000}`)
    const from = it.cursor ? uncur(it.cursor) : start
    const dps = []; let next
    if (agg) {
      if (!it.granularity) return err(res, 400, 'granularity is required with aggregates')
      const bs = buckets(from, end, it.granularity, it.timeZone)
      for (const [s, e] of bs) { if (dps.length >= limit) { next = cur(s); break } const k = `${t.id}|${s}|${e}|${it.aggregates.join()}`; let r = aggCache.get(k); if (r === undefined) { r = aggOf(t, s, Math.min(e, end), it.aggregates); if (aggCache.size > 300000) aggCache.clear(); aggCache.set(k, r) } if (r) dps.push(r) }
    } else {
      for (let at = Math.ceil(from / STEP) * STEP; at < end; at += STEP) {
        if (!M.hasData(t, at)) continue
        const st = M.status(t, at)
        if (st && it.ignoreBadDataPoints) continue
        if (dps.length >= limit) { next = cur(at); break }
        dps.push({ timestamp: at, value: M.value(t, at), ...(it.includeStatus && st ? { status: st } : {}) })
      }
    }
    out.push({ ...(MODE === 'classic' ? { id: t.id, externalId: t.externalId } : { id: t.id, instanceId: iid(t) }), isString: false, isStep: t.isStep, unit: t.unit, datapoints: dps, ...(next ? { nextCursor: next } : {}) })
  }
  return send(res, 200, { items: out })
}
function latest(body, res) {
  const out = []
  for (const it of body.items || []) {
    const t = resolveTsItem(it); if (!t) { if (body.ignoreUnknownIds) continue; return err(res, 400, 'Time series not found', { missing: [it] }) }
    let at = Math.floor((it.before ? Math.min(Number(it.before), Date.now()) : Date.now()) / STEP) * STEP
    if (it.before) at -= STEP
    while (at >= M.DATA_START && !M.hasData(t, at)) at -= STEP
    const st = M.status(t, at)
    out.push({ ...(MODE === 'classic' ? { id: t.id, externalId: t.externalId } : { id: t.id, instanceId: iid(t) }), isString: false, isStep: t.isStep, unit: t.unit, datapoints: at >= M.DATA_START ? [{ timestamp: at, value: M.value(t, at), ...(it.includeStatus && st ? { status: st } : {}) }] : [] })
  }
  return send(res, 200, { items: out })
}

// ---- data modeling ---------------------------------------------------------------------------------------------------
const nodeA = a => ({ instanceType: 'node', space: SP_A, externalId: a.externalId, version: 1, createdTime: M.DATA_START, lastUpdatedTime: M.DATA_START, properties: { cdf_cdm: { [V.asset]: { name: a.name, description: a.description, parent: a.parentId ? { space: SP_A, externalId: M.byId.get(a.parentId).externalId } : null, root: { space: SP_A, externalId: M.byId.get(M.pathIds(a)[0]).externalId }, path: M.pathIds(a).map(id => ({ space: SP_A, externalId: M.byId.get(id).externalId })), tags: [], aliases: [], sourceId: String(a.id), type: a.metadata?.type } } } })
const nodeT = t => ({ instanceType: 'node', space: SP_T, externalId: t.externalId, version: 1, createdTime: M.DATA_START, lastUpdatedTime: M.DATA_START, properties: { cdf_cdm: { [V.ts]: { name: t.name, description: t.description, isStep: t.isStep, type: 'numeric', sourceUnit: t.unit, assets: [{ space: SP_A, externalId: M.byId.get(t.assetId).externalId }] } } } })
const viewKey = v => `${v.space}:${v.externalId}/${v.version}`
function nodesOf(v) { const k = viewKey(v); if (MODE !== 'datamodel') return []; if (k === 'cdf_cdm:CogniteAsset/v1') return M.ASSETS.map(nodeA); if (k === 'cdf_cdm:CogniteTimeSeries/v1') return M.TS.map(nodeT); return null }
function propVal(n, prop) { const [sp, vw, p] = prop; return n.properties?.[sp]?.[vw]?.[p] }
const same = (a, b) => a && b && a.space === b.space && a.externalId === b.externalId
function match(n, f) {
  if (!f) return true
  if (f.and) return f.and.every(x => match(n, x))
  if (f.or) return f.or.some(x => match(n, x))
  if (f.not) return !match(n, f.not)
  if (f.exists) { const v = propVal(n, f.exists.property); return v != null }
  if (f.equals) { const v = propVal(n, f.equals.property); return typeof f.equals.value === 'object' ? same(v, f.equals.value) : v === f.equals.value }
  if (f.in) { const v = propVal(n, f.in.property); return f.in.values.includes(v) }
  if (f.prefix) { const v = propVal(n, f.prefix.property); return typeof v === 'string' && v.startsWith(f.prefix.value) }
  if (f.containsAny) { const v = propVal(n, f.containsAny.property) || []; return f.containsAny.values.some(x => v.some(y => same(x, y))) }
  if (f.range) { const v = propVal(n, f.range.property); const r = f.range; return v != null && (r.gt == null || v > r.gt) && (r.gte == null || v >= r.gte) && (r.lt == null || v < r.lt) && (r.lte == null || v <= r.lte) }
  return true
}

// ---- router ------------------------------------------------------------------------------------------------------------
const READ_ACL = { assets: 'assetsAcl', timeseries: 'timeSeriesAcl', events: 'eventsAcl', files: 'filesAcl', relationships: 'relationshipsAcl', models: 'dataModelInstancesAcl', token: 'projectsAcl' }
async function handle(req, res) {
  const u = new URL(req.url, 'http://x')
  let raw = ''; for await (const c of req) raw += c
  if (u.pathname === '/healthz') return send(res, 200, { ok: true })
  if (req.method === 'POST' && u.pathname === '/oauth/token') {     // Auth0 (DataMosaix)
    let j = {}; try { j = JSON.parse(raw) } catch { return send(res, 400, { error: 'invalid_request' }) }
    if (j.grant_type !== 'client_credentials') return send(res, 400, { error: 'unsupported_grant_type' })
    if (j.client_id !== CID || j.client_secret !== CSEC) return send(res, 401, { error: 'access_denied', error_description: 'Unauthorized' })
    if (j.audience !== 'https://cognitedata.com') return send(res, 403, { error: 'access_denied', error_description: `Service not found: ${j.audience}` })
    return send(res, 200, { access_token: issue(CID), token_type: 'Bearer', expires_in: TTL, scope: 'cdf' })
  }
  if (req.method === 'POST' && /^\/[^/]+\/oauth2\/v2\.0\/token$/.test(u.pathname)) {   // Entra
    const f = new URLSearchParams(raw)
    const tenant = u.pathname.split('/')[1]
    if (process.env.SIM_TENANT && tenant !== process.env.SIM_TENANT) return send(res, 400, { error: 'invalid_request', error_description: `AADSTS90002: Tenant '${tenant}' not found.` })
    if (f.get('client_id') !== CID || f.get('client_secret') !== CSEC) return send(res, 401, { error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.' })
    if (!/\.default$/.test(f.get('scope') || '')) return send(res, 400, { error: 'invalid_scope' })
    return send(res, 200, { access_token: issue(CID), token_type: 'Bearer', expires_in: TTL })
  }
  let m = u.pathname.match(/^\/api\/v1\/projects\/([^/]+)(\/.*)$/)
  if (!m && u.pathname === '/api/v1/token/inspect') m = [null, PROJECT, '/token/inspect']   // cluster-level, as in CDF
  if (m && m[2] === '/token/inspect' && !u.pathname.startsWith('/api/v1/token')) return err(res, 404, 'Not found')
  if (!m) return err(res, 404, 'Not found')
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  const exp = tokens.get(auth)
  if (!exp || exp < Date.now()) { tokens.delete(auth); return err(res, 401, 'Unauthorized') }
  if (m[1] !== PROJECT) return err(res, 403, `Resource not found. This may also be due to insufficient access rights.`)
  if (limited()) return send(res, 429, { error: { code: 429, message: 'Too many requests' } }, { 'Retry-After': '1' })
  const p = m[2].replace(/\/+$/, '')
  const area = p.split('/')[1]
  const acl = READ_ACL[area]
  if (acl && !CAPS.includes(acl) && !(area === 'timeseries' && p.startsWith('/timeseries/data') && CAPS.includes('dataModelInstancesAcl') && MODE === 'datamodel')) return err(res, 403, `Resource not found. This may also be due to insufficient access rights.`, { missing: [{ [acl]: { actions: ['READ'] } }] })
  let body = {}; if (raw) { try { body = JSON.parse(raw) } catch { return err(res, 400, 'Invalid JSON') } }
  const q = Object.fromEntries(u.searchParams)
  console.log(JSON.stringify({ m: req.method, p: p.replace(/\d{10}/g, '{id}') }))
  const R = (k, v) => `${req.method} ${k}` === `${req.method} ${p}` && (v == null || v === req.method)
  if (req.method === 'GET' && p === '/token/inspect') return send(res, 200, { subject: `${CID}@clients`, projects: [{ projectUrlName: PROJECT, groups: [1] }], capabilities: CAPS.map(c => ({ [c]: { actions: ['READ', ...(c === 'projectsAcl' || c === 'groupsAcl' ? ['LIST'] : [])], scope: { all: {} } }, projectScope: { projects: [PROJECT] } })) })
  // classic assets
  if (R('/assets/list', 'POST')) return page(MODE === 'classic' ? assetFilter(M.ASSETS, body.filter).map(a => assetOut(a, body.aggregatedProperties)) : [], body, res)
  if (R('/assets/byids', 'POST')) { const out = []; for (const it of body.items || []) { const a = it.id != null ? M.byId.get(Number(it.id)) : M.ASSETS.find(x => x.externalId === it.externalId); if (a && MODE === 'classic') out.push(assetOut(a, body.aggregatedProperties)); else if (!body.ignoreUnknownIds) return err(res, 400, 'Asset not found', { missing: [it] }) } return send(res, 200, { items: out }) }
  if (R('/assets/search', 'POST')) { const list = MODE === 'classic' ? assetFilter(M.ASSETS, body.filter).map(a => [a, Math.max(score(a.name, body.search?.query || body.search?.name), score(a.description, body.search?.query || body.search?.description) * 0.8)]).filter(x => x[1] > 0).sort((x, y) => y[1] - x[1]).map(x => assetOut(x[0])) : []; return send(res, 200, { items: list.slice(0, Math.min(body.limit || 100, 1000)) }) }
  if (R('/assets/aggregate', 'POST')) return send(res, 200, { items: [{ count: MODE === 'classic' ? assetFilter(M.ASSETS, body.filter).length : 0 }] })
  // time series
  if (R('/timeseries/list', 'POST')) return page(tsFilter(M.TS, MODE === 'classic' ? body.filter : { ...body.filter, assetIds: undefined, assetSubtreeIds: undefined }).map(tsOut), body, res)
  if (R('/timeseries/byids', 'POST')) { const out = []; for (const it of body.items || []) { const t = resolveTsItem(it); if (t) out.push(tsOut(t)); else if (!body.ignoreUnknownIds) return err(res, 400, 'Time series not found', { missing: [it] }) } return send(res, 200, { items: out }) }
  if (R('/timeseries/search', 'POST')) { const qq = body.search?.query || body.search?.name || ''; const list = tsFilter(M.TS, MODE === 'classic' ? body.filter : {}).map(t => [t, Math.max(score(t.name, qq), score(t.externalId, qq), score(t.description, qq) * 0.8)]).filter(x => x[1] > 0).sort((x, y) => y[1] - x[1]).map(x => tsOut(x[0])); return send(res, 200, { items: list.slice(0, Math.min(body.limit || 100, 1000)) }) }
  if (R('/timeseries/aggregate', 'POST')) return send(res, 200, { items: [{ count: tsFilter(M.TS, MODE === 'classic' ? body.filter : {}).length }] })
  if (R('/timeseries/data/list', 'POST')) return dataList(body, res)
  if (R('/timeseries/data/latest', 'POST')) return latest(body, res)
  // events
  const evFilter = (list, f = {}) => { if (f.assetSubtreeIds) { const s = new Set(f.assetSubtreeIds.flatMap(x => [...subtree(x.id)])); list = list.filter(e => (e.assetIds || []).some(id => s.has(id))) } for (const k of ['type', 'subtype', 'source']) if (f[k]) list = list.filter(e => e[k] === f[k]); if (f.activeAtTime) list = list.filter(e => e.startTime <= (f.activeAtTime.max ?? Infinity) && (e.endTime ?? Infinity) >= (f.activeAtTime.min ?? 0)); return list }
  if (R('/events/list', 'POST')) return page(MODE === 'classic' ? evFilter(M.events(Date.now()), body.filter) : [], body, res)
  if (R('/events/search', 'POST')) { const list = MODE === 'classic' ? evFilter(M.events(Date.now()), body.filter).filter(e => score(e.description, body.search?.description) > 0.99) : []; return send(res, 200, { items: list.slice(0, Math.min(body.limit || 100, 1000)) }) }
  if (R('/events/aggregate', 'POST')) return send(res, 200, { items: [{ count: MODE === 'classic' ? evFilter(M.events(Date.now()), body.filter).length : 0 }] })
  // files
  const fFilter = (list, f = {}) => { if (f.assetSubtreeIds) { const s = new Set(f.assetSubtreeIds.flatMap(x => [...subtree(x.id)])); list = list.filter(x => x.assetIds.some(id => s.has(id))) } if (f.mimeType) list = list.filter(x => x.mimeType === f.mimeType); return list }
  if (R('/files/list', 'POST')) return page(MODE === 'classic' ? fFilter(M.FILES, body.filter) : [], body, res)
  if (R('/files/search', 'POST')) { if ('limit' in body) return err(res, 400, 'Unrecognized field "limit"'); return send(res, 200, { items: MODE === 'classic' ? fFilter(M.FILES, body.filter).filter(x => score(x.name, body.search?.name) > 0) : [] }) }
  if (R('/files/aggregate', 'POST')) { if ('aggregate' in body) return err(res, 400, 'Unrecognized field "aggregate"'); return send(res, 200, { items: [{ count: MODE === 'classic' ? fFilter(M.FILES, body.filter).length : 0 }] }) }
  if (R('/relationships/list', 'POST')) { const f = body.filter || {}; let list = M.RELATIONSHIPS; if (f.sourceExternalIds) list = list.filter(r => f.sourceExternalIds.includes(r.sourceExternalId)); if (f.targetExternalIds) list = list.filter(r => f.targetExternalIds.includes(r.targetExternalId)); return page(list, body, res) }
  // data modeling
  if (req.method === 'GET' && p === '/models/datamodels') return send(res, 200, { items: MODE === 'datamodel' ? [{ space: 'cdf_cdm', externalId: 'CogniteCore', version: 'v1', name: 'Cognite Core Data Model', views: [{ space: 'cdf_cdm', externalId: 'CogniteAsset', version: 'v1', properties: { name: {}, description: {}, parent: {}, root: {}, path: {}, tags: {}, aliases: {}, type: {} } }, { space: 'cdf_cdm', externalId: 'CogniteTimeSeries', version: 'v1', properties: { name: {}, description: {}, isStep: {}, type: {}, sourceUnit: {}, assets: {} } }] }] : [] })
  if (R('/models/instances/list', 'POST')) { const v = body.sources?.[0]?.source; const ns = v ? nodesOf(v) : null; if (ns == null) return err(res, 400, `View not found`); return page(ns.filter(n => match(n, body.filter)), body, res) }
  if (R('/models/instances/search', 'POST')) { const ns = nodesOf(body.view); if (ns == null) return err(res, 400, 'View not found'); const vk = `${body.view.externalId}/${body.view.version}`; const list = ns.filter(n => match(n, body.filter)).map(n => [n, body.query ? score(n.properties.cdf_cdm[vk].name, body.query) : 1]).filter(x => x[1] > 0).sort((x, y) => y[1] - x[1]).map(x => x[0]); return send(res, 200, { items: list.slice(0, Math.min(body.limit || 100, 1000)) }) }
  if (R('/models/instances/byids', 'POST')) { const v = body.sources?.[0]?.source; const ns = v ? nodesOf(v) || [] : [...nodesOf({ space: 'cdf_cdm', externalId: 'CogniteAsset', version: 'v1' }), ...nodesOf({ space: 'cdf_cdm', externalId: 'CogniteTimeSeries', version: 'v1' })]; return send(res, 200, { items: (body.items || []).map(it => ns.find(n => n.space === it.space && n.externalId === it.externalId)).filter(Boolean) }) }
  if (R('/models/instances/aggregate', 'POST')) { const ns = nodesOf(body.view) || []; return send(res, 200, { items: [{ instanceType: 'node', aggregates: [{ aggregate: 'count', property: 'externalId', value: ns.length }] }] }) }
  if (req.method !== 'GET' && !/\/(list|byids|search|aggregate|latest|query)$/.test(p)) return err(res, 403, 'Resource not found. This may also be due to insufficient access rights.', { missing: [{ [acl || 'unknownAcl']: { actions: ['WRITE'] } }] })
  return err(res, 404, `Not found: ${req.method} ${p}`)
}
const opts = process.env.SIM_TLS_CERT ? { cert: fs.readFileSync(process.env.SIM_TLS_CERT), key: fs.readFileSync(process.env.SIM_TLS_KEY) } : null
const server = (opts ? https.createServer.bind(null, opts) : http.createServer)((q, r) => handle(q, r).catch(e => err(r, 500, e.message)))
server.listen(PORT, () => console.log(`cdf-sim on ${opts ? 'https' : 'http'}://:${PORT} (project ${PROJECT}; ${MODE}; ${M.ASSETS.length} assets, ${M.TS.length} time series; caps ${CAPS.length})`))
