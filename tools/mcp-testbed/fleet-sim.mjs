// fleet-sim.mjs — OPC UA server for fleet-scale tests: 1,000 machines (4 sites × 5 lines × 50) under
// Objects/Fleet/<Site>/<Line>/<Machine>, one historized SpindleTemp each, 7 days at 10-minute samples
// (~1.0 M history values; aggregates served by node-opcua-aggregates). Writes fleet-truth.json.
// Planted: 7 machines whose temperature climbs ~2.5 °C/day; 3 machines with no history at all; the rest
// flat with noise and a small fleet-wide drift (+0.2 °C/day, which must NOT be flagged).
import { OPCUAServer, Variant, DataType, StatusCodes } from 'node-opcua'
import { addAggregateSupport } from 'node-opcua-aggregates'
import fs from 'node:fs'

const SITES = ['Pune', 'Chennai', 'Gurugram', 'Sanand'], LINES = 5, PER = 50
const T_END = Date.parse(process.env.T_END || '2026-12-20T00:00:00Z'), DAYS = 7, STEP = 600_000
const T0 = T_END - DAYS * 86_400_000
let seed = 42
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
const names = []
for (const s of SITES) for (let l = 1; l <= LINES; l++) for (let m = 1; m <= PER; m++) names.push({ site: s, line: `L${l}`, name: `${s.slice(0, 3).toUpperCase()}-L${l}-M${String(m).padStart(2, '0')}` })
const pick = (k) => { const out = new Set(); while (out.size < k) out.add(names[Math.floor(rnd() * names.length)].name); return [...out] }
const RISING = pick(7), NODATA = pick(3).filter(n => !RISING.includes(n))
fs.writeFileSync(new URL('./fleet-truth.json', import.meta.url), JSON.stringify({ window: { from: new Date(T0).toISOString(), to: new Date(T_END).toISOString() }, machines: names.length, rising: RISING, no_data: NODATA, rising_slope_c_per_day: 2.5, fleet_drift_c_per_day: 0.2 }, null, 1))

const server = new OPCUAServer({ port: Number(process.env.PORT || 4840), resourcePath: '/UA/Fleet', buildInfo: { productName: 'MosaicFleetSim' }, allowAnonymous: true, maxConnectionsPerEndpoint: 50 })
await server.initialize()
const as = server.engine.addressSpace, ns = as.getOwnNamespace()
const cap = as.findNode('ns=0;i=11193'); if (cap) cap.bindVariable({ get: () => new Variant({ dataType: DataType.Boolean, value: true }) }, true)
try { addAggregateSupport(as) } catch (e) { console.warn('aggregates unavailable:', e.message) }
const fleet = ns.addFolder(as.rootFolder.objects, { browseName: 'Fleet' })
const folders = new Map()
const folder = (parent, key, name) => { if (!folders.has(key)) folders.set(key, ns.addFolder(parent, { browseName: name })); return folders.get(key) }
let total = 0
for (const n of names) {
  const site = folder(fleet, n.site, n.site), line = folder(site, `${n.site}/${n.line}`, n.line)
  const mf = ns.addFolder(line, { browseName: n.name })
  const v = ns.addVariable({ componentOf: mf, browseName: 'SpindleTemp', nodeId: `s=${n.name}.SpindleTemp`, dataType: 'Double', description: 'Spindle temperature (°C), 10-minute samples', historizing: true, minimumSamplingInterval: 1000 })
  as.installHistoricalDataNode(v, { maxOnlineValues: 2_000 })
  if (NODATA.includes(n.name)) continue
  const base = 52 + rnd() * 8, rising = RISING.includes(n.name)
  for (let t = T0; t < T_END; t += STEP) {
    const d = (t - T0) / 86_400_000
    const val = base + 0.2 * d + (rising ? 2.5 * d : 0) + (rnd() - 0.5) * 1.2
    v.setValueFromSource({ dataType: DataType.Double, value: Math.round(val * 100) / 100 }, StatusCodes.Good, new Date(t))
    total++
  }
}
await server.start()
console.log('Fleet sim at', server.getEndpointUrl(), 'machines', names.length, 'history values', total, 'rising', RISING.join(','), 'no data', NODATA.join(','))
