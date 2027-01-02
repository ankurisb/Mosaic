// tools/ih-connector/sim/ih-model.mjs — the plant behind the Insights Hub simulator, and the ground truth the tests
// and the chat question set are checked against. Deterministic: the same time always gives the same value.
//
// Two sites of a fictional auto-parts maker (Chakan and Nashik), the machine mix a Siemens customer typically
// connects: Sinumerik and Fanuc CNC machines, hydraulic presses, compressors, energy meters, SINAMICS conveyor
// drives. Values every STEP seconds from DATA_START to now. Faults with known answers:
//   F1  CNC-07 spindle temperature has BAD quality 2026-12-20 08:00–10:00 UTC (values still present, must be ignored)
//   F2  Chakan Press 3 stopped 2026-12-22 00:00 → 2026-12-23 06:00 UTC (strokes frozen, pressure 0)
//   F3  Compressor B's own gateway (MindConnect Software Agent) offline since 2026-12-30 14:00 UTC (no data after that)
//   F4  Energy Meter Main spike: 950 kW at 2026-12-15 11:23 UTC (daily max that day)
//   F5  CNC-12 spindle over-temperature alarms: one event every day at 14:00 UTC from 2026-12-01 (severity 20)
//   F6  "Press 1" exists at both sites (ambiguity must be reported, not guessed)

export const STEP = Number(process.env.SIM_STEP_S || 60)
export const DATA_START = Date.parse(process.env.SIM_DATA_START || '2026-10-01T00:00:00Z')
export const F = {
  cnc07_badqc: [Date.parse('2026-12-20T08:00:00Z'), Date.parse('2026-12-20T10:00:00Z')],
  press3_down: [Date.parse('2026-12-22T00:00:00Z'), Date.parse('2026-12-23T06:00:00Z')],
  compB_offline: Date.parse('2026-12-30T14:00:00Z'),
  em_spike: Date.parse('2026-12-15T11:23:00Z'),
  cnc12_alarm_from: Date.parse('2026-12-01T00:00:00Z'),
}

const hex = n => n.toString(16).padStart(32, '0')
let seq = 0x1000
const id = () => hex(++seq)

// ---- types ---------------------------------------------------------------------------------------------
export const ASPECT_TYPES = {
  'ugx.Spindle':   { name: 'Spindle',   vars: [['speed', 'rpm', 8000, 1200], ['load', '%', 55, 15], ['temperature', '°C', 48, 6, true]] },
  'ugx.State':     { name: 'State',     vars: [['status', '', 1, 0, false, 'INT'], ['partCount', 'pcs', 0, 0, false, 'LONG']] },
  'ugx.Hydraulics':{ name: 'Hydraulics',vars: [['pressure', 'bar', 180, 12, true], ['oilTemp', '°C', 52, 4]] },
  'ugx.Cycle':     { name: 'Cycle',     vars: [['strokes', 'count', 0, 0, false, 'LONG'], ['cycleTime', 's', 6.5, 0.6]] },
  'ugx.Air':       { name: 'Air',       vars: [['pressure', 'bar', 7.2, 0.3], ['flow', 'm3/min', 18, 4], ['power', 'kW', 110, 18]] },
  'ugx.Energy':    { name: 'Energy',    vars: [['activePower', 'kW', 420, 90], ['energy', 'kWh', 0, 0, false, 'DOUBLE'], ['powerFactor', '', 0.93, 0.03]] },
  'ugx.Drive':     { name: 'Drive',     vars: [['speed', 'rpm', 1450, 60], ['current', 'A', 22, 5], ['torque', '%', 48, 12], ['temperature', '°C', 41, 5]] },
  'ugx.Nameplate': { name: 'Nameplate', static: true, vars: [['manufacturer', '', 0, 0, false, 'STRING'], ['model', '', 0, 0, false, 'STRING'], ['serial', '', 0, 0, false, 'STRING']] },
}
export const ASSET_TYPES = {
  'core.basicsite': { name: 'Site', parent: 'core.basicasset', aspects: [] },
  'core.basicarea': { name: 'Area', parent: 'core.basicasset', aspects: [] },
  'ugx.Machine':    { name: 'Machine', parent: 'core.basicasset', aspects: ['ugx.Nameplate'] },
  'ugx.CNCMachine': { name: 'CNC machine', parent: 'ugx.Machine', aspects: ['ugx.Spindle', 'ugx.State', 'ugx.Nameplate'] },
  'ugx.Press':      { name: 'Hydraulic press', parent: 'ugx.Machine', aspects: ['ugx.Hydraulics', 'ugx.Cycle', 'ugx.Nameplate'] },
  'ugx.Compressor': { name: 'Compressor', parent: 'ugx.Machine', aspects: ['ugx.Air', 'ugx.Nameplate'] },
  'ugx.EnergyMeter':{ name: 'Energy meter', parent: 'core.basicasset', aspects: ['ugx.Energy'] },
  'ugx.Drive':      { name: 'Conveyor drive', parent: 'ugx.Machine', aspects: ['ugx.Drive', 'ugx.Nameplate'] },
  'ugx.SensorNode': { name: 'Sensor node', parent: 'core.basicasset', aspects: ['ugx.Energy'] },
}
export const typeChain = t => { const out = []; for (let x = t; x && ASSET_TYPES[x]; x = ASSET_TYPES[x].parent) out.push(x); out.push('core.basicasset'); return out }

// ---- assets --------------------------------------------------------------------------------------------
export const ROOT = { assetId: id(), name: 'ugxdemo', typeId: 'core.basicenterprise', parentId: null }
export const ASSETS = []
const byName = {}
function add(name, typeId, parent, extra = {}) {
  const a = { assetId: id(), name, typeId, parentId: parent ? parent.assetId : ROOT.assetId, description: extra.description || '', location: extra.location, timezone: 'UTC', plate: extra.plate, idx: ASSETS.length }
  ASSETS.push(a); byName[(parent ? parent.name + '/' : '') + name] = a; return a
}
const chakan = add('Chakan Plant', 'core.basicsite', null, { location: { country: 'India', region: 'Maharashtra', locality: 'Chakan' } })
const mh = add('Machining Hall', 'core.basicarea', chakan)
for (let i = 1; i <= 12; i++) add(`CNC-${String(i).padStart(2, '0')}`, 'ugx.CNCMachine', mh, { description: i <= 8 ? 'Sinumerik 840D sl turning centre' : 'Fanuc 0i-TF machining centre', plate: [i <= 8 ? 'DMG MORI' : 'Haas', i <= 8 ? 'CTX beta 800' : 'VF-2', `SN-${1000 + i}`] })
const ps = add('Press Shop', 'core.basicarea', chakan)
for (let i = 1; i <= 4; i++) add(`Press ${i}`, 'ugx.Press', ps, { description: `${[250, 250, 400, 630][i - 1]} t hydraulic press`, plate: ['Schuler', `HP-${[250, 250, 400, 630][i - 1]}`, `SCH-${77 + i}`] })
const ut = add('Utilities', 'core.basicarea', chakan)
add('Compressor A', 'ugx.Compressor', ut, { description: 'Screw compressor 110 kW', plate: ['Atlas Copco', 'GA110', 'AC-5521'] })
add('Compressor B', 'ugx.Compressor', ut, { description: 'Screw compressor 110 kW', plate: ['Atlas Copco', 'GA110', 'AC-5522'] })
add('Energy Meter Main', 'ugx.EnergyMeter', ut, { description: 'SENTRON PAC4200 incomer' })
add('EM Machining', 'ugx.EnergyMeter', ut, { description: 'SENTRON PAC3200 machining feeder' })
add('EM Press Shop', 'ugx.EnergyMeter', ut, { description: 'SENTRON PAC3200 press feeder' })
const cv = add('Conveyors', 'core.basicarea', chakan)
for (let i = 1; i <= 3; i++) add(`Conveyor Drive ${i}`, 'ugx.Drive', cv, { description: 'SINAMICS G120 conveyor drive', plate: ['Siemens', 'SINAMICS G120', `G120-${300 + i}`] })
const nashik = add('Nashik Plant', 'core.basicsite', null, { location: { country: 'India', region: 'Maharashtra', locality: 'Nashik' } })
const nps = add('Press Line', 'core.basicarea', nashik)
for (let i = 1; i <= 2; i++) add(`Press ${i}`, 'ugx.Press', nps, { description: '250 t hydraulic press', plate: ['Komatsu', 'H1F250', `KM-${40 + i}`] })
add('Energy Meter Nashik', 'ugx.EnergyMeter', nashik, { description: 'SENTRON PAC4200 incomer' })
const EXTRA = Number(process.env.SIM_EXTRA_ASSETS || 0)
if (EXTRA > 0) {
  const fleet = add('Fleet', 'core.basicsite', null)
  let area = null
  for (let i = 0; i < EXTRA; i++) { if (i % 250 === 0) area = add(`Fleet Area ${Math.floor(i / 250) + 1}`, 'core.basicarea', fleet); add(`Sensor ${String(i + 1).padStart(5, '0')}`, 'ugx.SensorNode', area) }
}
export const find = path => byName[path]
export const byId = new Map([[ROOT.assetId, ROOT], ...ASSETS.map(a => [a.assetId, a])])
export function pathOf(a) { const p = []; for (let x = a; x && x.assetId !== ROOT.assetId; x = byId.get(x.parentId)) p.unshift(x.name); return p.join('/') }
export function aspectsOf(a) {
  return (ASSET_TYPES[a.typeId]?.aspects || []).map(t => {
    const at = ASPECT_TYPES[t]
    return { name: at.name, aspectTypeId: t, category: at.static ? 'static' : 'dynamic', holderAssetId: a.assetId,
      variables: at.vars.map(([name, unit, , , qc, dt]) => ({ name, dataType: dt || (at.static ? 'STRING' : 'DOUBLE'), unit, searchable: true, qualityCode: !!qc, ...(at.static && a.plate ? { value: a.plate[at.vars.findIndex(v => v[0] === name)] } : {}) })) }
  })
}

// ---- values ----------------------------------------------------------------------------------------------
function noise(a, v, t) { let h = (a * 7919 + v * 104729 + Math.floor(t / 1000) * 2654435761) >>> 0; h = (h ^ (h >>> 13)) >>> 0; h = Math.imul(h, 0x5bd1e995) >>> 0; h = (h ^ (h >>> 15)) >>> 0; return (h / 4294967295) * 2 - 1 }   // uniform in [-1, 1], mean 0
export const hasData = (a, t) => !(a.name === 'Compressor B' && t >= F.compB_offline) && t >= DATA_START
const isDown = (a, t) => a.name === 'Press 3' && pathOf(a).startsWith('Chakan') && t >= F.press3_down[0] && t < F.press3_down[1]
const downSecondsBefore = (a, t) => (a.name === 'Press 3' && pathOf(a).startsWith('Chakan')) ? Math.max(0, Math.min(t, F.press3_down[1]) - F.press3_down[0]) / 1000 : 0
// value of a variable at time t (t aligned to STEP)
export function value(a, aspectType, vi, t) {
  const at = ASPECT_TYPES[aspectType]; const [name, , base, amp] = at.vars[vi]
  const day = (t / 86400000) % 1, shift = Math.sin(day * 2 * Math.PI - 1.2)
  if (name === 'status') return (a.name === 'CNC-12' && ((t - F.cnc12_alarm_from) % 86400000 + 86400000) % 86400000 >= 14 * 3600e3 && ((t - F.cnc12_alarm_from) % 86400000 + 86400000) % 86400000 < 14 * 3600e3 + 15 * 60e3 && t >= F.cnc12_alarm_from) ? 2 : (shift < -0.85 ? 0 : 1)
  if (name === 'partCount') return Math.floor((t - DATA_START) / 1000 / (40 + a.idx % 7))
  if (name === 'strokes') return Math.floor(((t - DATA_START) / 1000 - downSecondsBefore(a, t)) / 6.5)
  if (name === 'energy') {   // the register integrates active power: mean power × hours, plus the daily swing's integral
    const base = ASPECT_TYPES[aspectType].vars[0][2] * (a.name === 'Energy Meter Main' || a.name === 'Energy Meter Nashik' ? 1 : 0.38), amp = ASPECT_TYPES[aspectType].vars[0][3]
    const P = 86400000, w = 2 * Math.PI / P, swing = (x => -Math.cos(w * x - 1.2) / w)
    return Math.round(((base * (t - DATA_START) + amp * 0.6 * (swing(t) - swing(DATA_START))) / 3600000) * 10) / 10
  }
  if (isDown(a, t) && (name === 'pressure' || name === 'cycleTime')) return 0
  let v = base * (a.name === 'Energy Meter Main' || a.name === 'Energy Meter Nashik' ? 1 : aspectType === 'ugx.Energy' ? 0.38 : 1) + amp * (0.6 * shift + 0.4 * noise(a.idx, vi, t))
  if (a.name === 'Energy Meter Main' && name === 'activePower' && t === F.em_spike) v = 950
  if (name === 'powerFactor') v = Math.min(0.99, v)
  return Math.round(v * 1000) / 1000
}
export function qc(a, aspectType, vi, t) {
  const [name, , , , hasQc] = ASPECT_TYPES[aspectType].vars[vi]
  if (!hasQc) return undefined
  if (a.name === 'CNC-07' && name === 'temperature' && t >= F.cnc07_badqc[0] && t < F.cnc07_badqc[1]) return '80000000'
  return '00000000'
}
export function record(a, aspectType, t, select) {
  const at = ASPECT_TYPES[aspectType]; const r = { _time: new Date(t).toISOString() }
  at.vars.forEach((v, i) => { if (select && !select.has(v[0])) return; r[v[0]] = value(a, aspectType, i, t); const q = qc(a, aspectType, i, t); if (q != null && (!select || select.has(v[0] + '_qc') || select.has(v[0]))) r[v[0] + '_qc'] = q })
  return r
}
export const align = t => Math.ceil(t / (STEP * 1000)) * STEP * 1000

// ---- events, cases, agents, files -------------------------------------------------------------------------
export function events(nowMs) {
  const out = []; const cnc12 = find('Machining Hall/CNC-12'), p3 = ASSETS.find(a => a.name === 'Press 3'), c7 = find('Machining Hall/CNC-07')
  for (let t = F.cnc12_alarm_from + 14 * 3600e3; t < nowMs; t += 86400000) out.push({ id: `ev-c12-${t}`, typeId: 'com.siemens.mindsphere.eventmgmt.event.type.MindSphereStandardEvent', timestamp: new Date(t).toISOString(), entityId: cnc12.assetId, severity: 20, code: 'SP-OVERTEMP', source: 'Sinumerik alarm 21610', description: 'Spindle over-temperature', acknowledged: t < nowMs - 3 * 86400000 })
  out.push({ id: 'ev-p3-1', typeId: 'com.siemens.mindsphere.eventmgmt.event.type.MindSphereStandardEvent', timestamp: new Date(F.press3_down[0]).toISOString(), entityId: p3.assetId, severity: 20, code: 'HYD-LOW-PRESSURE', source: 'S7-1500 PLC', description: 'Hydraulic pressure low — press stopped', acknowledged: true })
  out.push({ id: 'ev-p3-2', typeId: 'com.siemens.mindsphere.eventmgmt.event.type.MindSphereStandardEvent', timestamp: new Date(F.press3_down[1]).toISOString(), entityId: p3.assetId, severity: 40, code: 'RESTART', source: 'S7-1500 PLC', description: 'Press restarted after hydraulic pump replacement', acknowledged: true })
  out.push({ id: 'ev-c7-1', typeId: 'com.siemens.mindsphere.eventmgmt.event.type.MindSphereStandardEvent', timestamp: new Date(F.cnc07_badqc[0]).toISOString(), entityId: c7.assetId, severity: 30, code: 'SENSOR-FAULT', source: 'Sinumerik', description: 'Spindle temperature sensor wire break', acknowledged: false })
  out.push({ id: 'ev-cb-1', typeId: 'com.siemens.mindsphere.eventmgmt.event.type.MindSphereStandardEvent', timestamp: new Date(F.compB_offline).toISOString(), entityId: find('Utilities/Compressor B').assetId, severity: 30, code: 'AGENT-OFFLINE', source: 'MindConnect', description: 'MindConnect Software Agent stopped sending data', acknowledged: false })
  return out.sort((x, y) => y.timestamp.localeCompare(x.timestamp))
}
export const EVENT_TYPES = [{ id: 'com.siemens.mindsphere.eventmgmt.event.type.MindSphereStandardEvent', name: 'MindSphereStandardEvent', parentId: 'core.connectivity.event.type.BaseEvent', scope: 'GLOBAL', fields: [{ name: 'severity', type: 'INTEGER', filterable: true }, { name: 'description', type: 'STRING', filterable: true }, { name: 'code', type: 'STRING', filterable: true }, { name: 'source', type: 'STRING', filterable: true }, { name: 'acknowledged', type: 'BOOLEAN', filterable: true }] }]
export const CASES = [
  { handle: 'CA-101', title: 'Replace spindle temperature sensor on CNC-07', status: 'OPEN', priority: 'HIGH', type: 'INCIDENT', asset: 'Machining Hall/CNC-07', createdDate: '2026-12-20T10:30:00Z', dueDate: '2027-01-05T00:00:00Z', assignedTo: 'maintenance.lead@chakan.example', description: 'Wire break on spindle temperature sensor (alarm SENSOR-FAULT).', overdue: false },
  { handle: 'CA-102', title: 'Press 3 hydraulic pump replacement', status: 'DONE', priority: 'EMERGENCY', type: 'INCIDENT', asset: 'Press Shop/Press 3', createdDate: '2026-12-22T00:20:00Z', dueDate: '2026-12-23T12:00:00Z', assignedTo: 'hydraulics.team@chakan.example', description: 'Pump failure caused low pressure; pump replaced, press restarted 23 Dec 06:00.', overdue: false },
  { handle: 'CA-103', title: 'Investigate repeated spindle over-temperature on CNC-12', status: 'INPROGRESS', priority: 'MEDIUM', type: 'PREDICTIVE', asset: 'Machining Hall/CNC-12', createdDate: '2026-12-10T09:00:00Z', dueDate: '2026-12-31T00:00:00Z', assignedTo: 'maintenance.lead@chakan.example', description: 'Daily SP-OVERTEMP alarm at 14:00; check coolant flow.', overdue: true },
  { handle: 'CA-104', title: 'Compressor B gateway offline', status: 'OPEN', priority: 'HIGH', type: 'INCIDENT', asset: 'Utilities/Compressor B', createdDate: '2026-12-30T15:00:00Z', dueDate: '2027-01-03T00:00:00Z', assignedTo: 'it.ot@chakan.example', description: 'MindConnect Software Agent not sending data since 30 Dec 14:00 UTC.', overdue: false },
  { handle: 'CA-105', title: 'Quarterly PM — conveyor drives', status: 'ONHOLD', priority: 'LOW', type: 'PLANNED', asset: 'Conveyors/Conveyor Drive 2', createdDate: '2026-12-01T08:00:00Z', dueDate: '2027-01-15T00:00:00Z', assignedTo: 'electrical@chakan.example', description: 'Check SINAMICS fan and heat sink.', overdue: false },
]
export const AGENTS = [
  { id: 'a0000000000000000000000000000001', name: 'MindConnect Nano — Machining Hall', entityId: mh.assetId, securityProfile: 'SHARED_SECRET', online: true, since: '2026-11-02T06:00:00Z', protocol: 'S7', cycle: 1, area: 'Machining Hall' },
  { id: 'a0000000000000000000000000000002', name: 'MindConnect IoT2050 — Press Shop', entityId: ps.assetId, securityProfile: 'RSA_3072', online: true, since: '2026-12-23T06:05:00Z', protocol: 'OPC UA', cycle: 1, area: 'Press Shop' },
  { id: 'a0000000000000000000000000000003', name: 'MindConnect Nano — Utilities', entityId: ut.assetId, securityProfile: 'RSA_3072', online: true, since: '2026-10-01T00:00:00Z', protocol: 'Modbus TCP', cycle: 5, area: 'Utilities', skip: ['Compressor B'] },
  { id: 'a0000000000000000000000000000006', name: 'MindConnect Software Agent — Compressor B', entityId: find('Utilities/Compressor B').assetId, securityProfile: 'RSA_3072', online: false, since: new Date(F.compB_offline).toISOString(), protocol: 'Modbus RTU', cycle: 5, area: 'Compressor B', self: true },
  { id: 'a0000000000000000000000000000004', name: 'Industrial Edge — Conveyors', entityId: cv.assetId, securityProfile: 'RSA_3072', online: true, since: '2026-10-15T00:00:00Z', protocol: 'PROFINET IO', cycle: 1, area: 'Conveyors' },
  { id: 'a0000000000000000000000000000005', name: 'MindConnect Nano — Nashik', entityId: nashik.assetId, securityProfile: 'SHARED_SECRET', online: true, since: '2026-11-20T00:00:00Z', protocol: 'Rockwell (EtherNet/IP)', cycle: 2, area: 'Nashik Plant' },
]
export const FILES = { [find('Machining Hall/CNC-07').assetId]: [{ name: 'CTX beta 800 operating manual.pdf', path: 'manuals/CTX beta 800 operating manual.pdf', type: 'application/pdf', size: 8422110, updated: '2026-09-01T10:00:00Z', description: 'OEM manual' }, { name: 'spindle-sensor-wiring.png', path: 'maintenance/spindle-sensor-wiring.png', type: 'image/png', size: 212004, updated: '2026-12-20T11:00:00Z' }] }
