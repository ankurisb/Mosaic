// tools/ih-connector/ih-core.mjs — the Siemens Insights Hub (formerly MindSphere) logic behind the Mosaic connector.
//
// Pure functions + tool implementations over an injected `call(service, path, { query, method, body })` that
// performs one HTTPS request against the tenant's Insights Hub API and returns { data, headers }. No transport and
// no secrets here, so it is unit-tested against the simulator in ./sim and reused unchanged by ih-mcp.mjs.
//
// How Insights Hub models a plant, and what the tools do with it:
//   asset (Press 4, a machine, a line, a site; a tree with parents) → aspects (groups of signals, e.g. "Hydraulics")
//   → variables (pressure, temperature; with unit, data type and an optional quality code).
//   Time series are stored per asset + aspect. Every machine brand reaches the API in this same shape (MindConnect
//   and Industrial Edge translate S7, OPC UA, Modbus, Rockwell, Focas, Sinumerik … on the way in), so the tools
//   never depend on the machine type.
//
// What the AI gets, and why it can trust it:
//   * names, not ids: assets are addressed by name or path ("Pune Plant/Line 2/Press 4"); 32-character ids stay
//     inside unless asked for;
//   * quality on every value: *_qc quality codes are decoded (good / uncertain / bad); bad values never enter a mean;
//   * exact aggregates from Insights Hub's own pre-computed aggregates (count, sum, average, min, max, first, last,
//     standard deviation per interval) — chunked automatically to respect Siemens' range limits;
//   * nothing silently cut: paged reads report complete:false with the reason;
//   * every request checked against Siemens' published OpenAPI specs (spec-index.json) before it is sent, and every
//     documented GET endpoint reachable through call_api. Writes only through call_api_write, only for operations
//     the administrator listed (none by default).

import SPEC from './spec-index.json' with { type: 'json' }

// ---- configuration (defaults; every one can be overridden — see ih-mcp.mjs and the Mosaic form) ---------------
export const DEFAULTS = {
  page_size: 100,            // assets/types/aspects per list call
  asset_scan_cap: 50000,     // assets read to build the name → id map
  asset_cache_s: 300,        // how long the asset list and aspects are reused
  ts_page: 2000,             // time series records per call (Siemens' maximum is 2000)
  history_cap: 100000,       // records read for one asset+aspect in one history call
  agg_max_items: 200,        // aggregates per call (Siemens' maximum is 200)
  agg_range_minute_h: 48,    // Siemens' maximum range for minute aggregates
  agg_range_hour_d: 30,      // … hour aggregates
  agg_range_day_d: 365,      // … day/week/month aggregates
  agg_assets: 20,            // assets in one get_aggregates call
  current_assets: 50,        // assets in one get_current_values call
  event_page: 500,           // events per call (Siemens' maximum is 500)
  event_cap: 10000,          // events read for one search
  agent_cap: 2000,           // agents read for the connectivity view
  case_cap: 5000,
  max_response_kb: 4096,     // largest answer call_api returns inline
  qc_mode: 'auto',           // quality codes: auto | opcua | opcda
  api_deny: 'oauthauthorizationserver,technicaltokenmanager,identitymanagement',   // services call_api may not reach
  write_ops: '',             // operationIds call_api_write may run (comma-separated; empty = no writes at all)
}

export function configFrom(env = {}) {
  const c = { ...DEFAULTS }
  for (const k of Object.keys(DEFAULTS)) {
    const v = env[`IH_${k.toUpperCase()}`]
    if (v == null || String(v).trim() === '') continue
    c[k] = typeof DEFAULTS[k] === 'number' ? Number(v) : String(v).trim()
  }
  // clamp to what Siemens allows and to sane ranges
  c.ts_page = clampInt(c.ts_page, 1, 2000, 2000)
  c.agg_max_items = clampInt(c.agg_max_items, 1, 200, 200)
  c.event_page = clampInt(c.event_page, 1, 500, 500)
  c.page_size = clampInt(c.page_size, 1, 1000, 100)
  c.agg_range_minute_h = clampInt(c.agg_range_minute_h, 1, 48, 48)
  c.agg_range_hour_d = clampInt(c.agg_range_hour_d, 1, 30, 30)
  c.agg_range_day_d = clampInt(c.agg_range_day_d, 1, 365, 365)
  for (const k of ['asset_scan_cap', 'asset_cache_s', 'history_cap', 'agg_assets', 'current_assets', 'event_cap', 'agent_cap', 'case_cap', 'max_response_kb'])
    c[k] = clampInt(c[k], 0, 10_000_000, DEFAULTS[k])
  if (!['auto', 'opcua', 'opcda'].includes(c.qc_mode)) c.qc_mode = 'auto'
  return c
}

// ---- validation ----------------------------------------------------------------------------------
function bad(msg) { return Object.assign(new Error(msg), { code: -32602 }) }
const clampInt = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.floor(n))) : d }
export const ID32 = /^[a-f0-9]{32}$/
const REF = /^[^\u0000-\u001f"<>]{1,400}$/
const NAME = /^[A-Za-z0-9_]{1,64}$/            // aspect and variable names (Siemens' own pattern)
export function ref(v, what = 'asset') {
  const s = String(v ?? '').trim()
  if (!REF.test(s)) throw bad(`"${s.slice(0, 60)}" is not a valid ${what} name, path or id`)
  return s
}
export function varName(v, what = 'variable') {
  const s = String(v ?? '').trim()
  if (!NAME.test(s)) throw bad(`"${s.slice(0, 64)}" is not a valid ${what} name (letters, digits and _ only, as Insights Hub requires)`)
  return s
}

// Times: ISO 8601 (2026-12-01, 2026-12-01T06:00:00Z, with offset) or relative: now, today, yesterday, -15m, -24h,
// -7d, -2w, -3mo, -1y. Relative times are turned into UTC ISO here, so Siemens always gets an absolute time.
const REL = /^-(\d{1,6})\s*(s|sec|m|min|h|hr|d|day|w|wk|mo|month|y|yr)s?$/i
export function isoTime(v, name, now = Date.now()) {
  const s = String(v ?? '').trim()
  if (!s) throw bad(`${name} is required (an ISO date such as 2026-12-01T06:00:00Z, or -7d, -24h, today, now)`)
  const low = s.toLowerCase()
  if (low === 'now') return new Date(now).toISOString()
  if (low === 'today' || low === 'yesterday') { const d = new Date(now); d.setUTCHours(0, 0, 0, 0); if (low === 'yesterday') d.setUTCDate(d.getUTCDate() - 1); return d.toISOString() }
  const m = REL.exec(s)
  if (m) {
    const n = Number(m[1]), u = m[2].toLowerCase()
    const d = new Date(now)
    if (u === 'mo' || u === 'month') d.setUTCMonth(d.getUTCMonth() - n)
    else if (u === 'y' || u === 'yr') d.setUTCFullYear(d.getUTCFullYear() - n)
    else d.setTime(now - n * ({ s: 1, sec: 1, m: 60, min: 60, h: 3600, hr: 3600, d: 86400, day: 86400, w: 604800, wk: 604800 }[u]) * 1000)
    return d.toISOString()
  }
  if (!/^\d{4}-\d{2}-\d{2}([T ][\d:.]+)?(Z|[+-]\d{2}:?\d{2})?$/.test(s) || Number.isNaN(Date.parse(s))) throw bad(`${name} "${s.slice(0, 40)}" is not a time (use an ISO date like 2026-12-01T06:00:00Z, or -7d, -24h, today, now)`)
  return new Date(Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) || s.length === 10 ? s : s + 'Z')).toISOString()
}

// ---- Insights Hub errors → cause and what to do ---------------------------------------------------------
export function ihError(status, body, what = '') {
  let m = ''
  try {
    const j = typeof body === 'string' ? JSON.parse(body) : body
    m = [].concat(j?.errors?.map(e => `${e.message || ''}${e.code ? ` [${e.code}]` : ''}`) || j?.message || j?.error_description || j?.error || []).join(' ')
  } catch { m = String(body || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() }
  m = m.slice(0, 400)
  const at = what ? ` (${what})` : ''
  if (status === 401) return `Insights Hub refused the sign-in${at}: the token is missing, expired or not valid for this tenant. Check the client id and secret of the technical user (or app credentials) in the connection.${m ? ' ' + m : ''}`
  if (status === 403) return `Insights Hub: the technical user is not allowed to read this${at}. Give it the read roles for this service in Insights Hub (Settings → Roles), or ask the tenant admin for access to this asset.${m ? ' ' + m : ''}`
  if (status === 404) return `Insights Hub: not found${at}.${m ? ' ' + m : ''} Check the name or search for it first.`
  if (status === 429) return `Insights Hub rate limit reached${at}. Mosaic already retried with back-off; ask for a shorter range or fewer assets, or lower the connection's parallel requests.${m ? ' ' + m : ''}`
  if (status === 400) return `Insights Hub rejected the request${at}: ${m || 'bad request'}`
  if (status >= 500) return `Insights Hub is not answering properly${at} (HTTP ${status}): ${m || 'service unavailable'}. Try again shortly.`
  return `Insights Hub HTTP ${status}${at}: ${m || 'no detail'}`
}

// ---- quality codes --------------------------------------------------------------------------------
// Insights Hub stores a variable's quality in "<variable>_qc". No code means good (Siemens' rule). Codes follow
// OPC UA status codes, as numbers or 8-digit hex text such as "80000000" (top two bits: 00 good, 01 uncertain, 10 bad; 0 = good) or, for values 1–255, OPC DA (192+ good,
// 64–191 uncertain, < 64 bad). qc_mode forces one reading when a site uses the other.
export function qcClass(qc, mode = 'auto') {
  if (qc == null || qc === '') return 'good'
  let n = typeof qc === 'number' ? qc : /^0x/i.test(String(qc)) ? parseInt(String(qc), 16) : /^[0-9a-f]{8}$/i.test(String(qc)) ? parseInt(String(qc), 16) : Number(qc)
  if (!Number.isFinite(n)) return 'uncertain'
  // auto: 0 is OPC UA "Good" (Insights Hub's usual code); 1–255 are read as OPC DA; larger values as OPC UA.
  const da = mode === 'opcda' || (mode === 'auto' && n > 0 && n <= 255)
  if (da) return n >= 192 ? 'good' : n >= 64 ? 'uncertain' : 'bad'
  const top = (n >>> 30) & 3
  return top === 0 ? 'good' : top === 1 ? 'uncertain' : 'bad'
}

const round = x => Math.round(x * 1e6) / 1e6
export function stats(rows, variable, mode) {
  let n = 0, badN = 0, unc = 0, sum = 0, min = Infinity, max = -Infinity, minT = null, maxT = null, first = null, last = null
  for (const r of rows) {
    if (!(variable in r)) continue
    if (!first) first = r._time; last = r._time
    const q = qcClass(r[`${variable}_qc`], mode)
    if (q === 'bad') { badN++; continue }
    if (q === 'uncertain') unc++
    const v = r[variable]
    if (typeof v === 'number' && Number.isFinite(v)) { n++; sum += v; if (v < min) { min = v; minT = r._time } if (v > max) { max = v; maxT = r._time } }
  }
  return { values: n + badN, good_numeric: n, bad: badN, ...(unc ? { uncertain: unc } : {}), ...(n ? { min, min_time: minT, max, max_time: maxT, mean: round(sum / n), mean_basis: 'each stored value once (use get_aggregates for Insights Hub\'s interval averages)' } : {}), first, last }
}

// ---- spec index: validation and discovery -------------------------------------------------------------
const OPS = []   // { key, service, version, m, p, re, names, op }
for (const [key, s] of Object.entries(SPEC)) {
  for (const op of s.ops) {
    const names = []
    const re = new RegExp('^' + op.p.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{([^}]+)\\?\}/g, (_m, n) => { names.push(n); return n === 'filepath' ? '(.+)' : '([^/]+)' }) + '/?$')
    OPS.push({ key, service: s.service, version: s.version, m: op.m, p: op.p, re, names, op })
  }
}
export const SERVICES = [...new Set(Object.values(SPEC).map(s => s.service))].sort()
// Where the newest published version is not the one the tools are written for (iotfile v4 is a different model).
export const PREFERRED = { iotfile: 'v3' }
export function latestVersion(service) {
  if (PREFERRED[service]) return PREFERRED[service]
  const vs = Object.values(SPEC).filter(s => s.service === service).map(s => s.version).sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))
  return vs[0] || 'v3'
}
export function findOp(service, version, method, path) {
  const p = '/' + String(path || '').replace(/^\/+/, '').split('?')[0]
  const cands = OPS.filter(o => o.service === service && (!version || o.version === version) && o.m === method)
  // exact (non-templated) paths win over templated ones: /assets/root before /assets/{id}
  const hit = cands.filter(o => o.re.test(p)).sort((a, b) => a.names.length - b.names.length)[0]
  return hit || null
}
export function checkRequest(service, version, method, path, query = {}) {
  if (!SERVICES.includes(service)) throw bad(`"${service}" is not an Insights Hub service Mosaic knows. Known: ${SERVICES.join(', ')}`)
  const o = findOp(service, version, method, path)
  if (!o) {
    const sample = OPS.filter(x => x.service === service && x.m === method).slice(0, 12).map(x => `${x.version} ${x.p}`).join(', ')
    throw bad(`${method} ${path} is not a documented ${service} endpoint${version ? ` in ${version}` : ''}. Documented ${method} paths: ${sample || 'none'}. Use list_endpoints.`)
  }
  const allowed = new Map(o.op.q.filter(x => x.in === 'q').map(x => [x.n, x]))
  for (const [k, v] of Object.entries(query || {})) {
    if (v == null || v === '') continue
    const d = allowed.get(k)
    if (!d) throw bad(`"${k}" is not a parameter of ${method} ${o.p}. Allowed: ${[...allowed.keys()].join(', ') || 'none'}`)
    if (d.e && !d.e.includes(String(v)) && !d.e.map(String).map(s => s.toLowerCase()).includes(String(v).toLowerCase())) throw bad(`${k} must be one of ${d.e.join(', ')}`)
    if (d.max != null && Number(v) > d.max) throw bad(`${k} may be at most ${d.max}`)
  }
  for (const d of o.op.q.filter(x => x.in === 'q' && x.r)) if (query?.[d.n] == null || query[d.n] === '') throw bad(`${method} ${o.p} needs the parameter "${d.n}"`)
  return o
}

// ---- tools ----------------------------------------------------------------------------------------
const assetArg = { type: 'string', description: 'Asset name (e.g. "Press 4"), path ("Pune Plant/Line 2/Press 4") or 32-character asset id.' }
const timeDesc = 'ISO time (2026-12-01T06:00:00Z) or relative: -15m, -24h, -7d, -2w, -3mo, today, yesterday, now. UTC.'
export const TOOLS = [
  { name: 'connection_info', description: 'Which Insights Hub tenant and region this connection reads, the API versions in use, the technical user\'s roles, and how many assets, asset types and connected gateways there are. Call first when unsure.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'search_assets', description: 'Find assets by name (contains, case-insensitive), asset type (including inherited types), parent, or text in the description. Returns name, path, type and id. Use it to find the exact asset before reading values.',
    inputSchema: { type: 'object', properties: {
      name: { type: 'string', description: 'Text the asset name contains, e.g. "press", "CNC 12".' },
      type: { type: 'string', description: 'Asset type id or name, e.g. "core.basicasset" or "CNC machine". Matches inherited types too.' },
      parent: assetArg,
      text: { type: 'string', description: 'Text in the description.' },
      limit: { type: 'number', description: '1–1000, default 100.' } }, additionalProperties: false } },
  { name: 'browse_assets', description: 'Walk the asset hierarchy: the top level (below the tenant\'s root asset) or the children of an asset, each with its type and how many children it has.',
    inputSchema: { type: 'object', properties: { asset: { ...assetArg, description: 'Parent asset (blank = top level).' }, depth: { type: 'number', description: 'Levels to expand, 1–5 (default 1).' } }, additionalProperties: false } },
  { name: 'get_asset', description: 'Everything about one asset: path, type, location, time zone, static values, and every aspect with its variables (unit, data type, whether it has a quality code). Needed before reading time series, to know the aspect and variable names.',
    inputSchema: { type: 'object', properties: { asset: assetArg }, required: ['asset'], additionalProperties: false } },
  { name: 'list_assets', description: 'Every asset as a flat list (key = path, label = name, with type and parent), page by page. Used to build Mosaic\'s asset map; for questions prefer search_assets or browse_assets.',
    inputSchema: { type: 'object', properties: { page: { type: 'number' }, limit: { type: 'number', description: '1–1000, default 1000.' } }, additionalProperties: false } },
  { name: 'list_asset_types', description: 'Asset types (machine classes such as "CNC machine", "Pump", "Energy meter") and aspect types with their variables. Use to understand the model or to search every asset of one kind.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Text the type name contains.' }, kind: { type: 'string', enum: ['asset', 'aspect'], description: 'Default asset.' } }, additionalProperties: false } },
  { name: 'get_current_values', description: 'Latest values of the time-series variables of up to 50 assets (all dynamic aspects, or one aspect / some variables), with time, unit, quality and age. Uses Insights Hub\'s latest-value read and falls back to the latest record.',
    inputSchema: { type: 'object', properties: {
      assets: { type: 'array', items: { type: 'string' }, description: 'Asset names, paths or ids.' },
      aspect: { type: 'string', description: 'Aspect name (default: every time-series aspect of each asset).' },
      variables: { type: 'array', items: { type: 'string' }, description: 'Variable names (default all).' } }, required: ['assets'], additionalProperties: false } },
  { name: 'get_history', description: 'Stored time series of one asset + aspect over a period: every record (paged automatically; partial results say so) with quality, plus per-variable stats (min/max with time, mean of good values, bad count). For averages/totals per hour or day over long periods use get_aggregates.',
    inputSchema: { type: 'object', properties: {
      asset: assetArg, aspect: { type: 'string', description: 'Aspect name (see get_asset).' },
      variables: { type: 'array', items: { type: 'string' } },
      from: { type: 'string', description: timeDesc }, to: { type: 'string', description: timeDesc + ' Default now.' },
      max_records: { type: 'number', description: 'Most records to read (default 20,000; up to the connection\'s history cap).' },
      include_records: { type: 'boolean', description: 'Return the records themselves (default true when ≤ 2,000, else stats only plus the first/last 100).' } }, required: ['asset', 'aspect', 'from'], additionalProperties: false } },
  { name: 'get_aggregates', description: 'Insights Hub\'s pre-computed aggregates per interval (minute, hour, day, week, month) for one aspect of up to 20 assets: count good/uncertain/bad, sum, average, min and max with time, first, last, standard deviation. Exact and cheap: use it for "average / max / total per day last month", daily profiles and fleet comparisons. Long ranges are split automatically to stay within Siemens\' limits.',
    inputSchema: { type: 'object', properties: {
      assets: { type: 'array', items: { type: 'string' } }, aspect: { type: 'string' },
      variables: { type: 'array', items: { type: 'string' } },
      from: { type: 'string', description: timeDesc }, to: { type: 'string', description: timeDesc + ' Default now.' },
      interval: { type: 'string', description: '15m, 1h, 1d, 1w, 1mo — or hour, day, week, month (default: chosen from the range).' },
      total: { type: 'boolean', description: 'Also combine all intervals into one overall figure per variable (default true).' } }, required: ['assets', 'aspect', 'from'], additionalProperties: false } },
  { name: 'search_events', description: 'Events and alarms (MindConnect, rules, applications, custom event types) by asset (including everything under it), type, severity, source, code, acknowledged state and time range; with counts by type, severity and asset.',
    inputSchema: { type: 'object', properties: {
      asset: { ...assetArg, description: 'Asset the event is attached to.' },
      under: { ...assetArg, description: 'Parent asset: events of its direct children.' },
      type: { type: 'string', description: 'Event type id (see list_event_types).' },
      severity: { type: 'number', description: 'Severity value as the site uses it (Insights Hub standard: 20 error, 30 warning, 40 information).' },
      source: { type: 'string' }, code: { type: 'string' }, acknowledged: { type: 'boolean' },
      text: { type: 'string', description: 'Text in the description (checked after reading).' },
      from: { type: 'string', description: timeDesc + ' Default -7d.' }, to: { type: 'string', description: timeDesc + ' Default now.' },
      history: { type: 'boolean', description: 'Include every update of an event, not only the latest (default false).' },
      limit: { type: 'number', description: 'Events to return (default 200; counts cover everything read).' } }, additionalProperties: false } },
  { name: 'list_event_types', description: 'Event types defined in the tenant (standard and custom) with their fields.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, additionalProperties: false } },
  { name: 'get_connectivity', description: 'The MindConnect / Industrial Edge gateways (agents) feeding Insights Hub: which asset each belongs to, online or offline and since when, onboarding state, and the data sources and data points each reads (protocol, address, reading cycle). Answers "which machines stopped sending data".',
    inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['online', 'offline', 'any'], description: 'Default any.' }, name: { type: 'string' }, details: { type: 'boolean', description: 'Include data sources and data points (default false).' } }, additionalProperties: false } },
  { name: 'search_cases', description: 'Case management (maintenance cases and work items, the successor of Insights Hub work orders): by status, priority, asset, type, text and time; with comments on request.',
    inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['OPEN', 'INPROGRESS', 'ONHOLD', 'DONE'] }, priority: { type: 'string', enum: ['EMERGENCY', 'HIGH', 'MEDIUM', 'LOW'] }, asset: assetArg, type: { type: 'string', enum: ['PLANNED', 'INCIDENT', 'ANNOTATION', 'PREDICTIVE'] }, text: { type: 'string' }, from: { type: 'string', description: timeDesc }, comments: { type: 'boolean' }, limit: { type: 'number' } }, additionalProperties: false } },
  { name: 'list_files', description: 'Files attached to an asset in Insights Hub\'s IoT file store (manuals, recipes, reports, exports): name, path, size, type, updated.',
    inputSchema: { type: 'object', properties: { asset: assetArg, path: { type: 'string', description: 'Folder or name prefix.' }, limit: { type: 'number' } }, required: ['asset'], additionalProperties: false } },
  { name: 'get_bulk_history', description: 'High-frequency time series (vibration, fast process data) stored with Insights Hub\'s bulk service (IoT TS Bulk) for one asset + aspect. Use when get_history returns nothing for a fast signal.',
    inputSchema: { type: 'object', properties: { asset: assetArg, aspect: { type: 'string' }, variables: { type: 'array', items: { type: 'string' } }, from: { type: 'string', description: timeDesc }, to: { type: 'string', description: timeDesc }, max_records: { type: 'number' } }, required: ['asset', 'aspect', 'from', 'to'], additionalProperties: false } },
  { name: 'list_endpoints', description: 'Every Insights Hub API Mosaic can reach (from Siemens\' published OpenAPI specs): services, versions, and for a service its endpoints with parameters. Use with call_api for anything the other tools do not cover (data lake, usage, notifications, rules, remote services …).',
    inputSchema: { type: 'object', properties: { service: { type: 'string' }, search: { type: 'string', description: 'Text in the path or summary.' } }, additionalProperties: false } },
  { name: 'call_api', description: 'Call any documented Insights Hub GET endpoint (read-only). The request is checked against Siemens\' spec first: service, path and parameters must be documented. Paths relative to the service, e.g. service "assetmanagement", path "/assets/{id}/variables".',
    inputSchema: { type: 'object', properties: { service: { type: 'string' }, version: { type: 'string', description: 'e.g. v3 (default: the connection\'s version for the service).' }, path: { type: 'string' }, query: { type: 'object', additionalProperties: true } }, required: ['service', 'path'], additionalProperties: false } },
  { name: 'call_api_write', description: 'Run a documented Insights Hub operation that changes data (POST/PUT/PATCH/DELETE). Only operations the administrator listed for this connection are allowed; by default none are. Each use is audited.',
    inputSchema: { type: 'object', properties: { service: { type: 'string' }, version: { type: 'string' }, method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE'] }, path: { type: 'string' }, query: { type: 'object', additionalProperties: true }, body: { type: 'object', additionalProperties: true } }, required: ['service', 'method', 'path'], additionalProperties: false } },
]
export const WRITE_TOOLS = new Set(['call_api_write'])

// interval "15m" → { unit, value, ms }
const UNIT = { m: 'minute', min: 'minute', h: 'hour', hr: 'hour', d: 'day', day: 'day', w: 'week', wk: 'week', mo: 'month', month: 'month' }
const UNIT_MS = { minute: 60e3, hour: 3600e3, day: 86400e3, week: 604800e3, month: 2629800e3 }
const WORDS = { minute: '1m', minutely: '1m', hour: '1h', hourly: '1h', day: '1d', daily: '1d', week: '1w', weekly: '1w', month: '1mo', monthly: '1mo' }
export function parseInterval(s0) {
  const w = String(s0 || '').trim().toLowerCase()
  const s = WORDS[w] || w.replace(/^(\d{1,3})\s*(minute|hour|day|week|month)s?$/, (_m, n, u) => `${n}${{ minute: 'm', hour: 'h', day: 'd', week: 'w', month: 'mo' }[u]}`)
  const m = /^(\d{1,3})\s*(m|min|h|hr|d|day|w|wk|mo|month)s?$/i.exec(s)
  if (!m) throw bad(`interval "${String(s0).slice(0, 20)}" is not understood (use 15m, 1h, 1d, 1w, 1mo, or minute/hour/day/week/month)`)
  const unit = UNIT[m[2].toLowerCase()], value = Number(m[1])
  const max = { minute: 60, hour: 24, day: 31, week: 52, month: 12 }[unit]
  if (value < 1 || value > max) throw bad(`interval ${value} ${unit} is outside what Insights Hub supports (1–${max} ${unit}s)`)
  return { unit, value, ms: UNIT_MS[unit] * value }
}
export function autoInterval(fromMs, toMs) {
  const span = toMs - fromMs
  if (span <= 2 * 3600e3) return parseInterval('1m')
  if (span <= 48 * 3600e3) return parseInterval('15m')
  if (span <= 14 * 86400e3) return parseInterval('1h')
  return parseInterval('1d')
}
// Split [from, to] into windows that respect Siemens' range limit for the unit and the 200-per-call cap.
export function aggWindows(fromMs, toMs, iv, cfg) {
  const rangeLimit = iv.unit === 'minute' ? cfg.agg_range_minute_h * 3600e3 : iv.unit === 'hour' ? cfg.agg_range_hour_d * 86400e3 : cfg.agg_range_day_d * 86400e3
  const step = Math.max(iv.ms, Math.min(rangeLimit, iv.ms * cfg.agg_max_items))
  const out = []
  for (let a = fromMs; a < toMs; a += step) out.push([a, Math.min(toMs, a + step)])
  return out
}

export function makeTools({ call, now = () => Date.now(), cfg = configFrom({}), info = async () => ({}) }) {
  const C = cfg
  const versions = {}
  const ver = svc => versions[svc] || (versions[svc] = C[`version_${svc}`] || latestVersion(svc))
  async function req(service, path, query = {}, opts = {}) {
    const method = opts.method || 'GET'
    const v = opts.version || ver(service)
    checkRequest(service, v, method, path, query)
    return call(service, path, { query, method, body: opts.body, version: v })
  }
  const emb = (d, k) => (d && d._embedded && Array.isArray(d._embedded[k])) ? d._embedded[k] : []

  // ---- asset cache: id → asset, with paths --------------------------------------------------------
  let cache = null   // { at, byId: Map, list, complete, rootId }
  async function assets(force = false) {
    if (!force && cache && now() - cache.at < C.asset_cache_s * 1000) return cache
    const byId = new Map(); let page = 0, complete = true, rootId = null
    try { const r = await req('assetmanagement', '/assets/root'); rootId = r.data?.assetId || null; if (rootId) byId.set(rootId, r.data) } catch { /* root not readable: fine */ }
    for (;;) {
      const r = await req('assetmanagement', '/assets', { page, size: C.page_size })
      const list = emb(r.data, 'assets')
      for (const a of list) byId.set(a.assetId, a)
      const p = r.data?.page
      if (!list.length || !p || page + 1 >= (p.totalPages ?? 0)) break
      page++
      if (byId.size >= C.asset_scan_cap) { complete = false; break }
    }
    const pathOf = new Map()
    const path = (id, guard = 0) => {
      if (pathOf.has(id)) return pathOf.get(id)
      const a = byId.get(id); if (!a) return ''
      const par = a.parentId && a.parentId !== rootId && byId.has(a.parentId) && guard < 50 ? path(a.parentId, guard + 1) : ''
      const p = a.assetId === rootId ? '' : (par ? `${par}/${a.name}` : a.name)
      pathOf.set(id, p); return p
    }
    const list = [...byId.values()].filter(a => a.assetId !== rootId).map(a => ({ ...a, path: path(a.assetId) }))
    const children = new Map()
    for (const a of list) { const k = a.parentId || ''; if (!children.has(k)) children.set(k, []); children.get(k).push(a) }
    cache = { at: now(), byId: new Map(list.map(a => [a.assetId, a])), list, complete, rootId, children }
    return cache
  }
  async function resolve(r0, { many = false } = {}) {
    const r = ref(r0)
    const c = await assets()
    if (ID32.test(r)) { const a = c.byId.get(r); if (a) return a; const d = await req('assetmanagement', `/assets/${r}`); return { ...d.data, path: d.data.name } }
    const low = r.toLowerCase()
    let hits = c.list.filter(a => a.path.toLowerCase() === low)
    if (!hits.length) hits = c.list.filter(a => a.name.toLowerCase() === low)
    if (!hits.length) hits = c.list.filter(a => a.path.toLowerCase().endsWith('/' + low))
    if (!hits.length && !c.complete) {
      const d = await req('assetmanagement', '/assets', { filter: JSON.stringify({ name: r }), size: 20 })
      hits = emb(d.data, 'assets').map(a => ({ ...a, path: a.name }))
    }
    if (hits.length === 1 || (many && hits.length)) return many ? hits : hits[0]
    if (!hits.length) {
      const near = c.list.filter(a => a.name.toLowerCase().includes(low)).slice(0, 8).map(a => a.path)
      throw bad(`no asset named "${r}".${near.length ? ` Did you mean: ${near.join('; ')}?` : ' Use search_assets.'}`)
    }
    throw bad(`"${r}" matches ${hits.length} assets: ${hits.slice(0, 8).map(a => a.path).join('; ')}. Give the path.`)
  }
  const aspectCache = new Map()
  async function aspects(a) {
    const hit = aspectCache.get(a.assetId)
    if (hit && now() - hit.at < C.asset_cache_s * 1000) return hit.list
    const list = []; let page = 0
    for (;;) {
      const r = await req('assetmanagement', `/assets/${a.assetId}/aspects`, { page, size: C.page_size })
      list.push(...emb(r.data, 'aspects'))
      const p = r.data?.page
      if (!p || page + 1 >= (p.totalPages ?? 0)) break
      page++
    }
    aspectCache.set(a.assetId, { at: now(), list }); return list
  }
  const isDynamic = asp => String(asp.category || '').toLowerCase() === 'dynamic'
  async function aspectOf(a, name) {
    const list = await aspects(a)
    const n = varName(name, 'aspect')
    const hit = list.find(x => x.name === n) || list.find(x => x.name.toLowerCase() === n.toLowerCase())
    if (!hit) throw bad(`asset "${a.path}" has no aspect "${n}". Its aspects: ${list.map(x => `${x.name}${isDynamic(x) ? '' : ' (static)'}`).join(', ') || 'none'}`)
    return hit
  }
  function pickVars(asp, vars) {
    const all = (asp.variables || []).map(v => v.name)
    if (!vars || !vars.length) return { names: all, defs: asp.variables || [] }
    const names = vars.map(v => varName(v))
    const missing = names.filter(n => !all.includes(n))
    if (missing.length) throw bad(`aspect "${asp.name}" has no variable ${missing.join(', ')}. It has: ${all.join(', ')}`)
    return { names, defs: (asp.variables || []).filter(v => names.includes(v.name)) }
  }
  const unitsOf = defs => Object.fromEntries(defs.filter(d => d.unit).map(d => [d.name, d.unit]))
  const brief = a => ({ name: a.name, path: a.path, type: a.typeId, id: a.assetId })

  // ---- paged time series read ------------------------------------------------------------------------
  async function tsRead(service, a, asp, names, fromIso, toIso, cap) {
    const rows = []; let from = fromIso, complete = true, reason = '', calls = 0
    const select = names.length ? names.flatMap(n => [n, ...((asp.variables || []).find(v => v.name === n)?.qualityCode ? [`${n}_qc`] : [])]).join(',') : undefined
    for (;;) {
      const limit = Math.min(C.ts_page, cap - rows.length)
      if (limit <= 0) { complete = false; reason = `stopped after ${rows.length} records (max_records)`; break }
      const q = service === 'iottsbulk' ? { from, to: toIso, limit, select } : { from, to: toIso, limit, select, sort: 'asc' }
      const path = service === 'iottsbulk' ? `/timeseries/${a.assetId}/${asp.name}` : `/timeseries/${a.assetId}/${asp.name}`
      const r = await req(service, path, q)
      calls++
      const page = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.records) ? r.data.records : []
      rows.push(...page)
      const more = page.length >= limit || /rel="?next/i.test(String(r.headers?.link || ''))
      if (!more || !page.length) break
      from = page[page.length - 1]._time   // "from" is exclusive: no duplicate
      if (calls > 10000) { complete = false; reason = 'too many pages'; break }
    }
    return { rows, complete, reason, calls }
  }

  const H = {
    async connection_info() {
      const i = await info()
      const c = await assets()
      const types = await req('assetmanagement', '/assettypes', { size: 1, includeShared: true }).then(r => r.data?.page?.totalElements ?? null).catch(e => `not readable: ${e.message.slice(0, 80)}`)
      const agents = await req('agentmanagement', '/agents', { size: 1 }).then(r => r.data?.page?.totalElements ?? r.data?.totalElements ?? null).catch(e => `not readable: ${e.message.slice(0, 80)}`)
      return { ...i, assets: c.list.length, assets_complete: c.complete, asset_types: types, gateways: agents, versions: Object.fromEntries(['assetmanagement', 'iottimeseries', 'iottsaggregates', 'eventmanagement', 'agentmanagement', 'casemanagement', 'iotfile', 'iottsbulk'].map(s => [s, ver(s)])), top_level: (c.children.get(c.rootId || '') || c.children.get('') || []).slice(0, 50).map(a => a.name) }
    },

    async search_assets(a) {
      const c = await assets()
      const limit = clampInt(a.limit, 1, 1000, 100)
      let list = c.list
      if (a.name) { const t = String(a.name).toLowerCase(); list = list.filter(x => x.name.toLowerCase().includes(t)) }
      if (a.text) { const t = String(a.text).toLowerCase(); list = list.filter(x => String(x.description || '').toLowerCase().includes(t)) }
      if (a.parent) { const p = await resolve(a.parent); list = list.filter(x => x.path.startsWith(p.path + '/')) }
      if (a.type) {
        const t = ref(a.type, 'type')
        let ids = null
        try {   // types by id, or by name → id, inherited included (hasType)
          const tr = await req('assetmanagement', '/assettypes', { filter: JSON.stringify({ or: { id: t, name: t } }), size: 50, includeShared: true })
          const ts = emb(tr.data, 'assettypes')
          const want = ts.length ? ts.map(x => x.id) : [t]
          ids = new Set()
          for (const w of want) {
            const d = await req('assetmanagement', '/assets', { filter: JSON.stringify({ hasType: w }), size: C.page_size, basicFieldsOnly: true })
            for (const x of emb(d.data, 'assets')) ids.add(x.assetId)
          }
        } catch { ids = null }
        const tl = t.toLowerCase()
        list = ids ? list.filter(x => ids.has(x.assetId)) : list.filter(x => String(x.typeId).toLowerCase().includes(tl))
      }
      return { matches: list.length, assets: list.slice(0, limit).map(x => ({ ...brief(x), description: x.description || undefined })), complete: c.complete, ...(list.length > limit ? { note: `showing ${limit} of ${list.length}` } : {}) }
    },

    async browse_assets(a) {
      const c = await assets()
      const depth = clampInt(a.depth, 1, 5, 1)
      const start = a.asset ? await resolve(a.asset) : null
      const kids = id => c.children.get(id) || []
      const top = start ? kids(start.assetId) : (kids(c.rootId || '').length ? kids(c.rootId || '') : kids(''))
      const walk = (x, d) => ({ name: x.name, type: x.typeId, path: x.path, children: kids(x.assetId).length, ...(d < depth && kids(x.assetId).length ? { items: kids(x.assetId).slice(0, 500).map(k => walk(k, d + 1)) } : {}) })
      return { at: start ? start.path : '(top level)', items: top.slice(0, 1000).map(x => walk(x, 1)), ...(top.length > 1000 ? { note: `first 1000 of ${top.length}` } : {}) }
    },

    async get_asset(a) {
      const x = await resolve(a.asset)
      const d = (await req('assetmanagement', `/assets/${x.assetId}`)).data || x
      const asp = await aspects(x)
      return {
        ...brief(x), description: d.description || undefined, location: d.location || undefined, timezone: d.timezone || undefined, twin: d.twinType || undefined,
        static_values: (d.variables || []).length ? Object.fromEntries(d.variables.map(v => [v.name, v.value])) : undefined,
        aspects: asp.map(s => ({ name: s.name, kind: isDynamic(s) ? 'time series' : 'static', type: s.aspectTypeId, variables: (s.variables || []).map(v => ({ name: v.name, type: v.dataType, unit: v.unit || undefined, quality_code: v.qualityCode || undefined, ...(v.value != null ? { value: v.value } : {}) })) })),
        children: (( await assets()).children.get(x.assetId) || []).length,
      }
    },

    async list_assets(a) {
      const c = await assets()
      const limit = clampInt(a.limit, 1, 1000, 1000), page = clampInt(a.page, 1, 100000, 1)
      const slice = c.list.slice((page - 1) * limit, page * limit)
      return { page, assets: slice.map(x => ({ key: x.path, label: x.name, type: x.typeId, location: x.path.includes('/') ? x.path.split('/').slice(0, -1).join(' / ') : undefined, aliases: x.description && x.description.length <= 80 ? [x.description] : undefined })), more: page * limit < c.list.length }
    },

    async list_asset_types(a) {
      const kind = a.kind === 'aspect' ? 'aspecttypes' : 'assettypes'
      const out = []; let page = 0
      const t = a.name ? String(a.name).toLowerCase() : ''
      for (;;) {
        const r = await req('assetmanagement', `/${kind}`, { page, size: C.page_size, includeShared: true })
        out.push(...emb(r.data, kind))
        const p = r.data?.page
        if (!p || page + 1 >= (p.totalPages ?? 0) || out.length >= 5000) break
        page++
      }
      const list = out.filter(x => !t || String(x.name).toLowerCase().includes(t) || String(x.id).toLowerCase().includes(t))
      return { kind: a.kind === 'aspect' ? 'aspect' : 'asset', count: list.length, types: list.slice(0, 500).map(x => kind === 'assettypes'
        ? { id: x.id, name: x.name, parent: x.parentTypeId, description: x.description || undefined, aspects: (x.aspects || []).map(s => s.name) }
        : { id: x.id, name: x.name, category: x.category, variables: (x.variables || []).map(v => ({ name: v.name, type: v.dataType, unit: v.unit || undefined })) }) }
    },

    async get_current_values(a) {
      const refs = [].concat(a.assets || []).slice(0, C.current_assets)
      if (!refs.length) throw bad('give at least one asset')
      const out = []
      await Promise.all(refs.map(async r => {
        let x
        try { x = await resolve(r) } catch (e) { out.push({ asset: String(r), error: e.message }); return }
        const asps = a.aspect ? [await aspectOf(x, a.aspect)] : (await aspects(x)).filter(isDynamic)
        for (const asp of asps) {
          const { names, defs } = pickVars(asp, a.aspect ? a.variables : undefined)
          const select = names.length ? names.join(',') : undefined
          let rows = []
          try { rows = (await req('iottimeseries', `/timeseries/${x.assetId}/${asp.name}`, { latestValue: true, select })).data || [] } catch (e) { if (!/HTTP 400|rejected/.test(e.message)) throw e }
          let basis = 'latest value'
          if (!rows.length) { rows = (await req('iottimeseries', `/timeseries/${x.assetId}/${asp.name}`, { select })).data || []; basis = 'latest record' }
          const vals = {}
          for (const rec of rows) for (const n of names) if (n in rec && (!vals[n] || rec._time > vals[n].time)) vals[n] = { value: rec[n], time: rec._time, quality: qcClass(rec[`${n}_qc`], C.qc_mode) }
          const units = unitsOf(defs)
          out.push({ asset: x.path, aspect: asp.name, basis, values: names.map(n => vals[n] ? { variable: n, ...vals[n], unit: units[n], age_seconds: Math.round((now() - Date.parse(vals[n].time)) / 1000) } : { variable: n, value: null, note: 'no data (latest values must be 5 min – 90 days old to count; none stored)' }) })
        }
      }))
      return { results: out, note: 'Insights Hub only treats values at least 5 minutes old as "latest values"; the latest record is used when none qualify.' }
    },

    async get_history(a) {
      const x = await resolve(a.asset)
      const asp = await aspectOf(x, a.aspect)
      const { names, defs } = pickVars(asp, a.variables)
      const from = isoTime(a.from, 'from', now()), to = isoTime(a.to || 'now', 'to', now())
      if (Date.parse(from) >= Date.parse(to)) throw bad('from must be before to')
      const cap = clampInt(a.max_records, 1, C.history_cap, Math.min(20000, C.history_cap))
      const r = await tsRead('iottimeseries', x, asp, names, from, to, cap)
      const st = Object.fromEntries(names.map(n => [n, stats(r.rows, n, C.qc_mode)]))
      const inc = a.include_records ?? r.rows.length <= 2000
      const recs = inc ? r.rows : [...r.rows.slice(0, 100), ...(r.rows.length > 200 ? r.rows.slice(-100) : r.rows.slice(100))]
      return { asset: x.path, aspect: asp.name, from, to, units: unitsOf(defs), records_read: r.rows.length, complete: r.complete, ...(r.reason ? { reason: r.reason + '; use get_aggregates for long ranges' } : {}), stats: st, ...(inc ? { records: recs } : { records_sample: recs, note: 'records omitted (more than 2,000); stats cover every record read' }) }
    },

    async get_aggregates(a) {
      const refs = [].concat(a.assets || []).slice(0, C.agg_assets)
      if (!refs.length) throw bad('give at least one asset')
      const from = isoTime(a.from, 'from', now()), to = isoTime(a.to || 'now', 'to', now())
      const f = Date.parse(from), t = Date.parse(to)
      if (f >= t) throw bad('from must be before to')
      const iv = a.interval ? parseInterval(a.interval) : autoInterval(f, t)
      const wins = aggWindows(f, t, iv, C)
      if (wins.length > 400) throw bad(`that is ${wins.length} calls per asset at ${iv.value} ${iv.unit}: use a larger interval or a shorter range`)
      const results = []
      await Promise.all(refs.map(async r => {
        let x
        try { x = await resolve(r) } catch (e) { results.push({ asset: String(r), error: e.message }); return }
        const asp = await aspectOf(x, a.aspect)
        const { names, defs } = pickVars(asp, a.variables)
        const rows = []; let used = ver('iottsaggregates')
        for (const [wa, wb] of wins) {
          const q = { assetId: x.assetId, aspectName: asp.name, from: new Date(wa).toISOString(), to: new Date(wb).toISOString(), intervalUnit: iv.unit, intervalValue: iv.value, select: names.join(',') || undefined }
          let d
          try { d = await req('iottsaggregates', '/aggregates', q, { version: used }) }
          catch (e) {
            if (used === 'v4' && /not found|HTTP 404/i.test(e.message) && !/asset|entity/i.test(e.message)) {   // private cloud on v3
              used = 'v3'; versions.iottsaggregates = 'v3'
              d = await req('iottsaggregates', `/aggregates/${x.assetId}/${asp.name}`, { from: q.from, to: q.to, intervalUnit: q.intervalUnit, intervalValue: q.intervalValue, select: q.select }, { version: 'v3' })
            } else throw e
          }
          const list = Array.isArray(d.data) ? d.data : d.data?.aggregates || []
          rows.push(...list)
        }
        const units = unitsOf(defs)
        const total = {}
        if (a.total !== false) for (const n of names) {
          let cg = 0, cu = 0, cb = 0, sum = 0, min = Infinity, max = -Infinity, minT = null, maxT = null, first = null, last = null
          for (const row of rows) { const v = row[n]; if (!v) continue
            cg += v.countgood || 0; cu += v.countuncertain || 0; cb += v.countbad || 0; sum += v.sum || 0
            if (v.minvalue != null && v.minvalue < min) { min = v.minvalue; minT = v.mintime } if (v.maxvalue != null && v.maxvalue > max) { max = v.maxvalue; maxT = v.maxtime }
            if (first == null && v.firstvalue != null) first = { value: v.firstvalue, time: v.firsttime }; if (v.lastvalue != null) last = { value: v.lastvalue, time: v.lasttime } }
          const cnt = cg + cu
          total[n] = { count_good: cg, count_uncertain: cu, count_bad: cb, sum: round(sum), ...(cnt ? { average: round(sum / cnt) } : {}), ...(min !== Infinity ? { min, min_time: minT, max, max_time: maxT } : {}), first, last, unit: units[n] }
        }
        results.push({ asset: x.path, aspect: asp.name, interval: `${iv.value} ${iv.unit}`, api: `iottsaggregates ${used}`, intervals: rows.length,
          rows: rows.slice(0, 2000).map(row => ({ start: row.starttime, end: row.endtime, ...Object.fromEntries(names.filter(n => row[n]).map(n => [n, { avg: row[n].average, min: row[n].minvalue, max: row[n].maxvalue, sum: row[n].sum, n: row[n].countgood, bad: row[n].countbad || undefined, sd: row[n].sd }])) })),
          ...(rows.length > 2000 ? { note: 'first 2,000 intervals listed; totals cover all' } : {}), ...(a.total !== false ? { total } : {}) })
      }))
      return { from, to, windows_per_asset: wins.length, results, note: 'Aggregates are pre-computed by Insights Hub, aligned to the tenant\'s time zone; an interval without data returns nothing. "average" in total = sum / (good + uncertain values).' }
    },

    async search_events(a) {
      const from = isoTime(a.from || '-7d', 'from', now()), to = isoTime(a.to || 'now', 'to', now())
      const f = { timestamp: { between: `[${from},${to})` } }
      let target = null
      if (a.asset) { target = await resolve(a.asset); f.entityId = target.assetId }
      if (a.under) { const p = await resolve(a.under); f.parentAssetId = p.assetId }
      if (a.type) f.typeId = ref(a.type, 'event type')
      if (a.severity != null) f.severity = Number(a.severity)
      if (a.source) f.source = ref(a.source, 'source')
      if (a.code) f.code = ref(a.code, 'code')
      if (a.acknowledged != null) f.acknowledged = !!a.acknowledged
      const all = []; let page = 0, complete = true
      for (;;) {
        const r = await req('eventmanagement', '/events', { filter: JSON.stringify(f), size: C.event_page, page, sort: 'timestamp,desc', history: a.history ? true : undefined })
        const list = emb(r.data, 'events')
        all.push(...list)
        const p = r.data?.page
        if (!list.length || !p || page + 1 >= (p.totalPages ?? 0)) break
        if (all.length >= C.event_cap) { complete = false; break }
        page++
      }
      const c = await assets()
      const t = a.text ? String(a.text).toLowerCase() : ''
      const list = all.filter(e => !t || String(e.description || '').toLowerCase().includes(t))
      const count = (k, fn) => list.reduce((m, e) => { const v = fn(e); m[v] = (m[v] || 0) + 1; return m }, {})
      const limit = clampInt(a.limit, 1, 5000, 200)
      return { from, to, events_read: all.length, matching: list.length, complete, ...(complete ? {} : { reason: `stopped at ${C.event_cap} events; narrow the range or filter` }),
        by_type: count('t', e => e.typeId), by_severity: count('s', e => e.severity ?? 'none'), by_asset: count('a', e => c.byId.get(e.entityId)?.path || e.entityId),
        events: list.slice(0, limit).map(e => ({ time: e.timestamp, asset: c.byId.get(e.entityId)?.path || e.entityId, type: e.typeId, severity: e.severity, code: e.code || undefined, source: e.source || undefined, description: e.description || undefined, acknowledged: e.acknowledged, id: e.id })) }
    },

    async list_event_types(a) {
      const r = await req('eventmanagement', '/eventTypes', { size: 500, includeShared: true })
      const t = a.name ? String(a.name).toLowerCase() : ''
      const list = emb(r.data, 'eventTypes').filter(x => !t || String(x.name || x.id).toLowerCase().includes(t))
      return { count: list.length, types: list.map(x => ({ id: x.id, name: x.name, parent: x.parentId, scope: x.scope, fields: (x.fields || []).map(f => ({ name: f.name, type: f.type, filterable: f.filterable })) })) }
    },

    async get_connectivity(a) {
      const all = []; let page = 0
      for (;;) {
        const r = await req('agentmanagement', '/agents', { size: 100, page })
        const list = Array.isArray(r.data?.content) ? r.data.content : emb(r.data, 'agents')
        all.push(...list)
        const last = r.data?.last ?? (r.data?.page ? page + 1 >= r.data.page.totalPages : true)
        if (!list.length || last || all.length >= C.agent_cap) break
        page++
      }
      const c = await assets()
      const nm = a.name ? String(a.name).toLowerCase() : ''
      const pick = all.filter(g => !nm || String(g.name).toLowerCase().includes(nm))
      const out = await Promise.all(pick.map(async g => {
        const id = g.id || g.agentId
        const st = await req('agentmanagement', `/agents/${id}/status`).then(r => r.data).catch(e => ({ error: e.message.slice(0, 120) }))
        const row = { name: g.name, asset: c.byId.get(g.entityId)?.path || g.entityId, security: g.securityProfile, online: st?.status ? String(st.status).toUpperCase() === 'ONLINE' : null, since: st?.since, ...(st?.error ? { status_error: st.error } : {}) }
        if (a.details) {
          const ds = await req('agentmanagement', `/agents/${id}/dataSourceConfiguration`).then(r => r.data).catch(() => null)
          if (ds) row.data_sources = (ds.dataSources || []).map(s => ({ name: s.name, protocol: s.protocol || s.customData?.protocol, reading_cycle_s: s.readCycleInSeconds ?? s.customData?.readCycleInSeconds, data_points: (s.dataPoints || []).length, points: (s.dataPoints || []).slice(0, 50).map(p => ({ name: p.name, unit: p.unit, type: p.type, address: p.customData?.address })) }))
        }
        return row
      }))
      const want = a.status === 'online' ? true : a.status === 'offline' ? false : null
      const list = want == null ? out : out.filter(x => x.online === want)
      return { gateways: out.length, online: out.filter(x => x.online).length, offline: out.filter(x => x.online === false).length, items: list }
    },

    async search_cases(a) {
      const f = {}
      if (a.status) f.status = ref(a.status, 'status')
      if (a.priority) f.priority = ref(a.priority, 'priority')
      if (a.type) f.type = ref(a.type, 'type')
      let x = null
      if (a.asset) { x = await resolve(a.asset); f.associations = [{ type: 'ASSET', id: x.assetId }] }
      if (a.from) f.createdDate = { gte: isoTime(a.from, 'from', now()) }
      for (const k of ['status', 'priority', 'type']) if (f[k]) f[k] = String(f[k]).toUpperCase()
      const all = []; let page = 0
      for (;;) {
        const r = await req('casemanagement', '/cases', { page, size: 100, filter: Object.keys(f).length ? JSON.stringify(f) : undefined, includeAdditionalProperties: 'associations,tags' })
        const list = Array.isArray(r.data?.cases) ? r.data.cases : Array.isArray(r.data?.content) ? r.data.content : emb(r.data, 'cases')
        all.push(...list)
        const p = r.data?.page
        if (!list.length || !p || page + 1 >= (p.totalPages ?? 0) || all.length >= C.case_cap) break
        page++
      }
      const t = a.text ? String(a.text).toLowerCase() : ''
      const c = await assets()
      const list = all.filter(k => !t || `${k.title || ''} ${k.description || ''}`.toLowerCase().includes(t))
      const limit = clampInt(a.limit, 1, 2000, 200)
      const items = await Promise.all(list.slice(0, limit).map(async k => ({ handle: k.handle, title: k.title, status: k.status, priority: k.priority, type: k.type, asset: (id => id ? c.byId.get(id)?.path || id : undefined)((k.associations || []).find(z => z.type === 'ASSET')?.id), events: (k.associations || []).filter(z => z.type === 'EVENT').length || undefined, overdue: k.overdue || undefined, created: k.createdDate || k.createdAt, due: k.dueDate, assignee: typeof k.assignedTo === 'string' ? k.assignedTo : k.assignedTo?.name || k.assignedTo?.email || undefined, description: k.description,
        ...(a.comments ? { comments: await req('casemanagement', `/cases/${encodeURIComponent(k.handle)}/comments`, { size: 50 }).then(r => (r.data?.comments || r.data?.content || emb(r.data, 'comments')).map(m => ({ time: m.createdDate || m.createdAt, text: m.description || m.text })), () => []) } : {}) })))
      const count = fn => list.reduce((m, k) => { const v = fn(k) ?? 'none'; m[v] = (m[v] || 0) + 1; return m }, {})
      return { matching: list.length, by_status: count(k => k.status), by_priority: count(k => k.priority), cases: items }
    },

    async list_files(a) {
      const x = await resolve(a.asset)
      const limit = clampInt(a.limit, 1, 500, 100)
      const q = { limit, count: true, ...(a.path ? { filter: `name eq ${String(a.path).replace(/[^\w.\-/ *]/g, '')}*` } : {}) }
      const r = await req('iotfile', `/files/${x.assetId}`, q)
      const list = Array.isArray(r.data) ? r.data : r.data?.files || []
      return { asset: x.path, count: r.headers?.count ? Number(r.headers.count) : list.length, files: list.map(f => ({ name: f.name, path: f.path, size: f.size, type: f.type, updated: f.updated || f.timestamp, description: f.description || undefined })) }
    },

    async get_bulk_history(a) {
      const x = await resolve(a.asset)
      const asp = await aspectOf(x, a.aspect)
      const { names } = pickVars(asp, a.variables)
      const from = isoTime(a.from, 'from', now()), to = isoTime(a.to, 'to', now())
      const cap = clampInt(a.max_records, 1, C.history_cap, Math.min(20000, C.history_cap))
      const r = await tsRead('iottsbulk', x, asp, names, from, to, cap)
      return { asset: x.path, aspect: asp.name, from, to, records_read: r.rows.length, complete: r.complete, ...(r.reason ? { reason: r.reason } : {}), stats: Object.fromEntries(names.map(n => [n, stats(r.rows, n, C.qc_mode)])), records_sample: r.rows.slice(0, 500) }
    },

    async list_endpoints(a) {
      const deny = new Set(String(C.api_deny).split(',').map(s => s.trim()).filter(Boolean))
      const writes = new Set(String(C.write_ops).split(',').map(s => s.trim()).filter(Boolean))
      if (!a.service) return { services: SERVICES.map(s => { const keys = Object.keys(SPEC).filter(k => SPEC[k].service === s); const ops = keys.flatMap(k => SPEC[k].ops); return { service: s, title: SPEC[keys[0]].title, versions: keys.map(k => SPEC[k].version).filter(Boolean), get: ops.filter(o => o.m === 'GET').length, other: ops.length - ops.filter(o => o.m === 'GET').length, reachable: !deny.has(s) } }), note: 'Pass service to list its endpoints. GET endpoints run through call_api; others only through call_api_write when the administrator allowed them.' }
      const s = String(a.service)
      if (!SERVICES.includes(s)) throw bad(`unknown service "${s}". Known: ${SERVICES.join(', ')}`)
      const t = a.search ? String(a.search).toLowerCase() : ''
      const eps = OPS.filter(o => o.service === s && (!t || `${o.p} ${o.op.s}`.toLowerCase().includes(t))).map(o => ({ version: o.version, method: o.m, path: o.p, summary: o.op.s, operation: o.op.id, params: o.op.q.map(q => `${q.n}${q.r ? '*' : ''}${q.in === 'p' ? ' (path)' : ''}`), allowed: deny.has(s) ? false : o.m === 'GET' ? true : writes.has(o.op.id) }))
      return { service: s, reachable: !deny.has(s), endpoints: eps }
    },

    async call_api(a) {
      const s = String(a.service || '')
      const deny = new Set(String(C.api_deny).split(',').map(x => x.trim()).filter(Boolean))
      if (deny.has(s)) throw bad(`the ${s} service is not reachable through this connection (administrator setting "services call_api may not reach").`)
      const v = a.version ? String(a.version) : ver(s)
      const path = String(a.path || '')
      if (/\{[^}]+\}/.test(path)) throw bad('replace the {placeholders} in the path with real values (e.g. an asset id from search_assets)')
      if (/\.\.|\/\/|[\u0000-\u001f]/.test(path)) throw bad('invalid path')
      const query = a.query && typeof a.query === 'object' ? Object.fromEntries(Object.entries(a.query).map(([k, v2]) => [k, typeof v2 === 'object' ? JSON.stringify(v2) : v2])) : {}
      const r = await req(s, path, query, { version: v })
      const text = JSON.stringify(r.data ?? null)
      const max = C.max_response_kb * 1024
      return { service: s, version: v, path, ...(text.length > max ? { truncated: true, bytes: text.length, data_preview: text.slice(0, max), note: `answer larger than ${C.max_response_kb} KB; use paging parameters (page/size) or a filter` } : { data: r.data }) }
    },

    async call_api_write(a) {
      const s = String(a.service || ''), m = String(a.method || '').toUpperCase()
      const writes = new Set(String(C.write_ops).split(',').map(x => x.trim()).filter(Boolean))
      if (!writes.size) throw bad('this connection allows no changes to Insights Hub (no write operations are listed in its settings).')
      const deny = new Set(String(C.api_deny).split(',').map(x => x.trim()).filter(Boolean))
      if (deny.has(s)) throw bad(`the ${s} service is not reachable through this connection.`)
      const v = a.version ? String(a.version) : ver(s)
      const o = checkRequest(s, v, m, String(a.path || ''), a.query || {})
      if (!writes.has(o.op.id)) throw bad(`operation ${o.op.id} (${m} ${o.p}) is not allowed for this connection. Allowed: ${[...writes].join(', ')}`)
      const r = await call(s, String(a.path), { query: a.query || {}, method: m, body: a.body, version: v, operation: o.op.id })
      return { service: s, operation: o.op.id, method: m, path: a.path, status: r.status ?? 200, data: r.data ?? null }
    },
  }

  return {
    async call(name, args) {
      const h = H[name]
      if (!h) throw bad(`unknown tool ${name}`)
      return h(args || {})
    },
    _assets: assets, _resolve: resolve,
  }
}
