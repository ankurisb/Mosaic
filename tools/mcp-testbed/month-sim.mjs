// month-sim.mjs — OPC UA server (port 4841, /UA/Plant) serving the 30-day month scenario as tag history.
// Writes month-truth.json. Counters and energy every minute; state/reason on change (as historians do);
// VMC-89 spindle temperature every 10 s; bore diameter samples every 30 min while running.
import { OPCUAServer, Variant, DataType, StatusCodes } from 'node-opcua'
import { addAggregateSupport } from 'node-opcua-aggregates'
import fs from 'node:fs'
import { generate } from './month-scenario.mjs'

const { machines, series, truth } = generate()
fs.writeFileSync(new URL('./month-truth.json', import.meta.url), JSON.stringify(truth, null, 1))

// Optional test login: a file holding "username:password" (lab only; the file is created on the host with mode 600
// and never committed). Without it the simulator accepts no username logins, only anonymous.
const loginFile = process.env.SIM_LOGIN_FILE || new URL('./.sim-secrets/login', import.meta.url).pathname
const readLogin = () => { try { const t = fs.readFileSync(loginFile, 'utf8').trim(); const i = t.indexOf(':'); return i > 0 ? { u: t.slice(0, i), p: t.slice(i + 1) } : null } catch { return null } }
const userManager = { isValidUser: (u, p) => { const l = readLogin(); return !!l && u === l.u && p === l.p } }
const server = new OPCUAServer({ port: Number(process.env.PORT || 4840), resourcePath: '/UA/Plant', buildInfo: { productName: 'MosaicMonthSim' }, allowAnonymous: true, userManager })
await server.initialize()
const as = server.engine.addressSpace, ns = as.getOwnNamespace()
const cap = as.findNode('ns=0;i=11193'); if (cap) cap.bindVariable({ get: () => new Variant({ dataType: DataType.Boolean, value: true }) }, true)
// Real historians compute Average/Minimum/Maximum/Count server-side; so does this one.
try { addAggregateSupport(as) } catch (e) { console.warn('aggregates unavailable:', e.message) }
const plant = ns.addFolder(as.rootFolder.objects, { browseName: 'Plant' })
let total = 0
for (const m of machines) {
  const f = ns.addFolder(plant, { browseName: m.name })
  const mk = (browseName, dataType, description, max) => {
    const v = ns.addVariable({ componentOf: f, browseName, nodeId: `s=${m.name}.${browseName}`, dataType, description, historizing: true, minimumSamplingInterval: 1000 })
    as.installHistoricalDataNode(v, { maxOnlineValues: max })
    return v
  }
  ns.addVariable({ componentOf: f, browseName: 'IdealCycleTime', nodeId: `s=${m.name}.IdealCycleTime`, dataType: 'Double', description: 'Ideal cycle time (s/part)', value: { dataType: DataType.Double, value: m.ideal } })
  const S = series[m.name]
  const n = {
    count: mk('PartCount', 'UInt32', 'Parts produced, cumulative (resets on PLC restart)', 50_000),
    scrap: mk('ScrapCount', 'UInt32', 'Scrapped parts, cumulative', 50_000),
    state: mk('State', 'String', 'Machine state: RUNNING / IDLE / DOWN / PLANNED_STOP', 50_000),
    reason: mk('DownReason', 'String', 'Reason for the current stop (empty when running)', 50_000),
    kwh: mk('Energy_kWh', 'Double', 'Energy meter, cumulative kWh', 50_000),
  }
  // Counters/meter read 0 at the start of the window (a real counter always has a value before it).
  n.count.setValueFromSource({ dataType: DataType.UInt32, value: 0 }, StatusCodes.Good, new Date(S.minutes[0].t))
  n.scrap.setValueFromSource({ dataType: DataType.UInt32, value: 0 }, StatusCodes.Good, new Date(S.minutes[0].t))
  n.kwh.setValueFromSource({ dataType: DataType.Double, value: 0 }, StatusCodes.Good, new Date(S.minutes[0].t))
  let prevState = null, prevReason = null
  for (const p of S.minutes) {
    const at = new Date(p.t), end = new Date(p.t + 60_000)
    n.count.setValueFromSource({ dataType: DataType.UInt32, value: p.count }, p.countQuality === 'Bad' ? StatusCodes.BadCommunicationError : StatusCodes.Good, end)
    n.scrap.setValueFromSource({ dataType: DataType.UInt32, value: p.scrap }, StatusCodes.Good, end)
    n.kwh.setValueFromSource({ dataType: DataType.Double, value: p.kwh }, StatusCodes.Good, end)
    if (p.state !== prevState) { n.state.setValueFromSource({ dataType: DataType.String, value: p.state }, StatusCodes.Good, at); prevState = p.state; total++ }
    if (p.reason !== prevReason) { n.reason.setValueFromSource({ dataType: DataType.String, value: p.reason }, StatusCodes.Good, at); prevReason = p.reason; total++ }
    total += 3
  }
  if (m.name === 'VMC-89') {
    const temp = mk('SpindleTemp', 'Double', 'Spindle temperature (°C), 10-second samples', 300_000)
    for (const p of S.temp10s) temp.setValueFromSource({ dataType: DataType.Double, value: p.v }, StatusCodes.Good, new Date(p.t))
    const bore = mk('BoreDiameter', 'Double', 'Bore diameter Ø12 H7 (mm), in-process gauge sample every 30 min; spec 12.000–12.018', 5_000)
    for (const p of S.bore) bore.setValueFromSource({ dataType: DataType.Double, value: p.v }, StatusCodes.Good, new Date(p.t))
    total += S.temp10s.length + S.bore.length
  }
}
await server.start()
console.log('Month sim at', server.getEndpointUrl(), 'history values:', total)
