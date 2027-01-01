// tools/pi-connector/pi-core.mjs — the read-only AVEVA PI System logic behind the Mosaic PI connector.
//
// Pure functions + tool implementations over an injected `get(path, params)` that performs one HTTP GET against
// PI Web API (JSON). No transport and no secrets here, so it is unit-tested against the simulator in ./sim and
// reused unchanged by the MCP bridge (pi-mcp.mjs).
//
// Read-only by construction: only GET is ever issued (PI Web API writes need POST/PUT/PATCH/DELETE, which the
// transport does not have), only the endpoints below, and every value a model passes is validated before it
// becomes a query parameter.
//
// What the AI gets, and why it can trust it:
//   * names, not opaque ids: tags, PI points and AF attributes are addressed by name or path
//     (\\SERVER\tag, \\AFSERVER\Database\Element|Attribute); WebIds stay inside the connector;
//   * quality on every value: PI's Good / Questionable / Substituted flags and system digital states
//     (I/O Timeout, Shutdown, Bad Input, Comm Fail …) are reported, and bad values never enter an average;
//   * exact aggregates from the PI Data Archive itself (summaries, time-weighted by default), so "average flow
//     last week" is PI's number, not an average of a sample;
//   * nothing silently cut: paged reads report complete:false with the reason, and the caller is told to use a
//     summary or a shorter range instead.

export const PAGE = 10000             // recorded values per PI Web API call (PI's default server cap is 150,000)
export const ROW_CAP = 200000         // values read for one tag in one history call before it reports partial
export const POINT_SCAN_CAP = 50000   // points scanned for a descriptor search
export const TAGS_PER_CALL = 100      // tags in one current-values call
export const HISTORY_TAGS = 20        // tags in one history call
export const SUMMARY_TAGS = 50        // tags in one summary call
export const FRAME_CAP = 5000         // event frames read for one search
const SUMMARY_TYPES = ['Average', 'Minimum', 'Maximum', 'Total', 'Count', 'StdDev', 'Range', 'PercentGood', 'PopulationStdDev', 'Delta']

// ---- validation --------------------------------------------------------------------------------
// PI time expressions (*, t, y, *-1d, t+6h, 2026-12-01, 2026-12-01T06:00:00Z, "01-Dec-26 06:00") or ISO.
const TIME = /^[A-Za-z0-9 :.+\-*/,TZ]{1,48}$/
export function piTime(v, name) {
  const s = String(v ?? '').trim()
  if (!s) throw bad(`${name} is required (a PI time such as *-7d, t, y, or an ISO date like 2026-12-01T06:00:00Z)`)
  if (!TIME.test(s)) throw bad(`${name} "${s.slice(0, 40)}" is not a PI time (use *-7d, t, y, *, or an ISO date)`)
  return s
}
const INTERVAL = /^\d{1,6}(\.\d{1,3})?\s*(ms|s|sec|m|min|h|hr|d|day|w|wk|mo|month|y|yr)s?$/i
export function piInterval(v, name = 'interval') {
  const s = String(v ?? '').trim()
  if (!INTERVAL.test(s)) throw bad(`${name} "${s.slice(0, 20)}" is not an interval (e.g. 10m, 1h, 1d)`)
  return s.replace(/\s+/g, '')
}
// A tag or path: printable, no control characters, bounded. PI names may contain spaces, dots, dashes, #, /.
const REF = /^[^\u0000-\u001f"<>]{1,400}$/
export function piRef(v) {
  const s = String(v ?? '').trim()
  if (!REF.test(s)) throw bad(`"${s.slice(0, 60)}" is not a valid tag or path`)
  return s
}
const FILTER = /^[^\u0000-\u001f"<>]{1,200}$/
function filterOf(v, fallback = '*') { const s = String(v ?? '').trim(); if (!s) return fallback; if (!FILTER.test(s)) throw bad('search text contains characters PI does not accept'); return s }
function bad(msg) { return Object.assign(new Error(msg), { code: -32602 }) }
const clampInt = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.floor(n))) : d }

// ---- PI errors -> cause and what to do -----------------------------------------------------------
export function piError(status, body, what = '') {
  let msgs = []
  try { const j = JSON.parse(body); msgs = [].concat(j?.Errors || j?.Message || j?.message || []).map(String) } catch { if (body) msgs = [String(body).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)] }
  const m = msgs.join(' ').slice(0, 400)
  const at = what ? ` (${what})` : ''
  if (status === 401) return `PI Web API refused the sign-in${at}. Check the user and password, and that Basic (or Bearer) is enabled in PI Web API's Authentication Methods.${m ? ' ' + m : ''}`
  if (status === 403) return `PI Web API: the account may not read this${at}. It needs read access in PI (a PI mapping with read on the points) and in AF (read on the database).${m ? ' ' + m : ''}`
  if (status === 404) return `PI Web API: not found${at}.${m ? ' ' + m : ''} Check the name, or search for it first.`
  if (status === 502 || /could not connect|unable to connect|not connected|PI Data Archive.*unavailable/i.test(m)) return `PI Web API could not reach the PI Data Archive or AF server${at}: ${m || `HTTP ${status}`}`
  if (status === 409 && /exceed/i.test(m)) return `PI Web API: too many values in one call${at}: ${m}. Use a summary or a shorter range.`
  return `PI Web API HTTP ${status}${at}: ${m || 'no detail'}`
}

// ---- values -------------------------------------------------------------------------------------
// A PI value object → { t, v, good, state?, questionable?, substituted? }. Digital states keep their name; a
// system digital state (IsSystem) with Good:false is a bad value (I/O Timeout, Shutdown …), never a number.
export function normValue(x) {
  if (!x || typeof x !== 'object') return { t: null, v: null, good: false, state: 'No Data' }
  const o = { t: x.Timestamp ?? null, v: null, good: x.Good !== false }
  const val = x.Value
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    o.state = String(val.Name ?? '')
    if (val.IsSystem) { o.good = false; o.system = true } else o.v = val.Name ?? val.Value
  } else o.v = val ?? null
  if (x.Questionable) o.questionable = true
  if (x.Substituted) o.substituted = true
  if (x.Annotated) o.annotated = true
  if (o.v === null && !o.state) o.good = false
  return o
}
// Statistics over recorded values: event-weighted (each stored value counts once), good numeric values only.
export function eventStats(rows) {
  let n = 0, bad = 0, sum = 0, min = Infinity, max = -Infinity, first = null, last = null
  const states = {}
  for (const r of rows) {
    if (!first) first = r.t; last = r.t
    if (!r.good) { bad++; if (r.state) states[r.state] = (states[r.state] || 0) + 1; continue }
    if (typeof r.v === 'number' && Number.isFinite(r.v)) { n++; sum += r.v; if (r.v < min) min = r.v; if (r.v > max) max = r.v }
    else if (r.state) states[r.state] = (states[r.state] || 0) + 1
  }
  return { values: rows.length, good_numeric: n, bad, ...(n ? { min, max, mean: round(sum / n), mean_basis: 'event-weighted (each stored value once; use get_summary for a time-weighted average)' } : {}), ...(Object.keys(states).length ? { states } : {}), first, last }
}
const round = x => Math.round(x * 1e6) / 1e6
const sel = (...f) => f.join(';')

// ---- tools --------------------------------------------------------------------------------------
export const TOOLS = [
  { name: 'list_servers', description: 'The PI Data Archive servers and AF databases this connection can read, with the defaults used when a tag or asset is given by name only. Call first when unsure which server or database holds something.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'search_points', description: 'Find PI points (tags) by name pattern (wildcards * and ?) and/or descriptor text. Returns name, path, descriptor, engineering units and point type. Use it to find the exact tag before reading values.',
    inputSchema: { type: 'object', properties: {
      name: { type: 'string', description: 'Name pattern, e.g. "*FIC101*", "BLR-2*.PV". Default *.' },
      descriptor: { type: 'string', description: 'Text the descriptor must contain (case-insensitive), e.g. "feed pump", "boiler 2 drum level".' },
      data_server: { type: 'string', description: 'PI Data Archive name (default: the connection\'s default).' },
      limit: { type: 'number', description: 'Max points to return (1–1000, default 100).' },
      offset: { type: 'number', description: 'Skip this many matches (paging).' } }, additionalProperties: false } },
  { name: 'browse_assets', description: 'Walk the AF asset hierarchy (Asset Framework): the databases, the child elements of an element, and an element\'s attributes with their units and the PI point behind each. Give path to go one level down.',
    inputSchema: { type: 'object', properties: {
      path: { type: 'string', description: 'AF database or element path, e.g. \\\\AFSRV\\Plant or \\\\AFSRV\\Plant\\Gurugram\\Boiler House. Blank = the default database\'s top level.' },
      attributes: { type: 'boolean', description: 'Also list the element\'s attributes (default true for an element).' },
      with_values: { type: 'boolean', description: 'Also read the attributes\' current values (default false).' } }, additionalProperties: false } },
  { name: 'find_assets', description: 'Search AF elements across the whole hierarchy by name pattern, template or category (e.g. every element of template "Centrifugal Pump", or "*Boiler*").',
    inputSchema: { type: 'object', properties: {
      name: { type: 'string', description: 'Element name pattern with wildcards, e.g. "P-2*", "*Boiler*". Default *.' },
      template: { type: 'string', description: 'AF element template name, e.g. "Pump".' },
      category: { type: 'string', description: 'AF element category name.' },
      database: { type: 'string', description: 'AF database path (default: the connection\'s default).' },
      limit: { type: 'number', description: '1–1000, default 200.' } }, additionalProperties: false } },
  { name: 'list_assets', description: 'Every AF element of the default database as a flat list (key = AF path, label = name, with template and parent), page by page. Used to build the asset map; for questions prefer find_assets or browse_assets.',
    inputSchema: { type: 'object', properties: { page: { type: 'number' }, limit: { type: 'number', description: '1–1000, default 1000.' } }, additionalProperties: false } },
  { name: 'get_current_values', description: 'Current (snapshot) values of up to 100 tags or AF attributes, with timestamp, units, quality and age. Bad values (I/O Timeout, Shutdown, Comm Fail …) are reported as states, not numbers.',
    inputSchema: { type: 'object', properties: {
      tags: { type: 'array', items: { type: 'string' }, description: 'Tag names (default server), full point paths \\\\SERVER\\tag, or AF attribute paths \\\\AFSRV\\DB\\Element|Attribute.' } }, required: ['tags'], additionalProperties: false } },
  { name: 'get_history', description: 'Stored history of up to 20 tags or attributes. mode "recorded" = every archived value (exact, paged; partial results say so), "interpolated" = one value per interval, "plot" = values for a trend chart. Each tag comes back with its values [time, value, good] and event-weighted stats. For averages, totals and minimum/maximum over a period use get_summary (time-weighted, computed by PI).',
    inputSchema: { type: 'object', properties: {
      tags: { type: 'array', items: { type: 'string' } },
      start: { type: 'string', description: 'PI time: *-7d, y, t, 2026-12-01T00:00:00Z …' },
      end: { type: 'string', description: 'PI time, default * (now).' },
      mode: { type: 'string', enum: ['recorded', 'interpolated', 'plot'], description: 'Default recorded.' },
      interval: { type: 'string', description: 'For interpolated: 1m, 10m, 1h, 1d … (default 1h).' },
      max_values: { type: 'number', description: 'Recorded: most values to read per tag (default 50,000; up to 200,000).' } }, required: ['tags', 'start'], additionalProperties: false } },
  { name: 'get_summary', description: 'PI-computed summaries of up to 50 tags or attributes over a period, optionally per interval (hourly, daily …): Average (time-weighted by default), Minimum, Maximum, Total, Count, StdDev, Range, PercentGood, Delta. Exact and cheap: use it for "average / max / total over last week" and for daily or hourly profiles.',
    inputSchema: { type: 'object', properties: {
      tags: { type: 'array', items: { type: 'string' } },
      start: { type: 'string' }, end: { type: 'string', description: 'Default *.' },
      interval: { type: 'string', description: 'Optional: one summary per interval (1h, 1d, 7d …). Blank = one summary for the whole period.' },
      types: { type: 'array', items: { type: 'string', enum: SUMMARY_TYPES }, description: 'Default Average, Minimum, Maximum, PercentGood.' },
      basis: { type: 'string', enum: ['TimeWeighted', 'EventWeighted'], description: 'Default TimeWeighted.' } }, required: ['tags', 'start'], additionalProperties: false } },
  { name: 'search_event_frames', description: 'AF event frames (downtime, excursions, batches, alarms recorded as events) in a period, filtered by element, template, category or name, with duration. Give group_by to get counts and total hours per element, template, or an attribute such as the reason.',
    inputSchema: { type: 'object', properties: {
      start: { type: 'string' }, end: { type: 'string', description: 'Default *.' },
      element: { type: 'string', description: 'Referenced element name pattern or path, e.g. "P-204" or "*Pump*".' },
      template: { type: 'string', description: 'Event frame template, e.g. "Downtime".' },
      category: { type: 'string' }, name: { type: 'string', description: 'Event frame name pattern.' },
      in_progress: { type: 'boolean', description: 'Only frames still open.' },
      group_by: { type: 'string', description: '"element", "template", or an event frame attribute name such as "Reason".' },
      database: { type: 'string' },
      limit: { type: 'number', description: 'Frames to list (1–1000, default 200); totals always cover every match up to 5,000.' } }, required: ['start'], additionalProperties: false } },
]
export const TOOL_NAMES = new Set(TOOLS.map(t => t.name))

export function makeTools({ get, dataServer = '', afDatabase = '', now = () => Date.now() }) {
  const cache = new Map()          // ref -> resolved stream
  let serversP = null
  const servers = () => (serversP ||= (async () => {
    const [ds, as] = await Promise.all([
      get('dataservers', { selectedFields: sel('Items.WebId', 'Items.Name', 'Items.Path', 'Items.IsConnected', 'Items.ServerVersion') }).catch(e => ({ error: e.message })),
      get('assetservers', { selectedFields: sel('Items.WebId', 'Items.Name', 'Items.Path', 'Items.IsConnected', 'Items.ServerVersion') }).catch(e => ({ error: e.message })),
    ])
    const dataServers = (ds.Items || []).map(s => ({ webId: s.WebId, name: s.Name, path: s.Path, connected: s.IsConnected !== false, version: s.ServerVersion }))
    const assetServers = []
    for (const a of as.Items || []) {
      let dbs = []
      try { dbs = ((await get(`assetservers/${enc(a.WebId)}/assetdatabases`, { selectedFields: sel('Items.WebId', 'Items.Name', 'Items.Path', 'Items.Description') })).Items || []).map(d => ({ webId: d.WebId, name: d.Name, path: d.Path, description: d.Description || '' })) } catch { /* no access */ }
      assetServers.push({ webId: a.WebId, name: a.Name, path: a.Path, connected: a.IsConnected !== false, version: a.ServerVersion, databases: dbs })
    }
    if (!dataServers.length && !assetServers.length) { serversP = null; throw new Error(ds.error || as.error || 'PI Web API lists no PI Data Archive and no AF server for this account') }
    return { dataServers, assetServers, errors: [ds.error, as.error].filter(Boolean) }
  })())
  const enc = s => encodeURIComponent(String(s))
  async function defaultDs(name) {
    const { dataServers } = await servers()
    const want = String(name || dataServer || '').replace(/^\\\\/, '').toLowerCase()
    if (want) { const d = dataServers.find(s => s.name.toLowerCase() === want); if (!d) throw bad(`No PI Data Archive named "${name || dataServer}". Servers: ${dataServers.map(s => s.name).join(', ') || 'none'}`); return d }
    if (dataServers.length === 1) return dataServers[0]
    if (!dataServers.length) throw new Error('PI Web API lists no PI Data Archive for this account')
    throw bad(`Several PI Data Archives (${dataServers.map(s => s.name).join(', ')}): give the full path \\\\SERVER\\tag, or set a default data server on the connection.`)
  }
  async function defaultDb(path) {
    const { assetServers } = await servers()
    const all = assetServers.flatMap(a => a.databases)
    const want = String(path || afDatabase || '').toLowerCase()
    if (want) {
      const d = all.find(x => x.path.toLowerCase() === want || x.name.toLowerCase() === want.replace(/^\\\\[^\\]+\\/, ''))
      if (!d) throw bad(`No AF database "${path || afDatabase}". Databases: ${all.map(x => x.path).join(', ') || 'none'}`)
      return d
    }
    if (all.length === 1) return all[0]
    if (!all.length) throw new Error('PI Web API lists no AF database for this account')
    throw bad(`Several AF databases (${all.map(x => x.path).join(', ')}): give a database path, or set a default AF database on the connection.`)
  }

  // A tag, point path or AF attribute path → stream (webId, name, path, units, kind, step).
  async function resolve(ref) {
    const r = piRef(ref)
    if (cache.has(r)) return cache.get(r)
    let s
    if (r.includes('|')) {
      const a = await get('attributes', { path: r.startsWith('\\\\') ? r : `${(await defaultDb()).path}\\${r}`, selectedFields: sel('WebId', 'Name', 'Path', 'Type', 'DefaultUnitsName', 'DefaultUnitsNameAbbreviation', 'DataReferencePlugIn', 'Step', 'ConfigString') })
      s = { webId: a.WebId, name: a.Name, path: a.Path, units: a.DefaultUnitsNameAbbreviation || a.DefaultUnitsName || '', kind: 'attribute', type: a.Type, step: !!a.Step, source: a.DataReferencePlugIn === 'PI Point' ? a.ConfigString : undefined }
    } else {
      const path = r.startsWith('\\\\') ? r : `\\\\${(await defaultDs()).name}\\${r}`
      const p = await get('points', { path, selectedFields: sel('WebId', 'Name', 'Path', 'Descriptor', 'PointType', 'EngineeringUnits', 'Step', 'Zero', 'Span') })
      s = { webId: p.WebId, name: p.Name, path: p.Path, units: p.EngineeringUnits || '', kind: 'point', type: p.PointType, step: !!p.Step, descriptor: p.Descriptor || '' }
    }
    if (!s.webId) throw new Error(`PI Web API returned no id for ${r}`)
    cache.set(r, s)
    return s
  }
  // Resolve many; unresolvable ones come back as errors (one bad tag never sinks the whole call).
  async function resolveAll(refs, cap) {
    const list = [...new Set((Array.isArray(refs) ? refs : [refs]).map(x => String(x ?? '').trim()).filter(Boolean))]
    if (!list.length) throw bad('give at least one tag or attribute')
    if (list.length > cap) throw bad(`at most ${cap} tags per call (got ${list.length}); split the request`)
    const out = await Promise.all(list.map(async ref => { try { return { ref, s: await resolve(ref) } } catch (e) { return { ref, error: e.code === -32602 ? e.message : shortErr(e) } } }))
    return out
  }
  const shortErr = e => String(e?.message || e).replace(/^PI Web API /, '').slice(0, 300)
  const meta = s => ({ name: s.name, path: s.path, units: s.units || undefined, type: s.type || undefined, ...(s.descriptor ? { descriptor: s.descriptor } : {}), ...(s.source ? { pi_point: s.source } : {}), ...(s.step ? { step: true } : {}) })

  const impl = {
    async list_servers() {
      const s = await servers()
      let dds = null, ddb = null
      try { dds = (await defaultDs()).name } catch { /* several, none set */ }
      try { ddb = (await defaultDb()).path } catch { /* several, none set */ }
      return {
        data_servers: s.dataServers.map(({ webId, ...d }) => d),
        af_servers: s.assetServers.map(({ webId, databases, ...a }) => ({ ...a, databases: databases.map(({ webId: _w, ...d }) => d) })),
        defaults: { data_server: dds, af_database: ddb },
        ...(s.errors.length ? { note: `Some lists could not be read: ${s.errors.join('; ')}` } : {}),
      }
    },

    async search_points(a) {
      const ds = await defaultDs(a.data_server)
      const name = filterOf(a.name), limit = clampInt(a.limit, 1, 1000, 100), offset = clampInt(a.offset, 0, 1e7, 0)
      const desc = String(a.descriptor ?? '').trim().toLowerCase()
      const fields = sel('Items.Name', 'Items.Path', 'Items.Descriptor', 'Items.PointType', 'Items.EngineeringUnits', 'Items.Step')
      const map = p => ({ name: p.Name, path: p.Path, descriptor: p.Descriptor || '', units: p.EngineeringUnits || '', type: p.PointType, ...(p.Step ? { step: true } : {}) })
      if (!desc) {
        const r = await get(`dataservers/${enc(ds.webId)}/points`, { nameFilter: name, startIndex: offset, maxCount: limit + 1, selectedFields: fields })
        const items = (r.Items || []).map(map)
        return { data_server: ds.name, points: items.slice(0, limit), more: items.length > limit, ...(items.length > limit ? { next_offset: offset + limit } : {}) }
      }
      // Descriptor search: PI Web API filters names only, so pages are scanned and filtered here (bounded).
      const hits = []; let scanned = 0, start = 0, done = false
      while (!done && scanned < POINT_SCAN_CAP && hits.length < offset + limit + 1) {
        const r = await get(`dataservers/${enc(ds.webId)}/points`, { nameFilter: name, startIndex: start, maxCount: 1000, selectedFields: fields })
        const items = r.Items || []
        scanned += items.length; start += items.length
        for (const p of items) if (String(p.Descriptor || '').toLowerCase().includes(desc)) hits.push(map(p))
        if (items.length < 1000) done = true
      }
      const complete = done || hits.length >= offset + limit + 1
      return { data_server: ds.name, points: hits.slice(offset, offset + limit), more: hits.length > offset + limit, scanned, complete,
        ...(!complete ? { note: `Scanned the first ${scanned.toLocaleString('en-GB')} points matching "${name}" for descriptor "${a.descriptor}"; narrow the name pattern to search the rest.` } : {}) }
    },

    async browse_assets(a) {
      const path = String(a.path ?? '').trim()
      if (path) piRef(path)
      const { assetServers } = await servers()
      const dbs = assetServers.flatMap(x => x.databases)
      const isDb = !path || dbs.some(d => d.path.toLowerCase() === path.toLowerCase())
      const elFields = sel('Items.WebId', 'Items.Name', 'Items.Path', 'Items.Description', 'Items.TemplateName', 'Items.HasChildren', 'Items.CategoryNames')
      const mapEl = e => ({ name: e.Name, path: e.Path, ...(e.Description ? { description: e.Description } : {}), ...(e.TemplateName ? { template: e.TemplateName } : {}), ...(e.CategoryNames?.length ? { categories: e.CategoryNames } : {}), has_children: !!e.HasChildren })
      if (isDb) {
        const db = await defaultDb(path || undefined)
        const r = await get(`assetdatabases/${enc(db.webId)}/elements`, { maxCount: 1000, selectedFields: elFields })
        return { database: db.path, elements: (r.Items || []).map(mapEl), ...(dbs.length > 1 && !path ? { other_databases: dbs.filter(d => d.webId !== db.webId).map(d => d.path) } : {}) }
      }
      const el = await get('elements', { path, selectedFields: sel('WebId', 'Name', 'Path', 'Description', 'TemplateName', 'CategoryNames') })
      const [kids, attrs] = await Promise.all([
        get(`elements/${enc(el.WebId)}/elements`, { maxCount: 1000, selectedFields: elFields }),
        a.attributes === false ? Promise.resolve({ Items: [] }) : get(`elements/${enc(el.WebId)}/attributes`, { maxCount: 1000, selectedFields: sel('Items.WebId', 'Items.Name', 'Items.Path', 'Items.Type', 'Items.DefaultUnitsNameAbbreviation', 'Items.DefaultUnitsName', 'Items.DataReferencePlugIn', 'Items.ConfigString', 'Items.Description') }),
      ])
      let attributes = (attrs.Items || []).map(x => ({ name: x.Name, path: x.Path, type: x.Type, units: x.DefaultUnitsNameAbbreviation || x.DefaultUnitsName || undefined, ...(x.Description ? { description: x.Description } : {}), ...(x.DataReferencePlugIn === 'PI Point' ? { pi_point: x.ConfigString } : x.DataReferencePlugIn ? { data_reference: x.DataReferencePlugIn } : { static: true }), webId: x.WebId }))
      if (a.with_values && attributes.length) {
        const vals = await get('streamsets/value', { webId: attributes.slice(0, TAGS_PER_CALL).map(x => x.webId), selectedFields: sel('Items.WebId', 'Items.Value') }).catch(e => ({ error: e.message }))
        const byId = new Map((vals.Items || []).map(i => [i.WebId, normValue(i.Value)]))
        attributes = attributes.map(x => { const v = byId.get(x.webId); return v ? { ...x, value: v.v, time: v.t, good: v.good, ...(v.state ? { state: v.state } : {}) } : x })
      }
      for (const x of attributes) delete x.webId
      return { element: mapEl({ ...el, HasChildren: (kids.Items || []).length > 0 }), children: (kids.Items || []).map(mapEl), attributes }
    },

    async find_assets(a) {
      const db = await defaultDb(a.database)
      const limit = clampInt(a.limit, 1, 1000, 200)
      const params = { nameFilter: filterOf(a.name), searchFullHierarchy: true, maxCount: limit + 1, selectedFields: sel('Items.Name', 'Items.Path', 'Items.Description', 'Items.TemplateName', 'Items.CategoryNames') }
      if (a.template) params.templateName = filterOf(a.template, '')
      if (a.category) params.categoryName = filterOf(a.category, '')
      const r = await get(`assetdatabases/${enc(db.webId)}/elements`, params)
      const items = (r.Items || []).map(e => ({ name: e.Name, path: e.Path, ...(e.Description ? { description: e.Description } : {}), ...(e.TemplateName ? { template: e.TemplateName } : {}), ...(e.CategoryNames?.length ? { categories: e.CategoryNames } : {}) }))
      return { database: db.path, elements: items.slice(0, limit), more: items.length > limit }
    },

    async list_assets(a) {
      const db = await defaultDb()
      const limit = clampInt(a.limit, 1, 1000, 1000), page = clampInt(a.page, 1, 100000, 1)
      const r = await get(`assetdatabases/${enc(db.webId)}/elements`, { searchFullHierarchy: true, startIndex: (page - 1) * limit, maxCount: limit + 1, selectedFields: sel('Items.Name', 'Items.Path', 'Items.Description', 'Items.TemplateName') })
      const items = r.Items || []
      const assets = items.slice(0, limit).map(e => {
        const parts = String(e.Path).split('\\').filter(Boolean)
        return { key: e.Path, label: e.Name, type: e.TemplateName || undefined, location: parts.length > 3 ? parts.slice(2, -1).join(' / ') : undefined, aliases: e.Description && e.Description.length <= 80 ? [e.Description] : undefined }
      })
      return { database: db.path, page, assets, more: items.length > limit }
    },

    async get_current_values(a) {
      const res = await resolveAll(a.tags, TAGS_PER_CALL)
      const ok = res.filter(x => x.s)
      const out = []
      if (ok.length) {
        const r = await get('streamsets/value', { webId: ok.map(x => x.s.webId), selectedFields: sel('Items.WebId', 'Items.Value') })
        const byId = new Map((r.Items || []).map(i => [i.WebId, normValue(i.Value)]))
        for (const x of ok) {
          const v = byId.get(x.s.webId) || normValue(null)
          const age = v.t ? Math.round((now() - Date.parse(v.t)) / 1000) : null
          out.push({ ...meta(x.s), value: v.v, time: v.t, good: v.good, ...(v.state ? { state: v.state } : {}), ...(v.questionable ? { questionable: true } : {}), ...(v.substituted ? { substituted: true } : {}), ...(age != null ? { age_seconds: age } : {}) })
        }
      }
      const errors = res.filter(x => x.error).map(x => ({ tag: x.ref, error: x.error }))
      return { values: out, ...(errors.length ? { errors } : {}), note: 'good:false means PI flags the value as bad (the state names why); it is not a reading. age_seconds shows how old each value is.' }
    },

    async get_history(a) {
      const start = piTime(a.start, 'start'), end = a.end ? piTime(a.end, 'end') : '*'
      const mode = ['recorded', 'interpolated', 'plot'].includes(a.mode) ? a.mode : 'recorded'
      const cap = clampInt(a.max_values, 1, ROW_CAP, 50000)
      const res = await resolveAll(a.tags, HISTORY_TAGS)
      const tags = await Promise.all(res.map(async x => {
        if (!x.s) return { tag: x.ref, error: x.error }
        try {
          let rows = [], complete = true, reason
          if (mode === 'interpolated') {
            const iv = piInterval(a.interval || '1h')
            const r = await get(`streams/${enc(x.s.webId)}/interpolated`, { startTime: start, endTime: end, interval: iv, selectedFields: sel('Items.Timestamp', 'Items.Value', 'Items.Good', 'Items.Questionable', 'Items.Substituted') })
            rows = (r.Items || []).map(normValue)
            if (rows.length > cap) { rows = rows.slice(0, cap); complete = false; reason = `more than ${cap} intervals; use a longer interval` }
          } else if (mode === 'plot') {
            const r = await get(`streams/${enc(x.s.webId)}/plot`, { startTime: start, endTime: end, intervals: 640, selectedFields: sel('Items.Timestamp', 'Items.Value', 'Items.Good') })
            rows = (r.Items || []).map(normValue)
          } else {
            // Recorded, paged: each page starts at the last timestamp seen; values at that instant already read are skipped.
            let from = start, guard = 0
            for (;;) {
              // Each page after the first starts AT the last timestamp read, so PI returns the values at that instant
              // again: ask for that many extra, then skip them.
              let seen = 0
              if (rows.length) { const lastT = rows[rows.length - 1].t; for (let i = rows.length - 1; i >= 0 && rows[i].t === lastT; i--) seen++ }
              const want = Math.min(PAGE, cap - rows.length + 1 + seen)
              const r = await get(`streams/${enc(x.s.webId)}/recorded`, { startTime: from, endTime: end, maxCount: want, boundaryType: 'Inside', selectedFields: sel('Items.Timestamp', 'Items.Value', 'Items.Good', 'Items.Questionable', 'Items.Substituted') })
              const got = (r.Items || []).map(normValue)
              let k = 0
              if (seen) { const lastT = rows[rows.length - 1].t; while (k < got.length && k < seen && got[k].t === lastT) k++ }
              const items = got.slice(k)
              rows.push(...items)
              if (rows.length > cap) { rows = rows.slice(0, cap); complete = false; reason = `more than ${cap.toLocaleString('en-GB')} archived values in the range; read a shorter range, raise max_values (up to ${ROW_CAP.toLocaleString('en-GB')}), or use get_summary`; break }
              if (got.length < want || !items.length) break
              from = rows[rows.length - 1].t
              if (++guard > 200) { complete = false; reason = 'stopped after 200 pages'; break }
            }
          }
          return { ...meta(x.s), mode, complete, ...(reason ? { reason } : {}), stats: eventStats(rows),
            columns: ['time', 'value', 'good'], values: rows.map(r => [r.t, r.good ? r.v : (r.state || null), r.good ? 1 : 0]) }
        } catch (e) { return { tag: x.ref, ...meta(x.s), error: e.code === -32602 ? e.message : shortErr(e) } }
      }))
      return { start, end, mode, tags, complete: tags.every(t => t.complete !== false && !t.error) }
    },

    async get_summary(a) {
      const start = piTime(a.start, 'start'), end = a.end ? piTime(a.end, 'end') : '*'
      const types = (Array.isArray(a.types) && a.types.length ? a.types : ['Average', 'Minimum', 'Maximum', 'PercentGood']).map(String)
      for (const t of types) if (!SUMMARY_TYPES.includes(t)) throw bad(`unknown summary type "${t}" (use ${SUMMARY_TYPES.join(', ')})`)
      const basis = a.basis === 'EventWeighted' ? 'EventWeighted' : 'TimeWeighted'
      const interval = a.interval ? piInterval(a.interval) : ''
      const res = await resolveAll(a.tags, SUMMARY_TAGS)
      const tags = await Promise.all(res.map(async x => {
        if (!x.s) return { tag: x.ref, error: x.error }
        try {
          const params = { startTime: start, endTime: end, summaryType: types, calculationBasis: basis, timeType: 'Auto', selectedFields: sel('Items.Type', 'Items.Value') }
          if (interval) params.summaryDuration = interval
          const r = await get(`streams/${enc(x.s.webId)}/summary`, params)
          // One row per interval (or one row for the period): { start, Average, Minimum …, good flags }.
          const byTime = new Map()
          for (const it of r.Items || []) {
            const v = normValue(it.Value)
            const key = interval ? v.t : 'period'
            const row = byTime.get(key) || (interval ? { start: v.t } : {})
            row[it.Type] = v.good ? v.v : null
            if (!v.good) (row.bad ||= []).push(`${it.Type}: ${v.state || 'no good data'}`)
            byTime.set(key, row)
          }
          const rows = [...byTime.values()]
          return { ...meta(x.s), basis, ...(interval ? { interval, intervals: rows } : { summary: rows[0] || {} }) }
        } catch (e) { return { tag: x.ref, ...meta(x.s), error: e.code === -32602 ? e.message : shortErr(e) } }
      }))
      return { start, end, tags, note: basis === 'TimeWeighted' ? 'Computed by the PI Data Archive, time-weighted: each value counts for as long as it was current. PercentGood is the share of the period with good data; a low value means the figures cover only part of it.' : 'Computed by the PI Data Archive, event-weighted (each archived value once).' }
    },

    async search_event_frames(a) {
      const db = await defaultDb(a.database)
      const start = piTime(a.start, 'start'), end = a.end ? piTime(a.end, 'end') : '*'
      const limit = clampInt(a.limit, 1, 1000, 200)
      const params = { startTime: start, endTime: end, searchMode: a.in_progress ? 'InProgress' : 'Overlapped', selectedFields: sel('Items.WebId', 'Items.Name', 'Items.StartTime', 'Items.EndTime', 'Items.TemplateName', 'Items.CategoryNames', 'Items.RefElementWebIds', 'Items.Description', 'Items.Severity', 'Items.AreValuesCaptured') }
      if (a.name) params.nameFilter = filterOf(a.name, '')
      if (a.template) params.templateName = filterOf(a.template, '')
      if (a.category) params.categoryName = filterOf(a.category, '')
      if (a.element) params.referencedElementNameFilter = filterOf(String(a.element).split('\\').pop(), '')
      const frames = []; let startIndex = 0, complete = true
      for (;;) {
        const r = await get(`assetdatabases/${enc(db.webId)}/eventframes`, { ...params, startIndex, maxCount: 1000 })
        const items = r.Items || []
        frames.push(...items)
        if (items.length < 1000) break
        startIndex += items.length
        if (frames.length >= FRAME_CAP) { complete = false; break }
      }
      // Referenced element names, resolved once per element.
      const elName = new Map()
      const ids = [...new Set(frames.flatMap(f => f.RefElementWebIds || []))].slice(0, 500)
      await Promise.all(ids.map(async id => { try { const e = await get(`elements/${enc(id)}`, { selectedFields: sel('Name', 'Path') }); elName.set(id, e.Name) } catch { /* no access */ } }))
      const nowMs = now()
      const OPEN = /^9999-/
      const rows = frames.map(f => {
        const open = !f.EndTime || OPEN.test(String(f.EndTime))
        const s = Date.parse(f.StartTime), e = open ? nowMs : Date.parse(f.EndTime)
        return { _id: f.WebId, name: f.Name, start: f.StartTime, end: open ? null : f.EndTime, in_progress: open || undefined, hours: Number.isFinite(s) && Number.isFinite(e) ? round((e - s) / 3.6e6) : null, template: f.TemplateName || undefined, element: (f.RefElementWebIds || []).map(id => elName.get(id)).filter(Boolean).join(', ') || undefined, ...(f.Description ? { description: f.Description } : {}), ...(f.Severity && f.Severity !== 'None' ? { severity: f.Severity } : {}) }
      })
      // Attribute group (e.g. Reason): read that attribute's value on each frame (bounded).
      const g = String(a.group_by || '').trim()
      const attrGroup = g && !['element', 'template'].includes(g.toLowerCase())
      if (attrGroup) {
        await Promise.all(rows.slice(0, FRAME_CAP).map(async r => {
          try {
            const at = await get(`eventframes/${enc(r._id)}/attributes`, { nameFilter: filterOf(g, ''), selectedFields: sel('Items.WebId', 'Items.Name') })
            const item = (at.Items || [])[0]
            if (!item) return
            const v = normValue((await get(`streams/${enc(item.WebId)}/value`, { selectedFields: sel('Timestamp', 'Value', 'Good') })))
            r[g] = v.good ? v.v : (v.state || null)
          } catch { /* attribute missing */ }
        }))
      }
      let groups
      if (g) {
        const key = r => String((g.toLowerCase() === 'element' ? r.element : g.toLowerCase() === 'template' ? r.template : r[g]) ?? '(none)')
        const m = new Map()
        for (const r of rows) { const k = key(r); const x = m.get(k) || { [g]: k, count: 0, hours: 0, in_progress: 0 }; x.count++; x.hours = round(x.hours + (r.hours || 0)); if (r.in_progress) x.in_progress++; m.set(k, x) }
        groups = [...m.values()].sort((p, q) => q.hours - p.hours)
      }
      const totalHours = round(rows.reduce((s, r) => s + (r.hours || 0), 0))
      for (const r of rows) delete r._id
      return { database: db.path, start, end, count: rows.length, total_hours: totalHours, in_progress: rows.filter(r => r.in_progress).length, complete,
        ...(!complete ? { note: `More than ${FRAME_CAP.toLocaleString('en-GB')} event frames match; totals cover the first ${rows.length.toLocaleString('en-GB')}. Narrow the period or filters.` } : {}),
        ...(groups ? { groups } : {}), frames: rows.slice(0, limit), ...(rows.length > limit ? { frames_listed: limit } : {}),
        hours_note: 'hours of frames still in progress run to now; frames that started before the period count in full' }
    },
  }

  return {
    async call(name, args) {
      if (!TOOL_NAMES.has(name)) throw Object.assign(new Error(`unknown tool ${name}`), { code: -32602 })
      return impl[name](args && typeof args === 'object' ? args : {})
    },
    _resolve: resolve,
  }
}
