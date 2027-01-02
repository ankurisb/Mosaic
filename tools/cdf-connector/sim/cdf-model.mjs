// tools/cdf-connector/sim/cdf-model.mjs — the plant behind the Cognite / DataMosaix simulator, and the ground truth the
// tests and chat question set are checked against. Deterministic.
//
// A fictional bottling plant of a Rockwell customer ("Riverside Beverages", Milwaukee) as DataMosaix would hold it after
// the FactoryTalk / PI / OPC UA extractors: two packaging lines (filler, capper, labeler, conveyors, palletizer on
// ControlLogix), utilities (air compressors, chiller) and PowerMonitor 5000 meters. One point per STEP seconds.
//   F1  Line 1 Labeler glue temperature: status Bad 2026-12-18 09:00–11:00 UTC (values present, must be ignored)
//   F2  Line 1 Filler stopped 2026-12-12 08:00 → 16:00 UTC (downtime event "Mechanical failure", speed 0)
//   F3  Compressor 1 stopped reporting 2026-12-29 10:00 UTC (no data after)
//   F4  Main incomer kW spike 1250 at 2026-12-09 15:41 UTC
//   F5  "Conveyor 1" exists on both lines (ambiguity must be reported)
//   F6  Filler changeover every day 06:00–06:30 UTC (downtime event), jams on Tuesdays 14:00–14:20 UTC

export const STEP = Number(process.env.SIM_STEP_S || 60)
export const DATA_START = Date.parse(process.env.SIM_DATA_START || '2026-10-01T00:00:00Z')
export const F = {
  glue_bad: [Date.parse('2026-12-18T09:00:00Z'), Date.parse('2026-12-18T11:00:00Z')],
  filler_down: [Date.parse('2026-12-12T08:00:00Z'), Date.parse('2026-12-12T16:00:00Z')],
  comp1_off: Date.parse('2026-12-29T10:00:00Z'),
  spike: Date.parse('2026-12-09T15:41:00Z'),
}
export const ASSETS = []   // { id, externalId, name, parentId, description, metadata }
export const TS = []       // { id, externalId, name, unit, assetId, isStep, isString, base, amp, kind }
let aid = 7000000000, tid = 8000000000
function asset(name, parent, description = '', metadata = {}) { const a = { id: ++aid, externalId: `riverside:${parent ? parent.externalId.split(':')[1] + '/' : ''}${name.toLowerCase().replace(/\s+/g, '-')}`, name, parentId: parent ? parent.id : undefined, description, metadata, source: 'FactoryTalk' }; ASSETS.push(a); return a }
function ts(a, tag, name, unit, base, amp, extra = {}) { const t = { id: ++tid, externalId: `${a.externalId.split(':')[1].replace(/\//g, '.')}.${tag}`, name, unit, assetId: a.id, isStep: false, isString: false, base, amp, tag, description: extra.description || '', metadata: { source: extra.source || 'PI', plcTag: extra.plc || `Program:${a.name.replace(/\s+/g, '')}.${tag}` }, ...extra }; TS.push(t); return t }

const site = asset('Riverside Plant', null, 'Riverside Beverages bottling plant, Milwaukee', { site: 'MKE' })
for (const L of [1, 2]) {
  const line = asset(`Line ${L}`, site, `Packaging line ${L}`, { line: String(L) })
  const filler = asset('Filler', line, `Krones rotary filler, CompactLogix 5380 (line ${L})`, { type: 'Filler', oem: 'Krones' })
  ts(filler, 'Speed', `Line ${L} Filler speed`, 'bpm', 600, 40)
  ts(filler, 'Count', `Line ${L} Filler bottle count`, 'bottles', 0, 0, { kind: 'counter' })
  ts(filler, 'State', `Line ${L} Filler state`, '', 0, 0, { kind: 'state', isStep: true, description: '0 stopped, 1 running, 2 changeover, 3 fault' })
  const capper = asset('Capper', line, 'Capper, ControlLogix', { type: 'Capper' })
  ts(capper, 'Torque', `Line ${L} Capper torque`, 'Nm', 2.4, 0.2)
  const labeler = asset('Labeler', line, 'Hot-melt labeler', { type: 'Labeler' })
  ts(labeler, 'GlueTemp', `Line ${L} Labeler glue temperature`, 'degC', 165, 4)
  asset('Conveyor 1', line, 'Infeed conveyor, PowerFlex 525', { type: 'Conveyor' })
  ts(ASSETS[ASSETS.length - 1], 'Current', `Line ${L} Conveyor 1 motor current`, 'A', 6.5, 0.8)
  const pal = asset('Palletizer', line, 'Palletizer, GuardLogix', { type: 'Palletizer' })
  ts(pal, 'Pallets', `Line ${L} pallets built`, 'pallets', 0, 0, { kind: 'counter' })
}
const util = asset('Utilities', site, 'Plant utilities')
for (const c of [1, 2]) { const a = asset(`Compressor ${c}`, util, 'Atlas Copco GA75 VSD', { type: 'Compressor' }); ts(a, 'Pressure', `Compressor ${c} discharge pressure`, 'psi', 110, 3); ts(a, 'Power', `Compressor ${c} power`, 'kW', 62, 8) }
const chiller = asset('Chiller', util, 'Process chiller', { type: 'Chiller' })
ts(chiller, 'SupplyTemp', 'Chiller supply temperature', 'degC', 6.5, 0.4)
const main = asset('Main Incomer', util, 'PowerMonitor 5000 on the main switchboard', { type: 'Meter' })
ts(main, 'kW', 'Main incomer real power', 'kW', 820, 140)
ts(main, 'kWh', 'Main incomer energy', 'kWh', 0, 0, { kind: 'energy' })
const EXTRA = Number(process.env.SIM_EXTRA_ASSETS || 0)
if (EXTRA > 0) { const fleet = asset('Fleet', null, 'Scale test'); let area; for (let i = 0; i < EXTRA; i++) { if (i % 500 === 0) area = asset(`Fleet Area ${Math.floor(i / 500) + 1}`, fleet); asset(`Sensor ${String(i + 1).padStart(5, '0')}`, area) } }

export const byId = new Map(ASSETS.map(a => [a.id, a]))
export const tsById = new Map(TS.map(t => [t.id, t]))
export function pathIds(a) { const p = []; for (let x = a; x; x = x.parentId ? byId.get(x.parentId) : null) p.unshift(x.id); return p }
export const pathOf = a => pathIds(a).map(id => byId.get(id).name).join('/')
export const find = path => ASSETS.find(a => pathOf(a) === path)
export const tsFind = name => TS.find(t => t.name === name)
const lineOf = t => pathOf(byId.get(t.assetId)).split('/')[1]

// ---- values ------------------------------------------------------------------------------------------------------
function noise(a, b, t) { let h = (a * 7919 + b * 104729 + Math.floor(t / 1000) * 2654435761) >>> 0; h = (h ^ (h >>> 13)) >>> 0; h = Math.imul(h, 0x5bd1e995) >>> 0; h = (h ^ (h >>> 15)) >>> 0; return (h / 4294967295) * 2 - 1 }
const dayMs = t => ((t % 86400000) + 86400000) % 86400000
export function fillerState(line, t) {
  if (line === 'Line 1' && t >= F.filler_down[0] && t < F.filler_down[1]) return 3
  const d = dayMs(t)
  if (d >= 6 * 3600e3 && d < 6.5 * 3600e3) return 2
  if (new Date(t).getUTCDay() === 2 && d >= 14 * 3600e3 && d < 14 * 3600e3 + 20 * 60e3) return 3
  return 1
}
// seconds the filler ran between DATA_START and t (for counters) — closed form per day, then exact for the partial day
const runSecondsDay = (line, dayStart) => { let s = 86400 - 1800; if (new Date(dayStart).getUTCDay() === 2) s -= 1200; if (line === 'Line 1' && dayStart === Date.parse('2026-12-12T00:00:00Z')) s -= (F.filler_down[1] - F.filler_down[0]) / 1000; return s }
function runSeconds(line, t) {
  let s = 0; const d0 = Math.floor(t / 86400000) * 86400000
  for (let d = DATA_START; d < d0; d += 86400000) s += runSecondsDay(line, d)
  for (let x = d0; x < t; x += 60000) if (fillerState(line, x) === 1) s += Math.min(60, (t - x) / 1000)
  return s
}
const runCache = new Map()
const runSecondsCached = (line, t) => { const k = `${line}|${t}`; if (!runCache.has(k)) { if (runCache.size > 50000) runCache.clear(); runCache.set(k, runSeconds(line, t)) } return runCache.get(k) }
export const hasData = (t, at) => at >= DATA_START && !(t.name.startsWith('Compressor 1') && at >= F.comp1_off)
export function value(t, at) {
  const line = t.name.startsWith('Line') ? lineOf(t) : null
  const shift = Math.sin(dayMs(at) / 86400000 * 2 * Math.PI - 1.2)
  if (t.kind === 'state') return fillerState(line, at)
  if (t.kind === 'counter') return Math.floor(runSecondsCached(line, at) * (t.tag === 'Count' ? 10 : 1 / 240))
  if (t.kind === 'energy') { const w = 2 * Math.PI / 86400000, sw = x => -Math.cos(w * x - 1.2) / w; return Math.round(((820 * (at - DATA_START) + 140 * 0.6 * (sw(at) - sw(DATA_START))) / 3600000) * 10) / 10 }
  if (t.tag === 'Speed' && fillerState(line, at) !== 1) return 0
  if (t === MAIN_KW && at === F.spike) return 1250
  return Math.round((t.base + t.amp * (0.6 * shift + 0.4 * noise(t.id % 100000, 1, at))) * 1000) / 1000
}
const MAIN_KW = TS.find(t => t.name === 'Main incomer real power')
export function status(t, at) {
  if (t.name === 'Line 1 Labeler glue temperature' && at >= F.glue_bad[0] && at < F.glue_bad[1]) return { code: 2147483648, symbol: 'Bad' }
  return undefined
}

// ---- events, files, relationships ----------------------------------------------------------------------------------
let eid = 9000000000
export function events(nowMs) {
  const out = []
  const f1 = find('Riverside Plant/Line 1/Filler'), f2 = find('Riverside Plant/Line 2/Filler')
  for (let d = Date.parse('2026-11-01T00:00:00Z'); d < nowMs; d += 86400000) {
    for (const [f, L] of [[f1, 'Line 1'], [f2, 'Line 2']]) {
      const s = d + 6 * 3600e3; if (s < nowMs) out.push({ id: eid + out.length + 1, externalId: `dt:${L}:${s}:co`, type: 'downtime', subtype: 'Changeover', startTime: s, endTime: s + 1800e3, description: `${L} filler changeover (SKU change)`, assetIds: [f.id], source: 'FactoryTalk Metrics', metadata: { line: L, planned: 'true' } })
      if (new Date(d).getUTCDay() === 2) { const j = d + 14 * 3600e3; if (j < nowMs) out.push({ id: eid + out.length + 1, externalId: `dt:${L}:${j}:jam`, type: 'downtime', subtype: 'Jam', startTime: j, endTime: j + 1200e3, description: `${L} filler infeed jam`, assetIds: [f.id], source: 'FactoryTalk Metrics', metadata: { line: L, planned: 'false' } }) }
    }
  }
  out.push({ id: eid + 900001, externalId: 'dt:Line 1:mech', type: 'downtime', subtype: 'Mechanical failure', startTime: F.filler_down[0], endTime: F.filler_down[1], description: 'Line 1 filler star-wheel bearing failure; bearing replaced', assetIds: [f1.id], source: 'FactoryTalk Metrics', metadata: { line: 'Line 1', planned: 'false', workOrder: 'WO-48213' } })
  out.push({ id: eid + 900002, externalId: 'alarm:glue', type: 'alarm', subtype: 'Sensor fault', startTime: F.glue_bad[0], endTime: F.glue_bad[1], description: 'Line 1 labeler glue temperature RTD open circuit', assetIds: [find('Riverside Plant/Line 1/Labeler').id], source: 'FactoryTalk Alarms and Events', metadata: { severity: '700' } })
  out.push({ id: eid + 900003, externalId: 'alarm:comp1', type: 'alarm', subtype: 'Communication loss', startTime: F.comp1_off, description: 'Compressor 1 controller not responding (ENBT comms)', assetIds: [find('Riverside Plant/Utilities/Compressor 1').id], source: 'FactoryTalk Alarms and Events', metadata: { severity: '500' } })
  return out.sort((a, b) => b.startTime - a.startTime)
}
export const FILES = [
  { id: 5000001, externalId: 'doc:filler-manual', name: 'Krones Modulfill operating manual.pdf', mimeType: 'application/pdf', size: 18422110, source: 'SharePoint', assetIds: [find('Riverside Plant/Line 1/Filler').id, find('Riverside Plant/Line 2/Filler').id], uploaded: true, lastUpdatedTime: Date.parse('2026-06-01T10:00:00Z') },
  { id: 5000002, externalId: 'doc:line1-pid', name: 'Line 1 P&ID rev C.pdf', mimeType: 'application/pdf', size: 2411004, source: 'SharePoint', assetIds: [find('Riverside Plant/Line 1').id], uploaded: true, lastUpdatedTime: Date.parse('2026-09-14T10:00:00Z') },
  { id: 5000003, externalId: 'doc:wo-48213', name: 'WO-48213 star-wheel bearing.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 88211, source: 'Fiix', assetIds: [find('Riverside Plant/Line 1/Filler').id], uploaded: true, lastUpdatedTime: Date.parse('2026-12-12T17:00:00Z') },
]
export const RELATIONSHIPS = [
  { sourceExternalId: 'riverside:riverside-plant/utilities/compressor-1', sourceType: 'asset', targetExternalId: 'riverside:riverside-plant/line-1', targetType: 'asset', labels: [{ externalId: 'supplies-air' }], confidence: 1 },
  { sourceExternalId: 'riverside:riverside-plant/utilities/compressor-2', sourceType: 'asset', targetExternalId: 'riverside:riverside-plant/line-2', targetType: 'asset', labels: [{ externalId: 'supplies-air' }], confidence: 1 },
  { sourceExternalId: 'doc:wo-48213', sourceType: 'file', targetExternalId: 'dt:Line 1:mech', targetType: 'event', labels: [{ externalId: 'documents' }], confidence: 1 },
]
