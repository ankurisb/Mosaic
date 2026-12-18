// OPC UA machine simulator with backfilled history and a ground-truth file.
// Two machines; an 8-hour shift (06:00–14:00 UTC on 2026-12-18) at 1-minute resolution is backfilled
// into historical tags, then values keep updating live. truth.json records exact OEE inputs.
import { OPCUAServer, Variant, DataType, StatusCodes, DataValue } from 'node-opcua'
import fs from 'node:fs'

let seed = 42; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
const SHIFT_START = Date.parse('2026-12-18T06:00:00Z'), MIN = 60_000, MINUTES = 480
const machines = [
  { name: 'PRESS-77', ideal: 6, reasons: ['Die change', 'Material shortage', 'Hydraulic fault'] },   // ideal 6 s/part → 10/min
  { name: 'VMC-89', ideal: 45, reasons: ['Tool breakage', 'Spindle overheat', 'Waiting for QC'] },
]
const truth = {}
const series = {}
for (const m of machines) {
  let count = 0, state = 'RUNNING', reason = '', left = 0, good = 0, scrap = 0
  const pts = []; const t = { run_min: 0, idle_min: 0, down_min: 0, down_by_reason: {}, parts: 0, good: 0, scrap: 0, ideal_cycle_s: m.ideal, planned_min: MINUTES }
  for (let i = 0; i < MINUTES; i++) {
    if (left <= 0) {
      const r = rnd()
      if (state === 'RUNNING' && r < 0.22) { state = 'DOWN'; reason = m.reasons[Math.floor(rnd() * m.reasons.length)]; left = 5 + Math.floor(rnd() * 25) }
      else if (state === 'RUNNING' && r < 0.32) { state = 'IDLE'; reason = ''; left = 3 + Math.floor(rnd() * 8) }
      else if (state !== 'RUNNING') { state = 'RUNNING'; reason = ''; left = 10 + Math.floor(rnd() * 40) }
      else left = 10 + Math.floor(rnd() * 40)
    }
    left--
    let made = 0
    if (state === 'RUNNING') { t.run_min++; made = Math.floor((60 / m.ideal) * (0.82 + rnd() * 0.15)) }
    else if (state === 'IDLE') t.idle_min++
    else { t.down_min++; t.down_by_reason[reason] = (t.down_by_reason[reason] || 0) + 1 }
    let bad = 0; for (let k = 0; k < made; k++) if (rnd() < (m.ideal > 20 ? 0.04 : 0.015)) bad++
    count += made; scrap += bad; good += made - bad
    pts.push({ ts: SHIFT_START + i * MIN, count, state, reason, scrap, temp: 60 + rnd() * 25, quality: (i % 97 === 50) ? 'Bad' : (i % 61 === 30 ? 'Uncertain' : 'Good') })
  }
  t.parts = count; t.good = good; t.scrap = scrap
  const A = t.run_min / t.planned_min, P = (t.parts * m.ideal / 60) / t.run_min, Q = t.good / t.parts
  Object.assign(t, { availability: +A.toFixed(4), performance: +P.toFixed(4), quality: +Q.toFixed(4), oee: +(A * P * Q).toFixed(4) })
  truth[m.name] = t; series[m.name] = pts
}
fs.writeFileSync(new URL('./truth.json', import.meta.url), JSON.stringify({ window: { from: new Date(SHIFT_START).toISOString(), to: new Date(SHIFT_START + MINUTES * MIN).toISOString() }, machines: truth }, null, 2))

const server = new OPCUAServer({ port: 4840, resourcePath: '/UA/Plant', buildInfo: { productName: 'MosaicPlantSim' }, allowAnonymous: true,
  serverCapabilities: { historyServerCapabilities: { accessHistoryDataCapability: true, accessHistoryEventsCapability: false } } })
await server.initialize()
const as = server.engine.addressSpace, ns = as.getOwnNamespace()
// Advertise raw history access (HistoryServerCapabilities.AccessHistoryDataCapability, ns=0;i=11193)
// so clients that check capabilities before reading history (e.g. opcua-mcp-server) will do so.
const cap = as.findNode('ns=0;i=11193'); if (cap) cap.bindVariable({ get: () => new Variant({ dataType: DataType.Boolean, value: true }) }, true)
const plant = ns.addFolder(as.rootFolder.objects, { browseName: 'Plant' })
for (const m of machines) {
  const f = ns.addFolder(plant, { browseName: m.name })
  const mk = (browseName, dataType, unit) => {
    const v = ns.addVariable({ componentOf: f, browseName, nodeId: `s=${m.name}.${browseName}`, dataType, description: unit ? `${browseName} (${unit})` : browseName, historizing: true, minimumSamplingInterval: 1000 })
    as.installHistoricalDataNode(v, { maxOnlineValues: 5000 })
    return v
  }
  const nodes = { PartCount: mk('PartCount', 'UInt32', 'parts, cumulative'), ScrapCount: mk('ScrapCount', 'UInt32', 'parts, cumulative'), State: mk('State', 'String'), DownReason: mk('DownReason', 'String'), Temperature: mk('Temperature', 'Double', '°C') }
  const ideal = ns.addVariable({ componentOf: f, browseName: 'IdealCycleTime', nodeId: `s=${m.name}.IdealCycleTime`, dataType: 'Double', description: 'Ideal cycle time (s/part)', value: { dataType: DataType.Double, value: m.ideal } })
  const sp = ns.addVariable({ componentOf: f, browseName: 'SpeedSetpoint', nodeId: `s=${m.name}.SpeedSetpoint`, dataType: 'Double', description: 'Line speed setpoint (%) — writable', accessLevel: 'CurrentRead | CurrentWrite', userAccessLevel: 'CurrentRead | CurrentWrite', value: { dataType: DataType.Double, value: 100 } })
  // Counters are cumulative and stamped at the END of each minute (06:00 = 0 at shift start), so the
  // value at 14:00 is the shift total. State / reason / temperature are stamped at the START of the minute.
  nodes.PartCount.setValueFromSource({ dataType: DataType.UInt32, value: 0 }, StatusCodes.Good, new Date(SHIFT_START))
  nodes.ScrapCount.setValueFromSource({ dataType: DataType.UInt32, value: 0 }, StatusCodes.Good, new Date(SHIFT_START))
  for (const p of series[m.name]) {
    const sc = p.quality === 'Bad' ? StatusCodes.BadSensorFailure : p.quality === 'Uncertain' ? StatusCodes.UncertainLastUsableValue : StatusCodes.Good
    const at = new Date(p.ts), end = new Date(p.ts + MIN)
    nodes.PartCount.setValueFromSource({ dataType: DataType.UInt32, value: p.count }, StatusCodes.Good, end)
    nodes.ScrapCount.setValueFromSource({ dataType: DataType.UInt32, value: p.scrap }, StatusCodes.Good, end)
    nodes.State.setValueFromSource({ dataType: DataType.String, value: p.state }, StatusCodes.Good, at)
    nodes.DownReason.setValueFromSource({ dataType: DataType.String, value: p.reason }, StatusCodes.Good, at)
    nodes.Temperature.setValueFromSource({ dataType: DataType.Double, value: p.temp }, sc, at)
  }
  void ideal; void sp
}
await server.start()
console.log('OPC UA sim at', server.getEndpointUrl())
