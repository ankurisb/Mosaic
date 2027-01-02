// tools/cdf-connector/cdf-core.mjs — the logic behind Mosaic's connector for Cognite Data Fusion (CDF) and Rockwell
// FactoryTalk DataMosaix (DataMosaix is CDF inside; same API, signed in through FactoryTalk Hub).
//
// Pure functions + tool implementations over an injected `call(method, path, { query, body, operation })` that
// performs one HTTPS request against https://<cluster>.cognitedata.com/api/v1/projects/<project><path> and returns
// { data, status, headers }. No transport and no secrets here.
//
// CDF projects organise data in one of two ways, and the tools handle both:
//   * classic ("asset-centric"): assets (a tree), time series linked to assets, events, files, relationships;
//   * data modeling (Cognite Core Data Model, "CDM"): nodes in views such as cdf_cdm:CogniteAsset/v1 and
//     cdf_cdm:CogniteTimeSeries/v1, identified by space + externalId.
//   Mode "auto" uses whichever the project has (classic first); CDF_MODE forces one.
//
// What the AI gets, and why it can trust it:
//   * names and paths, not ids; ambiguous names are reported with the candidates, never guessed;
//   * data point status codes (Good / Uncertain / Bad) on every value; Bad values never enter a mean;
//   * CDF's own aggregates (time-weighted average, min, max, count, sum, good/bad counts) in the tenant's time zone;
//   * paging past CDF's limits (100,000 raw / 10,000 aggregated points per request, 1,000 items per list) with
//     complete:false and the reason when a read stops early;
//   * every request checked against Cognite's published OpenAPI spec (spec-index.json): documented method + path,
//     documented query parameters and body fields, and classified read or write from the permission Cognite
//     documents for it (e.g. timeSeriesAcl:READ vs :WRITE). Writes only through call_api_write, only for listed
//     operations (none by default).

import SPEC from './spec-index.json' with { type: 'json' }

export const DEFAULTS = {
  page_size: 1000,           // items per list call (CDF maximum 1000)
  asset_cache_s: 300,        // names, paths and parents reused for
  asset_scan_cap: 100000,    // assets read for list_assets (the asset map)
  dp_page: 10000,            // raw data points per request (CDF maximum 100,000 across a request)
  agg_page: 10000,           // aggregates per request (CDF maximum 10,000)
  history_cap: 100000,       // raw data points read in one get_datapoints call
  agg_series: 20,            // time series in one get_aggregates call
  current_series: 100,       // time series in one get_current_values call (CDF maximum 100 per request)
  event_cap: 10000,
  max_response_kb: 4096,
  mode: 'auto',              // auto | classic | datamodel
  time_zone: '',             // default time zone for day/week/month aggregates, e.g. Asia/Kolkata (blank = UTC)
  api_deny: '/groups,/securitycategories,/sessions,/principals,/profiles,/postgresgateway,/api/v1/orgs',
  write_ops: '',             // operationIds call_api_write may run (comma-separated; empty = none)
}
export function configFrom(env = {}) {
  const c = { ...DEFAULTS }
  for (const k of Object.keys(DEFAULTS)) {
    const v = env[`CDF_${k.toUpperCase()}`]
    if (v == null || String(v).trim() === '') continue
    c[k] = typeof DEFAULTS[k] === 'number' ? Number(v) : String(v).trim()
  }
  const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.floor(n))) : d }
  c.page_size = clamp(c.page_size, 1, 1000, 1000)
  c.dp_page = clamp(c.dp_page, 1, 100000, 10000)
  c.agg_page = clamp(c.agg_page, 1, 10000, 10000)
  c.current_series = clamp(c.current_series, 1, 100, 100)
  for (const k of ['asset_cache_s', 'asset_scan_cap', 'history_cap', 'agg_series', 'event_cap', 'max_response_kb']) c[k] = clamp(c[k], 0, 100_000_000, DEFAULTS[k])
  if (!['auto', 'classic', 'datamodel'].includes(c.mode)) c.mode = 'auto'
  if (c.time_zone && !/^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+){0,2}$|^UTC([+-]\d{2}:\d{2})?$/.test(c.time_zone)) c.time_zone = ''
  return c
}

// ---- validation -----------------------------------------------------------------------------------------------
function bad(msg) { return Object.assign(new Error(msg), { code: -32602 }) }
const clampInt = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.floor(n))) : d }
const REF = /^[^\u0000-\u001f<>]{1,512}$/
export function ref(v, what = 'asset') { const s = String(v ?? '').trim(); if (!REF.test(s)) throw bad(`"${s.slice(0, 60)}" is not a valid ${what} name, external id or id`); return s }

// Times → epoch milliseconds. ISO 8601 or relative (now, today, yesterday, -15m, -24h, -7d, -2w, -3mo, -1y); also
// CDF's own "2d-ago" / "now" forms pass through as relative.
const REL = /^-(\d{1,6})\s*(s|sec|m|min|h|hr|d|day|w|wk|mo|month|y|yr)s?$/i
const AGO = /^(\d{1,6})(s|m|h|d|w)-ago$/i
export function toMs(v, name, now = Date.now()) {
  const s = String(v ?? '').trim()
  if (!s) throw bad(`${name} is required (ISO time like 2026-12-01T06:00:00Z, or -7d, -24h, today, now)`)
  const low = s.toLowerCase()
  if (low === 'now') return now
  if (low === 'today' || low === 'yesterday') { const d = new Date(now); d.setUTCHours(0, 0, 0, 0); if (low === 'yesterday') d.setUTCDate(d.getUTCDate() - 1); return d.getTime() }
  let m = AGO.exec(s); if (m) return now - Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[m[2].toLowerCase()]
  m = REL.exec(s)
  if (m) {
    const n = Number(m[1]), u = m[2].toLowerCase(), d = new Date(now)
    if (u === 'mo' || u === 'month') d.setUTCMonth(d.getUTCMonth() - n)
    else if (u === 'y' || u === 'yr') d.setUTCFullYear(d.getUTCFullYear() - n)
    else return now - n * ({ s: 1, sec: 1, m: 60, min: 60, h: 3600, hr: 3600, d: 86400, day: 86400, w: 604800, wk: 604800 }[u]) * 1000
    return d.getTime()
  }
  if (/^\d{12,14}$/.test(s)) return Number(s)
  if (!/^\d{4}-\d{2}-\d{2}([T ][\d:.]+)?(Z|[+-]\d{2}:?\d{2})?$/.test(s) || Number.isNaN(Date.parse(s))) throw bad(`${name} "${s.slice(0, 40)}" is not a time (ISO like 2026-12-01T06:00:00Z, or -7d, -24h, today, now)`)
  return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) || s.length === 10 ? s : s + 'Z')
}
const iso = ms => new Date(ms).toISOString()
// offset of a time zone at an instant (ms to add to UTC to get local wall time)
export function tzOffsetMs(tz, at) {
  if (!tz || tz === 'UTC') return 0
  const m = /^UTC([+-])(\d{2}):(\d{2})$/.exec(tz); if (m) return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60000
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(at)).reduce((o, x) => (o[x.type] = x.value, o), {})
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(at / 60000) * 60000
}
// a date without a time (2026-12-01), read as local midnight in tz
export function localDayMs(v, tz, now) {
  const s = String(v ?? '').trim()
  if (!tz || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null
  const utc = Date.parse(s + 'T00:00:00Z'); let t = utc - tzOffsetMs(tz, utc); t = utc - tzOffsetMs(tz, t)
  return t
}

// Granularity: CDF format (1m, 15m, 1h, 1d, 1w, 1mo, 1q, 1y) or words (hour, day, daily …).
const GWORDS = { minute: '1m', minutely: '1m', hour: '1h', hourly: '1h', day: '1d', daily: '1d', week: '1w', weekly: '1w', month: '1mo', monthly: '1mo', quarter: '1q', year: '1y', yearly: '1y' }
const GUNIT = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5, mo: 2629800e3, q: 7889400e3, y: 31557600e3 }
export function granularity(g0) {
  const w = String(g0 ?? '').trim().toLowerCase()
  const g = GWORDS[w] || w.replace(/^(\d{1,4})\s*(second|minute|hour|day|week|month|quarter|year)s?$/, (_m, n, u) => `${n}${{ second: 's', minute: 'm', hour: 'h', day: 'd', week: 'w', month: 'mo', quarter: 'q', year: 'y' }[u]}`).replace(/\s+/g, '')
  const m = /^(\d{1,6})(s|m|h|d|w|mo|q|y)$/.exec(g)
  if (!m) throw bad(`granularity "${String(g0).slice(0, 20)}" is not understood (use 1m, 15m, 1h, 1d, 1w, 1mo, or hour/day/week/month)`)
  const n = Number(m[1]), u = m[2]
  if (n < 1 || (u === 'h' && n > 100000) || (u === 'm' && n > 120) || (u === 's' && n > 120) || (u === 'd' && n > 100000)) throw bad(`granularity ${g} is outside what CDF supports`)
  return { g: `${n}${u}`, ms: n * GUNIT[u], calendar: ['d', 'w', 'mo', 'q', 'y'].includes(u) }
}
export function autoGranularity(from, to) { const s = to - from; return granularity(s <= 6 * 36e5 ? '1m' : s <= 3 * 864e5 ? '15m' : s <= 31 * 864e5 ? '1h' : s <= 730 * 864e5 ? '1d' : '1mo') }

// ---- CDF errors → cause and what to do -------------------------------------------------------------------------------
export function cdfError(status, body, what = '') {
  let m = '', missing = ''
  try {
    const j = typeof body === 'string' ? JSON.parse(body) : body
    m = String(j?.error?.message || j?.message || j?.error_description || j?.error || '').slice(0, 400)
    if (j?.error?.missing) missing = ` Missing: ${JSON.stringify(j.error.missing).slice(0, 200)}.`
  } catch { m = String(body || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) }
  const at = what ? ` (${what})` : ''
  if (status === 401) return `Cognite refused the sign-in${at}: the token is missing, expired, or from another identity provider than this project trusts. Check the client ID/secret and token address. ${m}`.trim()
  if (status === 403) return `Cognite: this client may not read that${at}. Its group in the project needs the matching capability (e.g. assetsAcl:READ, timeSeriesAcl:READ, dataModelInstancesAcl:READ) — in DataMosaix, in the Management Console. ${m}`.trim()
  if (status === 404) return `Cognite: not found${at}. ${m}`.trim()
  if (status === 409) return `Cognite: conflict${at}. ${m}`.trim()
  if (status === 429) return `Cognite rate limit reached${at}. Mosaic already retried with back-off; ask for fewer series or a shorter range, or lower the parallel requests. ${m}`.trim()
  if (status === 400 || status === 422) return `Cognite rejected the request${at}: ${m || 'bad request'}${missing}`
  if (status >= 500) return `Cognite is not answering properly${at} (HTTP ${status}): ${m || 'service unavailable'}. Try again shortly.`
  return `Cognite HTTP ${status}${at}: ${m || 'no detail'}`
}

// ---- data point status ---------------------------------------------------------------------------------------------
// CDF status codes follow OPC UA: code 0 / symbol "Good"; top two bits 01 Uncertain, 10 Bad. Absent = Good.
export function statusClass(st) {
  if (st == null) return 'good'
  const sym = typeof st === 'object' ? st.symbol : null
  if (sym) return /^Bad/.test(sym) ? 'bad' : /^Uncertain/.test(sym) ? 'uncertain' : 'good'
  const code = typeof st === 'object' ? Number(st.code ?? 0) : Number(st)
  const top = (code >>> 30) & 3
  return top === 0 ? 'good' : top === 1 ? 'uncertain' : 'bad'
}
const round = x => Math.round(x * 1e6) / 1e6
export function dpStats(points, isString) {
  let n = 0, badN = 0, unc = 0, sum = 0, min = Infinity, max = -Infinity, minT = null, maxT = null
  for (const p of points) {
    const c = statusClass(p.status)
    if (c === 'bad') { badN++; continue }
    if (c === 'uncertain') unc++
    if (isString || typeof p.value !== 'number' || !Number.isFinite(p.value)) { n++; continue }
    n++; sum += p.value
    if (p.value < min) { min = p.value; minT = p.timestamp } if (p.value > max) { max = p.value; maxT = p.timestamp }
  }
  const first = points[0]?.timestamp, last = points[points.length - 1]?.timestamp
  return { points: points.length, good_or_uncertain: n, bad: badN, ...(unc ? { uncertain: unc } : {}), ...(!isString && min !== Infinity ? { min, min_time: iso(minT), max, max_time: iso(maxT), mean: round(sum / n), mean_basis: 'each stored point once (get_aggregates gives CDF\'s time-weighted averages)' } : {}), ...(first != null ? { first: iso(first), last: iso(last) } : {}) }
}

// ---- spec index: validation and discovery ----------------------------------------------------------------------------
const OPS = SPEC.ops.map(op => {
  const names = []
  const re = new RegExp('^' + op.p.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{([^}]+)\\?\}/g, (_m, n) => { names.push(n); return '([^/]+)' }) + '/?$')
  return { ...op, re, names }
})
export const OP_COUNT = OPS.length
export function findOp(method, path) {
  const p = '/' + String(path || '').replace(/^\/+/, '').split('?')[0]
  return OPS.filter(o => o.m === method && o.re.test(p)).sort((a, b) => a.names.length - b.names.length)[0] || null
}
export function checkRequest(method, path, query = {}, body) {
  const o = findOp(method, path)
  if (o && o.at === 'auth') throw bad(`${o.p} is Cognite organisation administration (auth.cognite.com), which this connection does not reach.`)
  if (!o) {
    const first = '/' + String(path).replace(/^\/+/, '').split('/')[0]
    const sample = OPS.filter(x => x.p.startsWith(first)).slice(0, 10).map(x => `${x.m} ${x.p}`).join(', ')
    throw bad(`${method} ${path} is not a documented Cognite API endpoint.${sample ? ` Documented under ${first}: ${sample}.` : ''} Use list_endpoints.`)
  }
  const allowed = new Map((o.q || []).filter(x => x.in === 'q').map(x => [x.n, x]))
  for (const [k, v] of Object.entries(query || {})) {
    if (v == null || v === '') continue
    const d = allowed.get(k)
    if (!d) throw bad(`"${k}" is not a query parameter of ${method} ${o.p}. Allowed: ${[...allowed.keys()].join(', ') || 'none'}`)
    if (d.e && !d.e.map(String).includes(String(v))) throw bad(`${k} must be one of ${d.e.join(', ')}`)
    if (d.max != null && Number(v) > d.max) throw bad(`${k} may be at most ${d.max}`)
  }
  for (const d of (o.q || []).filter(x => x.in === 'q' && x.r)) if (query?.[d.n] == null || query[d.n] === '') throw bad(`${method} ${o.p} needs the query parameter "${d.n}"`)
  if (body != null && o.b) { const extra = Object.keys(body).filter(k => !o.b.includes(k)); if (extra.length) throw bad(`${extra.join(', ')} ${extra.length > 1 ? 'are not fields' : 'is not a field'} of the ${method} ${o.p} request body. Fields: ${o.b.join(', ')}`) }
  return o
}

// ---- tools ----------------------------------------------------------------------------------------------------------
const assetArg = { type: 'string', description: 'Asset name, path ("Site/Area/Pump 21"), external id, numeric id, or for data-model projects space:externalId.' }
const tsArg = { type: 'string', description: 'Time series name, external id, numeric id, or space:externalId (data-model projects).' }
const timeDesc = 'ISO time (2026-12-01T06:00:00Z) or relative: -15m, -24h, -7d, -2w, -3mo, today, yesterday, now. UTC unless the time has an offset.'
export const TOOLS = [
  { name: 'connection_info', description: 'Which CDF / DataMosaix project and cluster this connection reads, how the project is organised (classic assets or data model), what this client is allowed to read (capabilities), and how many assets, time series, events and files there are. Call first when unsure.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'search_assets', description: 'Find assets by name or description text (relevance search), optionally under a parent, in a data set, or with a metadata value. Returns name, path, external id and id.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Words in the name or description, e.g. "compressor 23", "pump".' }, under: assetArg, metadata: { type: 'object', additionalProperties: { type: 'string' }, description: 'Exact metadata values, e.g. {"SOURCE":"PI"} (classic projects).' }, limit: { type: 'number', description: '1–1000, default 50.' } }, additionalProperties: false } },
  { name: 'browse_assets', description: 'Walk the asset hierarchy: the root assets, or the children of an asset, several levels deep, with how many children each has.',
    inputSchema: { type: 'object', properties: { asset: { ...assetArg, description: 'Parent (blank = root assets).' }, depth: { type: 'number', description: '1–4 (default 1).' } }, additionalProperties: false } },
  { name: 'get_asset', description: 'One asset: path, description, metadata/properties, labels, and how many time series, events and files are linked to it (and under it). Lists its time series.',
    inputSchema: { type: 'object', properties: { asset: assetArg }, required: ['asset'], additionalProperties: false } },
  { name: 'list_assets', description: 'Every asset as a flat list (key = path, label = name), page by page. Used to build Mosaic\'s asset map.',
    inputSchema: { type: 'object', properties: { page: { type: 'number' }, limit: { type: 'number', description: '1–1000, default 1000.' } }, additionalProperties: false } },
  { name: 'search_timeseries', description: 'Find time series (sensors, tags, calculated signals) by name/description text, by asset (everything under it), by unit, or metadata. Returns name, external id, unit, whether it is a step or string series, and its asset.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, asset: { ...assetArg, description: 'Only time series linked to this asset or anything under it.' }, unit: { type: 'string' }, metadata: { type: 'object', additionalProperties: { type: 'string' } }, is_string: { type: 'boolean' }, limit: { type: 'number', description: '1–1000, default 50.' } }, additionalProperties: false } },
  { name: 'get_timeseries', description: 'Details of one time series: name, description, unit, step/string, asset path, data set, metadata, and its latest value. For the latest values of several series, or to find which have stopped reporting, use get_current_values in one call (with the series or a parent asset) rather than this per series.',
    inputSchema: { type: 'object', properties: { timeseries: tsArg }, required: ['timeseries'], additionalProperties: false } },
  { name: 'get_current_values', description: 'Latest value of up to 100 time series, or of every time series of an asset, with time, status (Good/Uncertain/Bad), unit and age.',
    inputSchema: { type: 'object', properties: { timeseries: { type: 'array', items: { type: 'string' } }, asset: { ...assetArg, description: 'All time series of this asset. An asset with none of its own (a line, an area, the plant) gives those of everything under it, up to 100.' }, subtree: { type: 'boolean', description: 'false: only the asset\'s own time series.' }, before: { type: 'string', description: 'Latest value before this time instead of now. ' + timeDesc } }, additionalProperties: false } },
  { name: 'get_datapoints', description: 'Raw stored data points of one time series over a period (paged automatically; partial reads say so), with status and per-series stats (min/max with time, mean of non-bad points, bad count). For averages per hour/day over long periods use get_aggregates.',
    inputSchema: { type: 'object', properties: { timeseries: tsArg, from: { type: 'string', description: timeDesc }, to: { type: 'string', description: timeDesc + ' Default now.' }, max_points: { type: 'number', description: 'Most points to read (default 20,000; up to the connection\'s cap).' }, include_points: { type: 'boolean', description: 'Return the points (default: yes when ≤ 2,000, else stats plus first/last 100).' } }, required: ['timeseries', 'from'], additionalProperties: false } },
  { name: 'get_aggregates', description: 'CDF\'s aggregates per interval for up to 20 time series: time-weighted average, min, max, count, sum, good/uncertain/bad counts (and optionally interpolation, totalVariation, variance). Day/week/month intervals in a time zone. Exact and cheap: use for "average/max/total per day last month", profiles and comparisons.',
    inputSchema: { type: 'object', properties: { timeseries: { type: 'array', items: { type: 'string' } }, from: { type: 'string', description: timeDesc }, to: { type: 'string', description: timeDesc + ' Default now.' }, granularity: { type: 'string', description: '1m, 15m, 1h, 1d, 1w, 1mo — or hour/day/week/month (default: chosen from the range).' }, aggregates: { type: 'array', items: { type: 'string', enum: ['average', 'min', 'max', 'count', 'sum', 'interpolation', 'stepInterpolation', 'totalVariation', 'continuousVariance', 'discreteVariance', 'countGood', 'countUncertain', 'countBad', 'durationGood', 'durationUncertain', 'durationBad'] }, description: 'Default average, min, max, count, countGood, countBad.' }, time_zone: { type: 'string', description: 'e.g. Asia/Kolkata, Europe/London (hour-and-longer intervals).' } }, required: ['timeseries', 'from'], additionalProperties: false } },
  { name: 'search_events', description: 'Events (alarms, downtime, work orders, batches — whatever the project stores as events) by asset (and everything under it), type, subtype, source, time window and description text; with counts by type, subtype and asset, and total duration.',
    inputSchema: { type: 'object', properties: { asset: assetArg, type: { type: 'string' }, subtype: { type: 'string' }, source: { type: 'string' }, text: { type: 'string', description: 'Words in the description.' }, from: { type: 'string', description: 'Events active after this. ' + timeDesc + ' Default -30d.' }, to: { type: 'string', description: timeDesc + ' Default now.' }, limit: { type: 'number', description: 'Events to return (default 200; counts cover all read).' } }, additionalProperties: false } },
  { name: 'list_files', description: 'Files (documents, P&IDs, manuals, reports) linked to an asset or anything under it, or matching a name: name, type, size, source, updated.',
    inputSchema: { type: 'object', properties: { asset: assetArg, name: { type: 'string', description: 'Words in the file name.' }, mime_type: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
  { name: 'get_relationships', description: 'Relationships of a resource (asset, time series, event, file) by external id: what it is connected to, of which type, and when the relation was valid.',
    inputSchema: { type: 'object', properties: { external_id: { type: 'string' }, direction: { type: 'string', enum: ['both', 'source', 'target'] }, limit: { type: 'number' } }, required: ['external_id'], additionalProperties: false } },
  { name: 'list_data_models', description: 'Data models and their views (types such as Pump, WorkOrder, CogniteAsset) with properties. Use with query_instances to read any data-modeled information.',
    inputSchema: { type: 'object', properties: { space: { type: 'string' }, search: { type: 'string', description: 'Text in a model or view name.' } }, additionalProperties: false } },
  { name: 'query_instances', description: 'Read instances (nodes) of a data-model view: text search and/or simple filters on properties (equals, prefix, range, in), with the properties returned. View as space:externalId/version, e.g. cdf_cdm:CogniteAsset/v1.',
    inputSchema: { type: 'object', properties: { view: { type: 'string' }, query: { type: 'string', description: 'Search text.' }, where: { type: 'object', description: 'property → value (equals), or {"prefix":"…"}, {"gte":…,"lt":…}, {"in":[…]}.', additionalProperties: true }, properties: { type: 'array', items: { type: 'string' } }, limit: { type: 'number', description: '1–1000, default 100.' } }, required: ['view'], additionalProperties: false } },
  { name: 'list_endpoints', description: 'Every Cognite API endpoint Mosaic can reach (from Cognite\'s published OpenAPI spec), by area, with read/write classification and parameters. Use with call_api for anything the other tools do not cover (sequences, raw tables, 3D, documents, diagrams, workflows …).',
    inputSchema: { type: 'object', properties: { area: { type: 'string', description: 'e.g. Sequences, Raw, Documents, Time series.' }, search: { type: 'string' } }, additionalProperties: false } },
  { name: 'call_api', description: 'Call any documented Cognite API endpoint that only reads (GET, or POST list/filter/search/aggregate/query calls whose documented permission is READ/LIST). Checked against Cognite\'s spec first: path, query parameters and body fields must be documented. Paths relative to the project, e.g. POST /sequences/list.',
    inputSchema: { type: 'object', properties: { method: { type: 'string', enum: ['GET', 'POST'] }, path: { type: 'string' }, query: { type: 'object', additionalProperties: true }, body: { type: 'object', additionalProperties: true } }, required: ['method', 'path'], additionalProperties: false } },
  { name: 'call_api_write', description: 'Run a documented Cognite operation that changes data (create, update, delete, insert data points, run functions …). Only operations the administrator listed for this connection are allowed; by default none are. Each use is audited.',
    inputSchema: { type: 'object', properties: { method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE'] }, path: { type: 'string' }, query: { type: 'object', additionalProperties: true }, body: { type: 'object', additionalProperties: true } }, required: ['method', 'path'], additionalProperties: false } },
]
export const WRITE_TOOLS = new Set(['call_api_write'])

const CDM = { asset: { type: 'view', space: 'cdf_cdm', externalId: 'CogniteAsset', version: 'v1' }, ts: { type: 'view', space: 'cdf_cdm', externalId: 'CogniteTimeSeries', version: 'v1' } }
const P = (v, prop) => [v.space, `${v.externalId}/${v.version}`, prop]
const propsOf = (node, v) => node?.properties?.[v.space]?.[`${v.externalId}/${v.version}`] || {}
const nid = n => `${n.space}:${n.externalId}`
export function parseView(s) {
  const m = /^([A-Za-z0-9_-]{1,43}):([A-Za-z0-9_]{1,255})\/([A-Za-z0-9_.-]{1,43})$/.exec(String(s || '').trim())
  if (!m) throw bad(`view "${String(s).slice(0, 80)}" must look like space:externalId/version, e.g. cdf_cdm:CogniteAsset/v1`)
  return { type: 'view', space: m[1], externalId: m[2], version: m[3] }
}

export function makeTools({ call, now = () => Date.now(), cfg = configFrom({}), info = async () => ({}) }) {
  const C = cfg
  const deny = String(C.api_deny).split(',').map(s => s.trim()).filter(Boolean)
  const writes = new Set(String(C.write_ops).split(',').map(s => s.trim()).filter(Boolean))
  async function req(method, path, { query, body } = {}) {
    const o = checkRequest(method, path, query || {}, body)
    if (!o.read) throw bad(`${method} ${o.p} changes data (${(o.caps || []).join(', ') || 'write'}) — not allowed here.`)
    return call(method, path, { query, body, operation: o.id })
  }
  const items = r => Array.isArray(r?.data?.items) ? r.data.items : []

  // ---- which organisation the project uses --------------------------------------------------------------------------
  let modeP = null
  function mode() {
    if (C.mode !== 'auto') return Promise.resolve(C.mode)
    return modeP || (modeP = (async () => {
      const a = await req('POST', '/assets/list', { body: { limit: 1 } }).then(items).catch(() => [])
      if (a.length) return 'classic'
      const n = await req('POST', '/models/instances/list', { body: { instanceType: 'node', sources: [{ source: CDM.asset }], limit: 1 } }).then(items).catch(() => [])
      if (n.length) return 'datamodel'
      const t = await req('POST', '/timeseries/list', { body: { limit: 1 } }).then(items).catch(() => [])
      return t.length && t[0].instanceId ? 'datamodel' : 'classic'
    })())
  }

  // ---- assets: classic -----------------------------------------------------------------------------------------------
  const cache = new Map()   // id → asset (classic) / space:externalId → node (data model)
  let cacheAt = now()
  const fresh = () => { if (now() - cacheAt > C.asset_cache_s * 1000) { cache.clear(); cacheAt = now() } }
  async function classicByIds(ids) {
    fresh()
    const need = [...new Set(ids)].filter(id => !cache.has(id))
    for (let i = 0; i < need.length; i += 100) {
      const r = await req('POST', '/assets/byids', { body: { items: need.slice(i, i + 100).map(id => ({ id })), ignoreUnknownIds: true, aggregatedProperties: ['childCount', 'path', 'depth'] } })
      for (const a of items(r)) cache.set(a.id, a)
    }
    return ids.map(id => cache.get(id)).filter(Boolean)
  }
  async function classicPath(a) {
    const ids = (a.aggregates?.path || []).map(x => x.id)
    if (!ids.length) return a.name
    const chain = await classicByIds(ids)
    return chain.map(x => x.name).join('/')
  }
  const classicBrief = async a => ({ name: a.name, path: await classicPath(a), external_id: a.externalId || undefined, id: a.id, children: a.aggregates?.childCount })

  // ---- assets: data model ----------------------------------------------------------------------------------------------
  async function dmByIds(refs) {
    fresh()
    const need = [...new Map(refs.map(r => [nid(r), r])).values()].filter(r => !cache.has(nid(r)))
    for (let i = 0; i < need.length; i += 100) {
      const r = await req('POST', '/models/instances/byids', { body: { items: need.slice(i, i + 100).map(x => ({ instanceType: 'node', space: x.space, externalId: x.externalId })), sources: [{ source: CDM.asset }] } })
      for (const n of items(r)) cache.set(nid(n), n)
    }
    return refs.map(r => cache.get(nid(r))).filter(Boolean)
  }
  async function dmPath(n) {
    const p = propsOf(n, CDM.asset).path
    if (!Array.isArray(p) || !p.length) return propsOf(n, CDM.asset).name || n.externalId
    const chain = await dmByIds(p)
    return chain.map(x => propsOf(x, CDM.asset).name || x.externalId).join('/')
  }
  const dmBrief = async n => ({ name: propsOf(n, CDM.asset).name || n.externalId, path: await dmPath(n), instance: nid(n) })

  // ---- resolve an asset reference ------------------------------------------------------------------------------------
  async function resolveAsset(r0) {
    const r = ref(r0)
    const md = await mode()
    if (md === 'classic') {
      if (/^\d{1,19}$/.test(r)) { const [a] = await classicByIds([Number(r)]); if (a) return { kind: 'classic', a, path: await classicPath(a) } }
      const ex = items(await req('POST', '/assets/byids', { body: { items: [{ externalId: r }], ignoreUnknownIds: true, aggregatedProperties: ['childCount', 'path', 'depth'] } }))
      if (ex.length) { cache.set(ex[0].id, ex[0]); return { kind: 'classic', a: ex[0], path: await classicPath(ex[0]) } }
      const last = r.split('/').pop()
      const cands = items(await req('POST', '/assets/list', { body: { filter: { name: last }, limit: 50, aggregatedProperties: ['childCount', 'path', 'depth'] } }))
      for (const a of cands) cache.set(a.id, a)
      let hits = []
      for (const a of cands) { const p = await classicPath(a); if (p.toLowerCase() === r.toLowerCase() || p.toLowerCase().endsWith('/' + r.toLowerCase()) || a.name.toLowerCase() === r.toLowerCase()) hits.push({ a, p }) }
      if (hits.length > 1) { const exact = hits.filter(h => h.p.toLowerCase() === r.toLowerCase()); if (exact.length === 1) hits = exact }
      if (hits.length === 1) return { kind: 'classic', a: hits[0].a, path: hits[0].p }
      if (hits.length > 1) throw bad(`"${r}" matches ${hits.length} assets: ${hits.slice(0, 8).map(h => h.p).join('; ')}. Give the path or external id.`)
      const near = items(await req('POST', '/assets/search', { body: { search: { query: last }, limit: 8 } }))
      throw bad(`no asset named "${r}".${near.length ? ` Closest: ${(await Promise.all(near.map(async a => { cache.set(a.id, a); return a.name }))).join('; ')}.` : ' Use search_assets.'}`)
    }
    const m = /^([A-Za-z0-9_-]{1,43}):(.+)$/.exec(r)
    if (m) { const [n] = await dmByIds([{ space: m[1], externalId: m[2] }]); if (n) return { kind: 'dm', n, path: await dmPath(n) } }
    const last = r.split('/').pop()
    const found = items(await req('POST', '/models/instances/search', { body: { view: CDM.asset, query: last, properties: ['name'], limit: 50 } }))
    let hits = []
    for (const n of found) { cache.set(nid(n), n); const nm = propsOf(n, CDM.asset).name || ''; if (nm.toLowerCase() !== last.toLowerCase()) continue; const p = await dmPath(n); if (p.toLowerCase() === r.toLowerCase() || p.toLowerCase().endsWith('/' + r.toLowerCase()) || nm.toLowerCase() === r.toLowerCase()) hits.push({ n, p }) }
    if (hits.length > 1) { const exact = hits.filter(h => h.p.toLowerCase() === r.toLowerCase()); if (exact.length === 1) hits = exact }
    if (hits.length === 1) return { kind: 'dm', n: hits[0].n, path: hits[0].p }
    if (hits.length > 1) throw bad(`"${r}" matches ${hits.length} assets: ${hits.slice(0, 8).map(h => h.p).join('; ')}. Give the path or space:externalId.`)
    throw bad(`no asset named "${r}".${found.length ? ` Closest: ${found.slice(0, 8).map(n => propsOf(n, CDM.asset).name || n.externalId).join('; ')}.` : ' Use search_assets.'}`)
  }

  // ---- time series ---------------------------------------------------------------------------------------------------
  const tsCache = new Map()
  const tsIdOf = t => t.instanceId ? { instanceId: { space: t.instanceId.space, externalId: t.instanceId.externalId } } : { id: t.id }
  const tsLabel = t => t.name || t.externalId || (t.instanceId ? nid(t.instanceId) : String(t.id))
  async function resolveTs(r0) {
    const r = ref(r0, 'time series')
    if (tsCache.has(r)) return tsCache.get(r)
    let hit = null
    if (/^\d{1,19}$/.test(r)) hit = items(await req('POST', '/timeseries/byids', { body: { items: [{ id: Number(r) }], ignoreUnknownIds: true } }))[0]
    const m = !hit && /^([A-Za-z0-9_-]{1,43}):(.+)$/.exec(r)
    if (m) hit = items(await req('POST', '/timeseries/byids', { body: { items: [{ instanceId: { space: m[1], externalId: m[2] } }], ignoreUnknownIds: true } }))[0]
    if (!hit) hit = items(await req('POST', '/timeseries/byids', { body: { items: [{ externalId: r }], ignoreUnknownIds: true } }))[0]
    if (!hit) {
      const found = items(await req('POST', '/timeseries/search', { body: { search: { query: r }, limit: 25 } }))
      const exact = found.filter(t => (t.name || '').toLowerCase() === r.toLowerCase())
      if (exact.length === 1) hit = exact[0]
      else if (exact.length > 1) throw bad(`"${r}" matches ${exact.length} time series: ${exact.slice(0, 8).map(t => `${t.name} (${t.externalId || t.id})`).join('; ')}. Give the external id.`)
      else throw bad(`no time series named "${r}".${found.length ? ` Closest: ${found.slice(0, 8).map(t => `${tsLabel(t)}${t.externalId && t.externalId !== t.name ? ` (${t.externalId})` : ''}`).join('; ')}.` : ' Use search_timeseries.'}`)
    }
    tsCache.set(r, hit); return hit
  }
  async function tsAssetPath(t) {
    if (t.assetId) { const [a] = await classicByIds([t.assetId]).catch(() => []); return a ? classicPath(a) : String(t.assetId) }
    return undefined
  }
  const tsBrief = async t => ({ name: tsLabel(t), external_id: t.externalId || undefined, id: t.id, instance: t.instanceId ? nid(t.instanceId) : undefined, unit: t.unit || t.unitExternalId || undefined, step: t.isStep || undefined, string: t.isString || undefined, asset: await tsAssetPath(t), description: t.description ? String(t.description).slice(0, 200) : undefined })

  // ---- datapoints --------------------------------------------------------------------------------------------------------
  async function rawRead(t, from, to, cap) {
    const pts = []; let cursor, complete = true, reason = '', calls = 0
    for (;;) {
      const limit = Math.min(C.dp_page, cap - pts.length)
      if (limit <= 0) { complete = false; reason = `stopped after ${pts.length} points (max_points)`; break }
      const r = await req('POST', '/timeseries/data/list', { body: { items: [{ ...tsIdOf(t), start: from, end: to, limit, includeStatus: true, ignoreBadDataPoints: false, ...(cursor ? { cursor } : {}) }] } })
      calls++
      const it = items(r)[0] || {}
      pts.push(...(it.datapoints || []))
      cursor = it.nextCursor
      if (!cursor || !(it.datapoints || []).length) break
      if (calls > 5000) { complete = false; reason = 'too many pages'; break }
    }
    return { pts, complete, reason, calls }
  }

  const H = {
    async connection_info() {
      const i = await info()
      const md = await mode()
      const insp = await req('GET', '/token/inspect').then(r => r.data).catch(e => ({ error: e.message.slice(0, 160) }))
      const caps = (insp?.capabilities || []).map(c => { const k = Object.keys(c).find(x => /Acl$/.test(x)); return k ? `${k}:${(c[k].actions || []).join('/')}${c[k].scope && !c[k].scope.all ? ` (${Object.keys(c[k].scope)[0]})` : ''}` : null }).filter(Boolean)
      const count = async (path, body = {}) => req('POST', path, { body: path.startsWith('/files') ? body : { aggregate: 'count', ...body } }).then(r => items(r)[0]?.count ?? null).catch(() => null)
      const counts = md === 'classic'
        ? { assets: await count('/assets/aggregate'), timeseries: await count('/timeseries/aggregate'), events: await count('/events/aggregate'), files: await count('/files/aggregate') }
        : { assets: await req('POST', '/models/instances/aggregate', { body: { view: CDM.asset, aggregates: [{ count: { property: 'externalId' } }], instanceType: 'node' } }).then(r => items(r)[0]?.aggregates?.[0]?.value ?? null).catch(() => null), timeseries: await count('/timeseries/aggregate') }
      return { ...i, organisation: md === 'classic' ? 'classic (asset-centric)' : 'data model (Cognite Core Data Model)', counts, capabilities: caps.slice(0, 60), ...(insp?.error ? { capabilities_error: insp.error } : {}), write_operations_allowed: [...writes] }
    },

    async search_assets(a) {
      const limit = clampInt(a.limit, 1, 1000, 50)
      const md = await mode()
      if (md === 'classic') {
        const filter = {}
        if (a.under) { const p = await resolveAsset(a.under); filter.assetSubtreeIds = [{ id: p.a.id }] }
        if (a.metadata && typeof a.metadata === 'object') filter.metadata = Object.fromEntries(Object.entries(a.metadata).map(([k, v]) => [String(k), String(v)]))
        const r = a.query ? await req('POST', '/assets/search', { body: { search: { query: String(a.query) }, filter, limit } }) : await req('POST', '/assets/list', { body: { filter, limit, aggregatedProperties: ['childCount', 'path', 'depth'] } })
        let list = items(r)
        const noPath = list.filter(x => !x.aggregates?.path).map(x => x.id)
        if (noPath.length) { for (const id of noPath) cache.delete(id); await classicByIds(noPath); list = list.map(x => cache.get(x.id) || x) }
        return { matches: list.length, assets: await Promise.all(list.map(async x => ({ ...(await classicBrief(x)), description: x.description ? String(x.description).slice(0, 160) : undefined }))) }
      }
      const body = { view: CDM.asset, limit, ...(a.query ? { query: String(a.query), properties: ['name', 'description', 'aliases'] } : {}) }
      if (a.under) { const p = await resolveAsset(a.under); body.filter = { containsAny: { property: P(CDM.asset, 'path'), values: [{ space: p.n.space, externalId: p.n.externalId }] } } }
      const list = items(await req('POST', '/models/instances/search', { body }))
      for (const n of list) cache.set(nid(n), n)
      return { matches: list.length, assets: await Promise.all(list.map(async n => ({ ...(await dmBrief(n)), description: propsOf(n, CDM.asset).description ? String(propsOf(n, CDM.asset).description).slice(0, 160) : undefined }))) }
    },

    async browse_assets(a) {
      const depth = clampInt(a.depth, 1, 4, 1)
      const md = await mode()
      if (md === 'classic') {
        const start = a.asset ? await resolveAsset(a.asset) : null
        const kids = async id => items(await req('POST', '/assets/list', { body: { filter: id == null ? { root: true } : { parentIds: [id] }, limit: C.page_size, aggregatedProperties: ['childCount', 'path', 'depth'] } }))
        const walk = async (x, d) => { cache.set(x.id, x); const n = x.aggregates?.childCount || 0; return { name: x.name, external_id: x.externalId || undefined, children: n, ...(d < depth && n ? { items: await Promise.all((await kids(x.id)).slice(0, 200).map(k => walk(k, d + 1))) } : {}) } }
        const top = await kids(start ? start.a.id : null)
        return { at: start ? start.path : '(root assets)', items: await Promise.all(top.slice(0, 500).map(x => walk(x, 1))), ...(top.length > 500 ? { note: `first 500 of ${top.length}` } : {}) }
      }
      const start = a.asset ? await resolveAsset(a.asset) : null
      const kids = async n => items(await req('POST', '/models/instances/list', { body: { instanceType: 'node', sources: [{ source: CDM.asset }], filter: n ? { equals: { property: P(CDM.asset, 'parent'), value: { space: n.space, externalId: n.externalId } } } : { not: { exists: { property: P(CDM.asset, 'parent') } } }, limit: C.page_size } }))
      const walk = async (x, d) => { cache.set(nid(x), x); const ks = d < depth ? await kids(x) : null; return { name: propsOf(x, CDM.asset).name || x.externalId, instance: nid(x), ...(ks ? { children: ks.length, items: await Promise.all(ks.slice(0, 200).map(k => walk(k, d + 1))) } : {}) } }
      const top = await kids(start ? start.n : null)
      return { at: start ? start.path : '(root assets)', items: await Promise.all(top.slice(0, 500).map(x => walk(x, 1))) }
    },

    async get_asset(a) {
      const x = await resolveAsset(a.asset)
      if (x.kind === 'classic') {
        const sub = [{ id: x.a.id }]
        const cnt = async (path, filter) => req('POST', path, { body: path.startsWith('/files') ? { filter } : { aggregate: 'count', filter } }).then(r => items(r)[0]?.count ?? null).catch(() => null)
        let ts = [], unreadable
        try { ts = items(await req('POST', '/timeseries/list', { body: { filter: { assetIds: [x.a.id] }, limit: 100 } })) }
        catch (e) { if (e?.status !== 403) throw e; unreadable = `time series: ${e.message}` }   // the asset itself is still answered
        return { ...(unreadable ? { not_readable: unreadable } : {}), name: x.a.name, path: x.path, external_id: x.a.externalId, id: x.a.id, description: x.a.description, metadata: x.a.metadata, labels: (x.a.labels || []).map(l => l.externalId), source: x.a.source, children: x.a.aggregates?.childCount,
          linked: { timeseries: ts.length, timeseries_under: await cnt('/timeseries/aggregate', { assetSubtreeIds: sub }), events_under: await cnt('/events/aggregate', { assetSubtreeIds: sub }), files_under: await cnt('/files/aggregate', { assetSubtreeIds: sub }) },
          timeseries: await Promise.all(ts.slice(0, 100).map(tsBrief)) }
      }
      const p = propsOf(x.n, CDM.asset)
      let ts = [], unreadable
      try { ts = items(await req('POST', '/models/instances/list', { body: { instanceType: 'node', sources: [{ source: CDM.ts }], filter: { containsAny: { property: P(CDM.ts, 'assets'), values: [{ space: x.n.space, externalId: x.n.externalId }] } }, limit: 100 } })) }
      catch (e) { if (e?.status !== 403) throw e; unreadable = `time series: ${e.message}` }
      return { ...(unreadable ? { not_readable: unreadable } : {}), name: p.name, path: x.path, instance: nid(x.n), description: p.description, aliases: p.aliases, tags: p.tags, source_id: p.sourceId, asset_class: p.assetClass, type: p.type,
        timeseries: ts.map(t => { const q = propsOf(t, CDM.ts); return { name: q.name || t.externalId, instance: nid(t), unit: q.sourceUnit || q.unit?.externalId, step: q.isStep || undefined, type: q.type } }) }
    },

    async list_assets(a) {
      const limit = clampInt(a.limit, 1, 1000, 1000), page = clampInt(a.page, 1, 100000, 1)
      const md = await mode()
      if (md === 'classic') {
        let cursor, got = [], p = 0
        for (;;) {   // pages are cursor-based in CDF; walk to the requested page (cached between pages by the caller's order)
          const r = await req('POST', '/assets/list', { body: { limit, cursor, aggregatedProperties: ['path'] } })
          p++; cursor = r.data?.nextCursor
          if (p === page) { got = items(r); break }
          if (!cursor || p * limit >= C.asset_scan_cap) break
        }
        for (const x of got) cache.set(x.id, x)
        const out = await Promise.all(got.map(async x => { const path = await classicPath(x); return { key: path, label: x.name, type: x.metadata?.type || x.metadata?.TYPE || undefined, location: path.includes('/') ? path.split('/').slice(0, -1).join(' / ') : undefined, aliases: x.externalId && x.externalId !== x.name ? [x.externalId] : undefined } }))
        return { page, assets: out, more: !!cursor && got.length === limit }
      }
      let cursor, got = [], p = 0
      for (;;) {
        const r = await req('POST', '/models/instances/list', { body: { instanceType: 'node', sources: [{ source: CDM.asset }], limit, cursor } })
        p++; cursor = r.data?.nextCursor
        if (p === page) { got = items(r); break }
        if (!cursor) break
      }
      for (const n of got) cache.set(nid(n), n)
      const out = await Promise.all(got.map(async n => { const path = await dmPath(n); return { key: path, label: propsOf(n, CDM.asset).name || n.externalId, location: path.includes('/') ? path.split('/').slice(0, -1).join(' / ') : undefined, aliases: (propsOf(n, CDM.asset).aliases || []).slice(0, 5) } }))
      return { page, assets: out, more: !!cursor && got.length === limit }
    },

    async search_timeseries(a) {
      const limit = clampInt(a.limit, 1, 1000, 50)
      const filter = {}
      if (a.unit) filter.unit = String(a.unit)
      if (a.is_string != null) filter.isString = !!a.is_string
      if (a.metadata && typeof a.metadata === 'object') filter.metadata = Object.fromEntries(Object.entries(a.metadata).map(([k, v]) => [String(k), String(v)]))
      let x = null
      if (a.asset) {
        x = await resolveAsset(a.asset)
        if (x.kind === 'dm') {
          const sub = items(await req('POST', '/models/instances/list', { body: { instanceType: 'node', sources: [{ source: CDM.asset }], filter: { containsAny: { property: P(CDM.asset, 'path'), values: [{ space: x.n.space, externalId: x.n.externalId }] } }, limit: 1000 } }))
          const assets = [x.n, ...sub].map(n => ({ space: n.space, externalId: n.externalId }))
          const body = { view: CDM.ts, limit, filter: { containsAny: { property: P(CDM.ts, 'assets'), values: assets.slice(0, 1000) } }, ...(a.query ? { query: String(a.query), properties: ['name', 'description'] } : {}) }
          const list = items(await req('POST', '/models/instances/search', { body }))
          return { matches: list.length, under: x.path, timeseries: list.map(t => { const q = propsOf(t, CDM.ts); return { name: q.name || t.externalId, instance: nid(t), unit: q.sourceUnit, step: q.isStep || undefined, type: q.type, description: q.description } }) }
        }
        filter.assetSubtreeIds = [{ id: x.a.id }]
      }
      const r = a.query ? await req('POST', '/timeseries/search', { body: { search: { query: String(a.query) }, filter, limit } }) : await req('POST', '/timeseries/list', { body: { filter, limit } })
      const list = items(r)
      return { matches: list.length, ...(x ? { under: x.path } : {}), timeseries: await Promise.all(list.map(tsBrief)) }
    },

    async get_timeseries(a) {
      const t = await resolveTs(a.timeseries)
      const latest = await req('POST', '/timeseries/data/latest', { body: { items: [{ ...tsIdOf(t), includeStatus: true, ignoreBadDataPoints: false }], ignoreUnknownIds: true } }).then(r => items(r)[0]?.datapoints?.[0]).catch(() => null)
      return { ...(await tsBrief(t)), description: t.description, metadata: t.metadata, data_set: t.dataSetId, security_categories: t.securityCategories?.length || undefined, created: t.createdTime ? iso(t.createdTime) : undefined,
        latest: latest ? { value: latest.value, time: iso(latest.timestamp), status: statusClass(latest.status), age_seconds: Math.round((now() - latest.timestamp) / 1000) } : null }
    },

    async get_current_values(a) {
      let list = []
      const errors = []
      let scope
      if (a.asset) {
        const x = await resolveAsset(a.asset)
        const dmList = async assets => items(await req('POST', '/models/instances/list', { body: { instanceType: 'node', sources: [{ source: CDM.ts }], filter: { containsAny: { property: P(CDM.ts, 'assets'), values: assets } }, limit: C.current_series } }))
          .map(n => ({ instanceId: { space: n.space, externalId: n.externalId }, name: propsOf(n, CDM.ts).name, unit: propsOf(n, CDM.ts).sourceUnit }))
        if (x.kind === 'classic') list = items(await req('POST', '/timeseries/list', { body: { filter: { assetIds: [x.a.id] }, limit: C.current_series } }))
        else list = await dmList([{ space: x.n.space, externalId: x.n.externalId }])
        if (!list.length && a.subtree !== false) {   // a parent (a line, an area): read the time series of everything under it
          if (x.kind === 'classic') list = items(await req('POST', '/timeseries/list', { body: { filter: { assetSubtreeIds: [{ id: x.a.id }] }, limit: C.current_series } }))
          else { const sub = items(await req('POST', '/models/instances/list', { body: { instanceType: 'node', sources: [{ source: CDM.asset }], filter: { containsAny: { property: P(CDM.asset, 'path'), values: [{ space: x.n.space, externalId: x.n.externalId }] } }, limit: 1000 } })); list = await dmList(sub.map(n => ({ space: n.space, externalId: n.externalId }))) }
          scope = { under: x.path, from_subtree: true, ...(list.length >= C.current_series ? { complete: false, reason: `first ${C.current_series} time series under ${x.path}; ask for a smaller part of the tree` } : {}) }
        }
      }
      for (const r of [].concat(a.timeseries || []).slice(0, C.current_series)) { try { list.push(await resolveTs(r)) } catch (e) { errors.push({ timeseries: String(r), error: e.message }) } }
      if (!list.length && !errors.length) throw bad('give time series, or an asset that has time series')
      const before = a.before ? toMs(a.before, 'before', now()) : undefined
      const out = []
      for (let i = 0; i < list.length; i += 100) {
        const batch = list.slice(i, i + 100)
        const r = await req('POST', '/timeseries/data/latest', { body: { items: batch.map(t => ({ ...tsIdOf(t), includeStatus: true, ignoreBadDataPoints: false, ...(before ? { before } : {}) })), ignoreUnknownIds: true } })
        items(r).forEach((it, k) => { const t = batch.find(b => (b.id && b.id === it.id) || (b.instanceId && it.instanceId && nid(b.instanceId) === nid(it.instanceId))) || batch[k]; const p = (it.datapoints || [])[0]
          out.push({ timeseries: tsLabel(t), external_id: t.externalId || undefined, unit: t.unit || it.unit || undefined, ...(p ? { value: p.value, time: iso(p.timestamp), status: statusClass(p.status), age_seconds: Math.round((now() - p.timestamp) / 1000) } : { value: null, note: 'no data points' }) }) })
      }
      return { ...(scope || {}), results: out, ...(errors.length ? { errors } : {}) }
    },

    async get_datapoints(a) {
      const t = await resolveTs(a.timeseries)
      const from = toMs(a.from, 'from', now()), to = toMs(a.to || 'now', 'to', now())
      if (from >= to) throw bad('from must be before to')
      const cap = clampInt(a.max_points, 1, C.history_cap, Math.min(20000, C.history_cap))
      const r = await rawRead(t, from, to, cap)
      const inc = a.include_points ?? r.pts.length <= 2000
      const fmt = p => ({ t: iso(p.timestamp), v: p.value, ...(p.status && statusClass(p.status) !== 'good' ? { status: statusClass(p.status) } : {}) })
      return { timeseries: tsLabel(t), unit: t.unit || undefined, from: iso(from), to: iso(to), points_read: r.pts.length, complete: r.complete, ...(r.reason ? { reason: r.reason + '; use get_aggregates for long ranges' } : {}), stats: dpStats(r.pts, t.isString),
        ...(inc ? { points: r.pts.map(fmt) } : { points_sample: [...r.pts.slice(0, 100), ...r.pts.slice(-100)].map(fmt), note: 'points omitted (more than 2,000); stats cover every point read' }) }
    },

    async get_aggregates(a) {
      const refs = [].concat(a.timeseries || []).slice(0, C.agg_series)
      if (!refs.length) throw bad('give at least one time series')
      const tz0 = a.time_zone ? String(a.time_zone) : C.time_zone
      const from = localDayMs(a.from, tz0) ?? toMs(a.from, 'from', now()), to = (a.to && localDayMs(a.to, tz0)) ?? toMs(a.to || 'now', 'to', now())
      if (from >= to) throw bad('from must be before to')
      const g = a.granularity ? granularity(a.granularity) : autoGranularity(from, to)
      if ((to - from) / g.ms > 1_000_000) throw bad(`that is ${Math.round((to - from) / g.ms)} intervals per series: use a larger granularity or a shorter range`)
      const aggs = a.aggregates && a.aggregates.length ? a.aggregates : ['average', 'min', 'max', 'count', 'countGood', 'countBad']
      const tz = a.time_zone ? String(a.time_zone) : C.time_zone
      if (tz && !/^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+){0,2}$|^UTC([+-]\d{2}:\d{2})?$/.test(tz)) throw bad(`time zone "${tz.slice(0, 40)}" is not valid (e.g. Asia/Kolkata, Europe/London, UTC+05:30)`)
      const results = []
      for (const r0 of refs) {
        let t
        try { t = await resolveTs(r0) } catch (e) { results.push({ timeseries: String(r0), error: e.message }); continue }
        if (t.isString) { results.push({ timeseries: tsLabel(t), error: 'string time series cannot be aggregated (use get_datapoints)' }); continue }
        const rows = []; let cursor, calls = 0
        for (;;) {
          const r = await req('POST', '/timeseries/data/list', { body: { items: [{ ...tsIdOf(t), start: from, end: to, granularity: g.g, aggregates: aggs, limit: C.agg_page, ...(tz && g.ms >= 36e5 ? { timeZone: tz } : {}), ...(cursor ? { cursor } : {}) }] } })
          calls++
          const it = items(r)[0] || {}
          rows.push(...(it.datapoints || []))
          cursor = it.nextCursor
          if (!cursor || !(it.datapoints || []).length || calls > 1000) break
        }
        // overall figures: time-weighted average across intervals (each weighted by its length), min/max with time
        let wsum = 0, wlen = 0, min = Infinity, max = -Infinity, minT = null, maxT = null, count = 0, good = 0, badN = 0, sum = 0
        rows.forEach((row, k) => {
          const len = Math.min(g.ms, (rows[k + 1]?.timestamp ?? to) - row.timestamp)
          if (row.average != null) { wsum += row.average * len; wlen += len }
          if (row.min != null && row.min < min) { min = row.min; minT = row.timestamp } if (row.max != null && row.max > max) { max = row.max; maxT = row.timestamp }
          count += row.count || 0; good += row.countGood || 0; badN += row.countBad || 0; sum += row.sum || 0
        })
        results.push({ timeseries: tsLabel(t), external_id: t.externalId || undefined, unit: t.unit || undefined, granularity: g.g, intervals: rows.length, calls,
          rows: rows.slice(0, 2000).map(row => ({ start: iso(row.timestamp), ...Object.fromEntries(aggs.filter(k => row[k] != null).map(k => [k, row[k]])) })),
          ...(rows.length > 2000 ? { note: 'first 2,000 intervals listed; totals cover all' } : {}),
          total: { ...(wlen ? { average: round(wsum / wlen) } : {}), ...(min !== Infinity ? { min, min_interval: iso(minT), max, max_interval: iso(maxT) } : {}), ...(aggs.includes('count') ? { count } : {}), ...(aggs.includes('sum') ? { sum: round(sum) } : {}), ...(aggs.includes('countGood') ? { count_good: good } : {}), ...(aggs.includes('countBad') ? { count_bad: badN } : {}) } })
      }
      return { from: iso(from), to: iso(to), time_zone: tz && g.ms >= 36e5 ? tz : 'UTC', results, note: 'CDF aggregates: "average" is time-weighted within each interval; min/max are per interval (get_datapoints finds the exact time); intervals without data are omitted.' }
    },

    async search_events(a) {
      const from = toMs(a.from || '-30d', 'from', now()), to = toMs(a.to || 'now', 'to', now())
      const filter = { activeAtTime: { min: from, max: to } }
      let x = null
      if (a.asset) { x = await resolveAsset(a.asset); if (x.kind !== 'classic') throw bad('events belong to classic projects; in a data-model project use query_instances on the activity view (e.g. cdf_cdm:CogniteActivity/v1)'); filter.assetSubtreeIds = [{ id: x.a.id }] }
      if (a.type) filter.type = String(a.type)
      if (a.subtype) filter.subtype = String(a.subtype)
      if (a.source) filter.source = String(a.source)
      const all = []; let cursor, complete = true
      if (a.text) all.push(...items(await req('POST', '/events/search', { body: { search: { description: String(a.text) }, filter, limit: 1000 } })))
      else for (;;) {
        const r = await req('POST', '/events/list', { body: { filter, limit: C.page_size, cursor, sort: [{ property: ['startTime'], order: 'desc' }] } })
        all.push(...items(r)); cursor = r.data?.nextCursor
        if (!cursor) break
        if (all.length >= C.event_cap) { complete = false; break }
      }
      const aIds = [...new Set(all.flatMap(e => e.assetIds || []))].slice(0, 2000)
      const assets = new Map(await Promise.all((await classicByIds(aIds).catch(() => [])).map(async z => [z.id, await classicPath(z)])))
      const cnt = fn => all.reduce((m, e) => { for (const k of [].concat(fn(e))) m[k] = (m[k] || 0) + 1; return m }, {})
      const dur = all.reduce((s, e) => s + (e.startTime && e.endTime ? Math.max(0, Math.min(e.endTime, to) - Math.max(e.startTime, from)) : 0), 0)
      const limit = clampInt(a.limit, 1, 5000, 200)
      return { from: iso(from), to: iso(to), ...(x ? { under: x.path } : {}), events_read: all.length, complete, ...(complete ? {} : { reason: `stopped at ${C.event_cap} events; narrow the filter or window` }),
        by_type: cnt(e => e.type || 'none'), by_subtype: cnt(e => e.subtype || 'none'), by_asset: cnt(e => (e.assetIds || []).slice(0, 3).map(id => assets.get(id) || String(id))), total_duration_hours: round(dur / 36e5),
        events: all.slice(0, limit).map(e => ({ type: e.type, subtype: e.subtype, start: e.startTime ? iso(e.startTime) : undefined, end: e.endTime ? iso(e.endTime) : undefined, hours: e.startTime && e.endTime ? round((e.endTime - e.startTime) / 36e5) : undefined, description: e.description ? String(e.description).slice(0, 300) : undefined, assets: (e.assetIds || []).slice(0, 5).map(id => assets.get(id) || id), source: e.source, external_id: e.externalId, metadata: e.metadata })) }
    },

    async list_files(a) {
      const limit = clampInt(a.limit, 1, 1000, 100)
      const filter = {}
      if (a.asset) { const x = await resolveAsset(a.asset); if (x.kind !== 'classic') throw bad('in a data-model project use query_instances on cdf_cdm:CogniteFile/v1'); filter.assetSubtreeIds = [{ id: x.a.id }] }
      if (a.mime_type) filter.mimeType = String(a.mime_type)
      const r = a.name ? await req('POST', '/files/search', { body: { search: { name: String(a.name) }, filter } }) : await req('POST', '/files/list', { body: { filter, limit } })
      const list = items(r).slice(0, limit)
      return { count: list.length, files: list.map(f => ({ name: f.name, type: f.mimeType, size: f.size ?? undefined, source: f.source, directory: f.directory, updated: f.lastUpdatedTime ? iso(f.lastUpdatedTime) : undefined, uploaded: f.uploaded, external_id: f.externalId, id: f.id })) }
    },

    async get_relationships(a) {
      const x = ref(a.external_id, 'external id'), limit = clampInt(a.limit, 1, 1000, 200), dir = a.direction || 'both'
      const out = []
      if (dir !== 'target') out.push(...items(await req('POST', '/relationships/list', { body: { filter: { sourceExternalIds: [x] }, limit } })).map(r => ({ direction: 'from this', to: r.targetExternalId, to_type: r.targetType, type: r.labels?.map(l => l.externalId).join(',') || undefined, confidence: r.confidence, valid_from: r.startTime ? iso(r.startTime) : undefined, valid_to: r.endTime ? iso(r.endTime) : undefined })))
      if (dir !== 'source') out.push(...items(await req('POST', '/relationships/list', { body: { filter: { targetExternalIds: [x] }, limit } })).map(r => ({ direction: 'to this', from: r.sourceExternalId, from_type: r.sourceType, type: r.labels?.map(l => l.externalId).join(',') || undefined, confidence: r.confidence, valid_from: r.startTime ? iso(r.startTime) : undefined, valid_to: r.endTime ? iso(r.endTime) : undefined })))
      return { external_id: x, count: out.length, relationships: out }
    },

    async list_data_models(a) {
      const r = await req('GET', '/models/datamodels', { query: { limit: 1000, inlineViews: true, ...(a.space ? { space: String(a.space) } : {}) } })
      const t = a.search ? String(a.search).toLowerCase() : ''
      const models = items(r).filter(m => !t || `${m.name || ''} ${m.externalId} ${(m.views || []).map(v => v.externalId).join(' ')}`.toLowerCase().includes(t))
      return { count: models.length, models: models.slice(0, 100).map(m => ({ model: `${m.space}:${m.externalId}/${m.version}`, name: m.name, description: m.description ? String(m.description).slice(0, 200) : undefined,
        views: (m.views || []).filter(v => !t || `${v.externalId} ${v.name || ''}`.toLowerCase().includes(t) || `${m.name || ''} ${m.externalId}`.toLowerCase().includes(t)).slice(0, 60).map(v => ({ view: `${v.space}:${v.externalId}/${v.version}`, properties: Object.keys(v.properties || {}).slice(0, 40) })) })) }
    },

    async query_instances(a) {
      const v = parseView(a.view)
      const limit = clampInt(a.limit, 1, 1000, 100)
      const where = a.where && typeof a.where === 'object' ? a.where : {}
      const conds = Object.entries(where).map(([k, val]) => {
        if (!/^[A-Za-z0-9_]{1,255}$/.test(k)) throw bad(`"${k}" is not a property name`)
        const prop = P(v, k)
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          if ('prefix' in val) return { prefix: { property: prop, value: val.prefix } }
          if ('in' in val) return { in: { property: prop, values: [].concat(val.in) } }
          const range = Object.fromEntries(['gt', 'gte', 'lt', 'lte'].filter(o => o in val).map(o => [o, val[o]]))
          if (Object.keys(range).length) return { range: { property: prop, ...range } }
          if ('space' in val && 'externalId' in val) return { equals: { property: prop, value: val } }
          throw bad(`filter on ${k}: use a value, {"prefix":…}, {"in":[…]} or {"gte":…,"lt":…}`)
        }
        return { equals: { property: prop, value: val } }
      })
      const filter = conds.length === 1 ? conds[0] : conds.length ? { and: conds } : undefined
      const r = a.query
        ? await req('POST', '/models/instances/search', { body: { view: v, query: String(a.query), limit, ...(filter ? { filter } : {}) } })
        : await req('POST', '/models/instances/list', { body: { instanceType: 'node', sources: [{ source: v }], limit, ...(filter ? { filter } : {}) } })
      const want = a.properties && a.properties.length ? new Set(a.properties.map(String)) : null
      const list = items(r)
      return { view: a.view, count: list.length, more: !!r.data?.nextCursor, instances: list.map(n => { const p = propsOf(n, v); return { instance: nid(n), ...Object.fromEntries(Object.entries(p).filter(([k]) => !want || want.has(k))) } }) }
    },

    async list_endpoints(a) {
      const area = a.area ? String(a.area).toLowerCase() : '', t = a.search ? String(a.search).toLowerCase() : ''
      const visible = OPS.filter(o => !deny.some(d => o.p.startsWith(d)))
      if (!area && !t) {
        const by = {}
        for (const o of visible) { const k = o.tag || 'Other'; by[k] = by[k] || { read: 0, write: 0 }; by[k][o.read ? 'read' : 'write']++ }
        return { endpoints: OPS.length, reachable: visible.length, areas: Object.entries(by).sort((x, y) => (y[1].read + y[1].write) - (x[1].read + x[1].write)).map(([k, v2]) => ({ area: k, ...v2 })), note: 'Pass area (or search) to list endpoints. Reads run through call_api; writes only through call_api_write when the administrator listed their operation.' }
      }
      const eps = visible.filter(o => (!area || (o.tag || '').toLowerCase().includes(area)) && (!t || `${o.p} ${o.s} ${o.id}`.toLowerCase().includes(t))).slice(0, 150)
      return { count: eps.length, endpoints: eps.map(o => ({ method: o.m, path: o.p, summary: o.s, operation: o.id, kind: o.read ? 'read' : 'write', allowed: o.read || writes.has(o.id), permission: o.caps, query: (o.q || []).filter(q => q.in === 'q').map(q => `${q.n}${q.r ? '*' : ''}`), body: o.b })) }
    },

    async call_api(a) {
      const m = String(a.method || 'GET').toUpperCase()
      const path = String(a.path || '')
      if (/\{[^}]+\}/.test(path)) throw bad('replace the {placeholders} in the path with real values')
      if (/\.\.|\/\/|[\u0000-\u001f]/.test(path) || /^\/?api\//.test(path)) throw bad('invalid path (give it relative to the project, e.g. /sequences/list)')
      if (deny.some(d => ('/' + path.replace(/^\/+/, '')).startsWith(d))) throw bad(`${path.split('/').slice(0, 2).join('/')} is not reachable through this connection (administrator setting).`)
      const o = checkRequest(m, path, a.query || {}, a.body)
      if (!o.read) throw bad(`${m} ${o.p} changes data (${(o.caps || []).join(', ') || 'write'}); use call_api_write if the administrator allowed operation ${o.id}.`)
      const r = await call(m, path, { query: a.query || {}, body: m === 'GET' ? undefined : (a.body || {}), operation: o.id })
      const text = JSON.stringify(r.data ?? null), max = C.max_response_kb * 1024
      return { method: m, path, operation: o.id, ...(text.length > max ? { truncated: true, bytes: text.length, data_preview: text.slice(0, max), note: `answer larger than ${C.max_response_kb} KB; use limit/cursor or a filter` } : { data: r.data }) }
    },

    async call_api_write(a) {
      if (!writes.size) throw bad('this connection allows no changes to Cognite (no write operations are listed in its settings).')
      const m = String(a.method || '').toUpperCase(), path = String(a.path || '')
      if (deny.some(d => ('/' + path.replace(/^\/+/, '')).startsWith(d))) throw bad('that area is not reachable through this connection.')
      const o = checkRequest(m, path, a.query || {}, a.body)
      if (!writes.has(o.id)) throw bad(`operation ${o.id} (${m} ${o.p}) is not allowed for this connection. Allowed: ${[...writes].join(', ')}`)
      const r = await call(m, path, { query: a.query || {}, body: a.body || {}, operation: o.id, write: true })
      return { operation: o.id, method: m, path, status: r.status ?? 200, data: r.data ?? null }
    },
  }

  return { async call(name, args) { const h = H[name]; if (!h) throw bad(`unknown tool ${name}`); return h(args || {}) }, _mode: mode, _resolveAsset: resolveAsset, _resolveTs: resolveTs }
}
