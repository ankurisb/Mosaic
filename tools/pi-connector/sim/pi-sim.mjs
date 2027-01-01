// tools/pi-connector/sim/pi-sim.mjs — a PI Web API simulator for testing the Mosaic PI connector.
//
// Implements the read endpoints the connector uses, shaped after the public PI Web API reference (2018 SP1+):
// dataservers, points, assetservers, assetdatabases, elements, attributes, streams (value, recorded,
// interpolated, plot, summary), streamsets/value, eventframes. JSON bodies use PI's PascalCase names; errors come
// back as { "Errors": [...] } with PI's status codes; WebIds are opaque. It is NOT AVEVA software and does not
// reproduce PI's internals: values come from a deterministic generator so tests can compute the true answer.
//
// The plant ("Gurugram Plant" AF database on AFSRV01, points on PISRV01):
//   Boiler House  — BLR-1, BLR-2 (boilers), FWP-101A/B (feed-water pumps)
//   Turbine Hall  — TG-1 (turbine generator)
//   Water Treatment — P-201…P-206 (pumps), STR-204 (strainer)
//   Compressor House — AC-1…AC-4 (air compressors)
//   Cooling Tower — CTF-1…CTF-4 (fans)
// plus SIM_EXTRA_POINTS fleet points without AF (default 5,000) for scale, and a small "Lab" database.
// Deliberate data problems (the connector must report them, not hide them):
//   BLR-2 drum level: "I/O Timeout" every Monday 10:00–12:00 UTC · TG-1 load: "Shutdown" 20 Dec 2026 00:00 – 22 Dec 06:00
//   STR-204 differential pressure: flat at exactly 15 kPa for the last 3 days · CTF-3 vibration: no data for 3 days
//   Pumps and compressors stop on some days (Downtime event frames with a Reason); AC-3 is stopped now (frame open).
//
// Env: PORT (8870) · SIM_USER / SIM_PASSWORD (Basic) · SIM_TOKEN (Bearer) · SIM_MAX_COUNT (150000)
//      SIM_EXTRA_POINTS (5000) · SIM_LATENCY_MS (0) · SIM_FAULT_RATE (0–1: share of requests answered 502)
//      SIM_TLS_CERT / SIM_TLS_KEY (PEM files: serve https)

import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import crypto from 'node:crypto'

export const DS = 'PISRV01', AFS = 'AFSRV01', DB = 'Gurugram Plant', LAB = 'Lab'
export const HISTORY_FROM = Date.parse('2025-01-01T00:00:00Z')
const DAY = 86400000, HOUR = 3600000

// ---- deterministic helpers ---------------------------------------------------------------------
export function hash01(...parts) { const h = crypto.createHash('sha1').update(parts.join('|')).digest(); return h.readUInt32BE(0) / 0x100000000 }
const webId = (kind, key) => `F1${kind}${Buffer.from(key).toString('base64url')}`
const fromWebId = w => { const m = /^F1([A-Z]{2})(.+)$/.exec(String(w)); if (!m) return null; try { return { kind: m[1], key: Buffer.from(m[2], 'base64url').toString('utf8') } } catch { return null } }

// ---- the model ---------------------------------------------------------------------------------
const TEMPLATES = {
  Pump: [['Flow', 'm3/h', 120, 18, 60], ['Discharge Pressure', 'bar', 6.2, 0.4, 60], ['Motor Current', 'A', 42, 4, 60], ['Vibration', 'mm/s', 2.1, 0.6, 60], ['Bearing Temperature', '°C', 58, 4, 60], ['Status', '', 'digital', 0, 0]],
  Boiler: [['Steam Flow', 't/h', 42, 6, 60], ['Drum Pressure', 'bar', 64, 2.5, 60], ['Drum Level', '%', 50, 6, 10], ['Flue Gas Temperature', '°C', 165, 12, 60], ['Mode', '', 'string', 0, 0]],
  Turbine: [['Load', 'MW', 18, 3, 60], ['Speed', 'rpm', 3000, 4, 10], ['Inlet Steam Temperature', '°C', 485, 6, 60]],
  Compressor: [['Discharge Pressure', 'bar', 7.4, 0.3, 60], ['Power', 'kW', 160, 25, 60], ['Status', '', 'digital', 0, 0]],
  Strainer: [['Differential Pressure', 'kPa', 24, 8, 60]],
  Fan: [['Vibration', 'mm/s', 3.2, 0.8, 60], ['Speed', 'rpm', 1450, 30, 60]],
}
const AREAS = [
  ['Boiler House', 'BH', [['BLR-1', 'Boiler', 'Boiler 1 (coal-fired)'], ['BLR-2', 'Boiler', 'Boiler 2 (coal-fired)'], ['FWP-101A', 'Pump', 'Feed-water pump A'], ['FWP-101B', 'Pump', 'Feed-water pump B']]],
  ['Turbine Hall', 'TH', [['TG-1', 'Turbine', 'Turbine generator 1']]],
  ['Water Treatment', 'WT', [['P-201', 'Pump', 'Raw water pump 1'], ['P-202', 'Pump', 'Raw water pump 2'], ['P-203', 'Pump', 'Clarifier transfer pump'], ['P-204', 'Pump', 'Feed pump'], ['P-205', 'Pump', 'Filter backwash pump'], ['P-206', 'Pump', 'Treated water pump'], ['STR-204', 'Strainer', 'Strainer on P-204 suction']]],
  ['Compressor House', 'CH', [['AC-1', 'Compressor', 'Air compressor 1'], ['AC-2', 'Compressor', 'Air compressor 2'], ['AC-3', 'Compressor', 'Air compressor 3'], ['AC-4', 'Compressor', 'Air compressor 4']]],
  ['Cooling Tower', 'CT', [['CTF-1', 'Fan', 'Cooling tower fan 1'], ['CTF-2', 'Fan', 'Cooling tower fan 2'], ['CTF-3', 'Fan', 'Cooling tower fan 3'], ['CTF-4', 'Fan', 'Cooling tower fan 4']]],
]
const tagOf = (area, eq, attr) => `GGN.${area}.${eq}.${attr.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`

export function buildModel(extra = 5000) {
  const points = new Map()       // name -> point
  const elements = new Map()     // path -> element
  const dbRoot = `\\\\${AFS}\\${DB}`
  const addEl = (path, name, template, description, parent, categories = []) => { elements.set(path, { path, name, template, description, parent, categories, db: DB }) }
  addEl(`${dbRoot}\\Gurugram`, 'Gurugram', 'Site', 'Gurugram plant site', null)
  for (const [area, code, eqs] of AREAS) {
    const ap = `${dbRoot}\\Gurugram\\${area}`
    addEl(ap, area, 'Area', area, `${dbRoot}\\Gurugram`)
    for (const [eq, tpl, desc] of eqs) {
      const ep = `${ap}\\${eq}`
      addEl(ep, eq, tpl, desc, ap, tpl === 'Pump' || tpl === 'Compressor' ? ['Rotating Equipment'] : [])
      for (const [attr, units, base, amp, scan] of TEMPLATES[tpl]) {
        const name = tagOf(code, eq, attr)
        const type = base === 'digital' ? 'Digital' : base === 'string' ? 'String' : 'Float32'
        points.set(name, { name, path: `\\\\${DS}\\${name}`, descriptor: `${eq} ${desc.toLowerCase()} ${attr.toLowerCase()}`, units, type, base, amp, scan: scan || 300, step: type !== 'Float32', eq, tpl, attr, element: ep })
      }
    }
  }
  // The small Lab database (so "which database?" is a real question when no default is set).
  addEl(`\\\\${AFS}\\${LAB}\\Bench`, 'Bench', 'Site', 'Lab bench', null)
  for (let i = 1; i <= extra; i++) {
    const n = `GGN.FLEET.M${String(i).padStart(5, '0')}.TEMP`
    points.set(n, { name: n, path: `\\\\${DS}\\${n}`, descriptor: `Fleet machine ${i} temperature`, units: '°C', type: 'Float32', base: 40 + (i % 20), amp: 3, scan: 300, step: false })
  }
  return { points, elements }
}

// Downtime: on some days a pump or compressor stops for a few hours (with a reason). AC-3 is stopped now.
const REASONS = ['Mechanical', 'Electrical', 'Process', 'Planned maintenance']
export function downtimes(eq, fromMs, toMs, nowMs = Date.now()) {
  const out = []
  for (let d = Math.floor(fromMs / DAY) * DAY; d < toMs; d += DAY) {
    if (d + DAY <= HISTORY_FROM) continue
    if (hash01('stop', eq, d) < 0.12) {
      const s = d + Math.floor(hash01('start', eq, d) * 20) * HOUR
      const e = s + (1 + Math.floor(hash01('dur', eq, d) * 6)) * HOUR
      if (s < nowMs) out.push({ eq, start: s, end: Math.min(e, nowMs + 0) >= nowMs ? null : e, reason: REASONS[Math.floor(hash01('why', eq, d) * 4)] })
    }
  }
  if (eq === 'AC-3') { const s = Math.floor((nowMs - 5 * HOUR) / 60000) * 60000; if (s < toMs) out.push({ eq, start: s, end: null, reason: 'Electrical' }) }
  return out.filter(x => (x.end ?? nowMs) > fromMs && x.start < toMs)
}
const downCache = new Map()
function isDown(eq, t, nowMs) {
  if (!eq || !(eq.startsWith('P-') || eq.startsWith('FWP') || eq.startsWith('AC-'))) return false
  // Stops last at most 7 h, so the day of t and the day before cover every stop that could include t.
  const day = Math.floor(t / DAY) * DAY, key = `${eq}|${day}|${Math.floor(nowMs / 60000)}`
  let list = downCache.get(key)
  if (!list) { list = downtimes(eq, day - DAY, day + DAY, nowMs); if (downCache.size > 20000) downCache.clear(); downCache.set(key, list) }
  return list.some(x => t >= x.start && t < (x.end ?? Infinity))
}

// The value a point had at event k (time k*scan). Returns { v, good, state } — state set for digital/system values.
const SYS = { 'I/O Timeout': 246, 'Shutdown': 254, 'No Data': 248, 'Bad Input': 307 }
export function eventAt(p, t, nowMs = Date.now()) {
  if (p.attr === 'Drum Level' && p.eq === 'BLR-2') { const d = new Date(t); if (d.getUTCDay() === 1 && d.getUTCHours() >= 10 && d.getUTCHours() < 12) return { v: null, good: false, state: 'I/O Timeout' } }
  if (p.eq === 'TG-1' && p.attr === 'Load' && t >= Date.parse('2026-12-20T00:00:00Z') && t < Date.parse('2026-12-22T06:00:00Z')) return { v: null, good: false, state: 'Shutdown' }
  if (p.eq === 'STR-204' && t >= nowMs - 3 * DAY) return { v: 15, good: true }
  const down = isDown(p.eq, t, nowMs)
  if (p.base === 'digital') return { v: null, good: true, state: down ? 'Stopped' : 'Running', digital: true }
  if (p.base === 'string') return { v: hash01('mode', p.eq, Math.floor(t / DAY)) < 0.85 ? 'Auto' : 'Manual', good: true }
  if (down && ['Flow', 'Motor Current', 'Power', 'Discharge Pressure'].includes(p.attr)) return { v: 0, good: true }
  const period = (6 + hash01('per', p.name) * 18) * HOUR
  const k = Math.floor(t / (p.scan * 1000))
  const v = p.base + p.amp * Math.sin(2 * Math.PI * t / period + hash01('ph', p.name) * 6.283) + p.amp * 0.15 * (hash01('n', p.name, k) - 0.5)
  return { v: Math.round(v * 1000) / 1000, good: true }
}
// Archived events in [s, e] (inclusive), in time order.
export function* events(p, s, e, nowMs = Date.now()) {
  const step = p.scan * 1000
  const stopAt = p.eq === 'CTF-3' && p.attr === 'Vibration' ? Math.min(e, nowMs - 3 * DAY) : Math.min(e, nowMs)
  let t = Math.max(Math.ceil(Math.max(s, HISTORY_FROM) / step) * step, HISTORY_FROM)
  for (; t <= stopAt; t += step) yield { t, ...eventAt(p, t, nowMs) }
}
// Value at an arbitrary time: the archived value at or before it (step) or interpolated between neighbours.
export function valueAt(p, t, nowMs = Date.now()) {
  const step = p.scan * 1000
  const lastT = p.eq === 'CTF-3' && p.attr === 'Vibration' ? nowMs - 3 * DAY : nowMs
  if (t < HISTORY_FROM) return { v: null, good: false, state: 'No Data' }
  const t0 = Math.floor(Math.min(t, lastT) / step) * step
  const a = { t: t0, ...eventAt(p, t0, nowMs) }
  if (p.step || t >= lastT || !a.good) return a
  const b = { t: t0 + step, ...eventAt(p, t0 + step, nowMs) }
  if (!b.good || typeof a.v !== 'number' || typeof b.v !== 'number') return a
  return { v: Math.round((a.v + (b.v - a.v) * (t - t0) / step) * 1000) / 1000, good: true }
}
// Time-weighted / event-weighted summaries over [s, e), computed from the archived events (what PI does).
export function summarize(p, s, e, types, basis = 'TimeWeighted', nowMs = Date.now()) {
  const evs = [...events(p, s - p.scan * 1000, e, nowMs)]
  let good = 0, area = 0, n = 0, sum = 0, sum2 = 0, min = Infinity, max = -Infinity, first = null, last = null
  for (let i = 0; i < evs.length; i++) {
    const a = evs[i], b = evs[i + 1]
    const inPeriod = a.t >= s && a.t < e
    if (inPeriod && a.good && typeof a.v === 'number') { n++; sum += a.v; sum2 += a.v * a.v; if (a.v < min) min = a.v; if (a.v > max) max = a.v; if (first === null) first = a.v; last = a.v }
    const from = Math.max(a.t, s), to = Math.min(b ? b.t : Math.min(e, a.t + p.scan * 1000), e)
    if (to <= from) continue
    if (a.good && typeof a.v === 'number') {
      good += to - from
      if (p.step || !b || !b.good || typeof b.v !== 'number') area += a.v * (to - from)
      else { const va = a.v + (b.v - a.v) * (from - a.t) / (b.t - a.t), vb = a.v + (b.v - a.v) * (to - a.t) / (b.t - a.t); area += (va + vb) / 2 * (to - from) }
    }
  }
  const span = e - s
  const out = {}
  const val = (v, ok = true) => ({ v, good: ok })
  for (const t of types) {
    if (t === 'PercentGood') out[t] = val(span > 0 ? Math.round(good / span * 1e6) / 1e4 : 0)
    else if (t === 'Count') out[t] = val(n)
    else if (!n || (basis === 'TimeWeighted' && !good)) out[t] = val(null, false)
    else if (t === 'Average') out[t] = val(round6(basis === 'TimeWeighted' ? area / good : sum / n))
    else if (t === 'Minimum') out[t] = val(min)
    else if (t === 'Maximum') out[t] = val(max)
    else if (t === 'Range') out[t] = val(round6(max - min))
    else if (t === 'Total') out[t] = val(round6(area / DAY))   // PI totals a rate per day by default
    else if (t === 'Delta') out[t] = val(round6(last - first))
    else if (t === 'StdDev' || t === 'PopulationStdDev') { const m = sum / n; const vr = Math.max(0, sum2 / n - m * m) * (t === 'StdDev' && n > 1 ? n / (n - 1) : 1); out[t] = val(round6(Math.sqrt(vr))) }
  }
  return out
}
const round6 = x => Math.round(x * 1e6) / 1e6

// ---- PI time -----------------------------------------------------------------------------------
export function parsePiTime(s, nowMs = Date.now()) {
  const x = String(s || '').trim()
  const rel = /^([*ty])\s*(([+-])\s*(\d+(?:\.\d+)?)\s*(s|m|h|d|w|mo|y))?$/i.exec(x)
  if (rel) {
    const midnight = Math.floor(nowMs / DAY) * DAY
    let base = rel[1] === '*' ? nowMs : rel[1].toLowerCase() === 't' ? midnight : midnight - DAY
    if (rel[2]) { const n = Number(rel[4]) * (rel[3] === '-' ? -1 : 1); const u = rel[5].toLowerCase(); base += n * ({ s: 1000, m: 60000, h: HOUR, d: DAY, w: 7 * DAY, mo: 30 * DAY, y: 365 * DAY }[u]) }
    return base
  }
  const t = Date.parse(x)
  if (Number.isFinite(t)) return t
  return NaN
}
const INTERVAL_MS = s => { const m = /^(\d+(?:\.\d+)?)(ms|s|sec|m|min|h|hr|d|day|w|wk|mo|month|y|yr)s?$/i.exec(String(s).trim()); if (!m) return NaN; return Number(m[1]) * ({ ms: 1, s: 1000, sec: 1000, m: 60000, min: 60000, h: HOUR, hr: HOUR, d: DAY, day: DAY, w: 7 * DAY, wk: 7 * DAY, mo: 30 * DAY, month: 30 * DAY, y: 365 * DAY, yr: 365 * DAY }[m[2].toLowerCase()]) }
const iso = t => new Date(t).toISOString().replace('.000Z', 'Z')

// ---- HTTP --------------------------------------------------------------------------------------
const wild = f => { const s = String(f || '*'); return new RegExp('^' + s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i') }

export function createSim(opts = {}) {
  const env = { ...process.env, ...opts }
  const MAXC = Number(env.SIM_MAX_COUNT || 150000)
  const model = buildModel(Number(env.SIM_EXTRA_POINTS ?? 5000))
  const pointList = [...model.points.values()].sort((a, b) => a.name.localeCompare(b.name))
  const elList = [...model.elements.values()]
  const nowFn = opts.now || (() => Date.now())
  const stats = { requests: 0 }

  const pointJson = p => ({ WebId: webId('DP', p.name), Name: p.name, Path: p.path, Descriptor: p.descriptor, PointClass: 'classic', PointType: p.type, EngineeringUnits: p.units, Step: p.step, Future: false })
  const attrsOf = el => {
    const tpl = TEMPLATES[el.template] || []
    const code = (AREAS.find(a => el.path.includes(`\\${a[0]}\\`)) || [])[1]
    const out = tpl.map(([attr, units]) => { const tag = tagOf(code, el.name, attr); const p = model.points.get(tag); return { WebId: webId('AT', `${el.path}|${attr}`), Name: attr, Path: `${el.path}|${attr}`, Type: p.type === 'Float32' ? 'Double' : p.type === 'Digital' ? 'EnumerationValue' : 'String', DefaultUnitsName: units, DefaultUnitsNameAbbreviation: units, DataReferencePlugIn: 'PI Point', ConfigString: p.path, Step: p.step, Description: '' } })
    if (tpl.length) out.push({ WebId: webId('AT', `${el.path}|Manufacturer`), Name: 'Manufacturer', Path: `${el.path}|Manufacturer`, Type: 'String', DefaultUnitsName: '', DataReferencePlugIn: '', ConfigString: '', Step: false, Description: 'Static attribute' })
    return out
  }
  const elJson = el => ({ WebId: webId('EM', el.path), Name: el.name, Path: el.path, Description: el.description || '', TemplateName: el.template || '', HasChildren: elList.some(x => x.parent === el.path), CategoryNames: el.categories || [] })
  const streamOf = w => {
    const id = fromWebId(w); if (!id) return null
    if (id.kind === 'DP') { const p = model.points.get(id.key); return p ? { p } : null }
    if (id.kind === 'AT') {
      const [elPath, attr] = id.key.split('|'); const el = model.elements.get(elPath); if (!el) return null
      if (attr === 'Manufacturer') return { static: el.template === 'Pump' ? 'KSB' : el.template === 'Compressor' ? 'Atlas Copco' : 'BHEL' }
      const a = attrsOf(el).find(x => x.Name === attr); if (!a) return null
      return { p: model.points.get(a.ConfigString.split('\\').pop()) }
    }
    if (id.kind === 'EA') { const [fid, attr] = id.key.split('||'); return { frameAttr: { fid, attr } } }
    return null
  }
  const valueJson = (r, p) => {
    const sys = r.state && !r.good
    return { Timestamp: iso(r.t), Value: sys ? { Name: r.state, Value: SYS[r.state] ?? 0, IsSystem: true } : r.digital ? { Name: r.state, Value: r.state === 'Running' ? 1 : 0, IsSystem: false } : r.v, UnitsAbbreviation: p?.units || '', Good: r.good, Questionable: false, Substituted: false, Annotated: false }
  }
  // Event frames (Downtime on pumps and compressors) for a period.
  const frames = (s, e) => {
    const nowMs = nowFn(); const out = []
    for (const el of elList) if (el.template === 'Pump' || el.template === 'Compressor') for (const d of downtimes(el.name, s, e, nowMs)) {
      const key = `${el.path}@${d.start}`
      out.push({ WebId: webId('FE', key), Name: `${el.name} Downtime ${iso(d.start).slice(0, 16)}`, StartTime: iso(d.start), EndTime: d.end ? iso(d.end) : '9999-12-31T23:59:59Z', TemplateName: 'Downtime', CategoryNames: ['Downtime'], RefElementWebIds: [webId('EM', el.path)], Description: '', Severity: 'None', AreValuesCaptured: !!d.end, _reason: d.reason, _el: el })
    }
    return out.sort((a, b) => a.StartTime.localeCompare(b.StartTime))
  }

  function route(method, url, headers) {
    const u = new URL(url, 'http://sim')
    const q = u.searchParams
    const parts = u.pathname.replace(/^\/piwebapi\/?/, '').split('/').filter(Boolean).map(decodeURIComponent)
    const ok = b => [200, b]
    const err = (code, ...m) => [code, { Errors: m }]
    if (method !== 'GET') return [405, { Errors: ['The simulator (like the Mosaic connector) serves GET only.'] }]
    // auth
    const auth = String(headers.authorization || '')
    const user = env.SIM_USER ?? 'piuser', pass = env.SIM_PASSWORD ?? 'pipass', tok = env.SIM_TOKEN ?? ''
    const basicOk = env.SIM_KERBEROS_ONLY !== '1' && auth.startsWith('Basic ') && Buffer.from(auth.slice(6), 'base64').toString() === `${user}:${pass}`
    const bearerOk = tok && auth === `Bearer ${tok}`
    if (!basicOk && !bearerOk) return [401, { Errors: ['Authorization has been denied for this request.'] }, { 'WWW-Authenticate': env.SIM_KERBEROS_ONLY === '1' ? 'Negotiate' : 'Basic realm="PI Web API", Negotiate' }]
    const nowMs = nowFn()
    const maxCount = q.has('maxCount') ? Number(q.get('maxCount')) : 1000
    if (!(maxCount >= 1)) return err(400, 'maxCount must be a positive integer.')
    if (maxCount > MAXC) return err(400, `The maximum number of items (${maxCount}) exceeds the configured maximum (${MAXC}).`)
    const startIndex = Number(q.get('startIndex') || 0)
    const page = arr => arr.slice(startIndex, startIndex + maxCount)
    const [a0, a1, a2] = parts

    if (!a0) return ok({ Links: { DataServers: '/piwebapi/dataservers', AssetServers: '/piwebapi/assetservers' } })
    if (a0 === 'system' && !a1) return ok({ ProductTitle: 'PI Web API 2023 SP1 (simulator)', ProductVersion: '1.19.1.98' })
    if (a0 === 'system' && a1 === 'userinfo') return ok({ IdentityType: basicOk ? 'WindowsIdentity' : 'ClaimsIdentity', Name: basicOk ? (user.includes('\\') || user.includes('@') ? user : `PLANT\\${user}`) : 'mosaic-client', IsAuthenticated: true, SID: 'S-1-5-21-0-0-0-1001', ImpersonationLevel: 'Impersonation' })
    if (a0 === 'dataservers' && !a1) return ok({ Items: [{ WebId: webId('DS', DS), Name: DS, Path: `\\\\${DS}`, IsConnected: true, ServerVersion: '3.4.445.688' }] })
    if (a0 === 'dataservers' && a2 === 'points') {
      if (fromWebId(a1)?.key !== DS) return err(404, `The specified data server was not found.`)
      const re = wild(q.get('nameFilter'))
      return ok({ Items: page(pointList.filter(p => re.test(p.name))).map(pointJson) })
    }
    if (a0 === 'points' && !a1) { const path = q.get('path') || ''; const name = path.replace(/^\\\\[^\\]+\\/, ''); const p = model.points.get(name); if (!p || !path.toUpperCase().startsWith(`\\\\${DS}\\`)) return err(404, `PI Point not found '${path}'.`); return ok(pointJson(p)) }
    if (a0 === 'assetservers' && !a1) return ok({ Items: [{ WebId: webId('RS', AFS), Name: AFS, Path: `\\\\${AFS}`, IsConnected: true, ServerVersion: '2.10.9.593' }] })
    if (a0 === 'assetservers' && a2 === 'assetdatabases') return ok({ Items: [DB, LAB].map(d => ({ WebId: webId('RD', d), Name: d, Path: `\\\\${AFS}\\${d}`, Description: d === DB ? 'Gurugram plant asset model' : 'Lab sandbox' })) })
    if (a0 === 'assetdatabases' && (a2 === 'elements' || a2 === 'eventframes')) {
      const db = fromWebId(a1)?.key; if (db !== DB && db !== LAB) return err(404, 'The specified AF database was not found.')
      if (a2 === 'elements') {
        const re = wild(q.get('nameFilter')); const full = q.get('searchFullHierarchy') === 'true'
        const tpl = q.get('templateName'), cat = q.get('categoryName')
        const list = elList.filter(el => el.path.startsWith(`\\\\${AFS}\\${db}\\`) && (full || !el.parent) && re.test(el.name) && (!tpl || (el.template || '').toLowerCase() === tpl.toLowerCase()) && (!cat || (el.categories || []).some(c => c.toLowerCase() === cat.toLowerCase())))
        return ok({ Items: page(list).map(elJson) })
      }
      if (db !== DB) return ok({ Items: [] })
      const s = parsePiTime(q.get('startTime') || '*-8h', nowMs), e = parsePiTime(q.get('endTime') || '*', nowMs)
      if (!Number.isFinite(s) || !Number.isFinite(e)) return err(400, 'Cannot parse the time string.')
      const mode = q.get('searchMode') || 'Overlapped'
      const reN = q.get('nameFilter') ? wild(q.get('nameFilter')) : null, reE = q.get('referencedElementNameFilter') ? wild(q.get('referencedElementNameFilter')) : null
      const tpl = q.get('templateName'), cat = q.get('categoryName')
      let list = frames(s, e).filter(f => (!reN || reN.test(f.Name)) && (!reE || reE.test(f._el.name)) && (!tpl || f.TemplateName.toLowerCase() === tpl.toLowerCase()) && (!cat || f.CategoryNames.some(c => c.toLowerCase() === cat.toLowerCase())))
      if (mode === 'InProgress') list = list.filter(f => f.EndTime.startsWith('9999'))
      return ok({ Items: page(list).map(({ _reason, _el, ...f }) => f) })
    }
    if (a0 === 'elements' && !a1) { const el = model.elements.get(q.get('path') || ''); return el ? ok(elJson(el)) : err(404, `Element not found '${q.get('path')}'.`) }
    if (a0 === 'elements' && a1) {
      const el = model.elements.get(fromWebId(a1)?.key || ''); if (!el) return err(404, 'The specified element was not found.')
      if (!a2) return ok(elJson(el))
      if (a2 === 'elements') return ok({ Items: page(elList.filter(x => x.parent === el.path)).map(elJson) })
      if (a2 === 'attributes') return ok({ Items: page(attrsOf(el)) })
    }
    if (a0 === 'attributes' && !a1) {
      const path = q.get('path') || ''; const [elPath, attr] = path.split('|'); const el = model.elements.get(elPath)
      const a = el && attrsOf(el).find(x => x.Name.toLowerCase() === String(attr || '').toLowerCase())
      return a ? ok(a) : err(404, `Attribute not found '${path}'.`)
    }
    if (a0 === 'eventframes' && a2 === 'attributes') {
      const key = fromWebId(a1)?.key || ''; const re = wild(q.get('nameFilter'))
      return ok({ Items: ['Reason', 'Operator Comment'].filter(n => re.test(n)).map(n => ({ WebId: webId('EA', `${key}||${n}`), Name: n, Type: 'String' })) })
    }
    if (a0 === 'streamsets' && a1 === 'value') {
      const ids = q.getAll('webId'); if (!ids.length) return err(400, 'At least one webId is required.')
      return ok({ Items: ids.map(w => { const st = streamOf(w); if (!st) return { WebId: w, Value: { Timestamp: iso(nowMs), Value: { Name: 'Pt Created', Value: 0, IsSystem: true }, Good: false }, Errors: ['Not found'] }; if (st.static) return { WebId: w, Value: { Timestamp: '1970-01-01T00:00:00Z', Value: st.static, Good: true } }; return { WebId: w, Name: st.p.name, Value: valueJson(lastEvent(st.p, nowMs), st.p) } }) })
    }
    if (a0 === 'streams' && a1) {
      const st = streamOf(a1); if (!st) return err(404, 'The specified stream was not found.')
      if (st.frameAttr) {
        const f = frames(0, 0); void f
        const key = st.frameAttr.fid; const [elPath, t] = key.split('@'); const el = model.elements.get(elPath)
        const d = el && downtimes(el.name, Number(t) - 1, Number(t) + 1, nowMs).find(x => x.start === Number(t))
        const v = st.frameAttr.attr === 'Reason' ? (d?.reason || '') : ''
        return ok({ Timestamp: iso(Number(t)), Value: v, Good: true })
      }
      if (st.static) return a2 === 'value' ? ok({ Timestamp: '1970-01-01T00:00:00Z', Value: st.static, Good: true }) : ok({ Items: [] })
      const p = st.p
      if (a2 === 'value') return ok(valueJson(lastEvent(p, nowMs), p))
      const s = parsePiTime(q.get('startTime') || '*-1d', nowMs), e = parsePiTime(q.get('endTime') || '*', nowMs)
      if (!Number.isFinite(s) || !Number.isFinite(e)) return err(400, `Cannot parse the time string '${q.get('startTime')}'.`)
      if (a2 === 'recorded') {
        const out = []
        for (const r of events(p, s, e, nowMs)) { out.push(valueJson(r, p)); if (out.length >= maxCount) break }
        return ok({ Items: out, UnitsAbbreviation: p.units })
      }
      if (a2 === 'interpolated') {
        const iv = INTERVAL_MS(q.get('interval') || '1h'); if (!(iv > 0)) return err(400, 'Cannot parse the interval.')
        if ((e - s) / iv > MAXC) return err(400, `The number of intervals exceeds the configured maximum (${MAXC}).`)
        const out = []; for (let t = s; t <= e; t += iv) out.push(valueJson({ t, ...valueAt(p, t, nowMs) }, p))
        return ok({ Items: out, UnitsAbbreviation: p.units })
      }
      if (a2 === 'plot') {
        const n = Math.max(1, Number(q.get('intervals') || 24)); const iv = (e - s) / n; const out = []
        for (let i = 0; i < n; i++) { const a = s + i * iv; const evs = [...events(p, a, a + iv - 1, nowMs)]; if (!evs.length) continue; const nums = evs.filter(x => x.good && typeof x.v === 'number'); const pick = [evs[0]]; if (nums.length) { pick.push(nums.reduce((m, x) => x.v < m.v ? x : m), nums.reduce((m, x) => x.v > m.v ? x : m)) } pick.push(evs[evs.length - 1]); for (const x of [...new Set(pick)].sort((u, v) => u.t - v.t)) out.push(valueJson(x, p)) }
        return ok({ Items: out, UnitsAbbreviation: p.units })
      }
      if (a2 === 'summary') {
        const types = q.getAll('summaryType').length ? q.getAll('summaryType') : ['Total']
        const basis = q.get('calculationBasis') || 'TimeWeighted'
        const dur = q.get('summaryDuration') ? INTERVAL_MS(q.get('summaryDuration')) : e - s
        if (!(dur > 0)) return err(400, 'Cannot parse the summary duration.')
        if ((e - s) / dur > 20000) return err(400, 'Too many summary intervals requested.')
        const items = []
        for (let a = s; a < e; a += dur) {
          const b = Math.min(a + dur, e); const r = summarize(p, a, b, types, basis, nowMs)
          for (const t of types) items.push({ Type: t, Value: { Timestamp: iso(a), Value: r[t].good ? r[t].v : { Name: 'Calc Failed', Value: 246, IsSystem: true }, UnitsAbbreviation: t === 'PercentGood' ? '%' : t === 'Count' ? 'count' : p.units, Good: r[t].good, Questionable: false, Substituted: false } })
        }
        return ok({ Items: items })
      }
    }
    return err(404, `No such resource: ${u.pathname}`)
  }
  function lastEvent(p, nowMs) { const stop = p.eq === 'CTF-3' && p.attr === 'Vibration' ? nowMs - 3 * DAY : nowMs; const t = Math.floor(stop / (p.scan * 1000)) * p.scan * 1000; return { t, ...eventAt(p, t, nowMs) } }

  const handler = (req, res) => {
    stats.requests++
    const lat = Number(env.SIM_LATENCY_MS || 0)
    const answer = () => {
      if (Number(env.SIM_FAULT_RATE || 0) > 0 && Math.random() < Number(env.SIM_FAULT_RATE)) { res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ Errors: ['The PI Data Archive is not reachable (simulated fault).'] })); return }
      let code, body, extra
      try { [code, body, extra] = route(req.method, req.url, req.headers) } catch (e) { code = 500; body = { Errors: [String(e.message)] } }
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...(extra || {}) }).end(JSON.stringify(body))
    }
    lat ? setTimeout(answer, lat) : answer()
  }
  return { handler, model, route, stats }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sim = createSim()
  const port = Number(process.env.PORT || 8870)
  const server = process.env.SIM_TLS_CERT ? https.createServer({ cert: fs.readFileSync(process.env.SIM_TLS_CERT), key: fs.readFileSync(process.env.SIM_TLS_KEY) }, sim.handler) : http.createServer(sim.handler)
  server.listen(port, () => console.log(`PI Web API simulator on :${port}${process.env.SIM_TLS_CERT ? ' (https)' : ''} — ${sim.model.points.size} points, ${sim.model.elements.size} AF elements`))
}
