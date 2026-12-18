// Writes the same simulated shift as plant-sim.mjs (same seed → same truth.json) as InfluxDB line protocol:
//   node influx-shift.mjs && influxdb3 create database plant && influxdb3 write --database plant --file shift.lp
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

fs.writeFileSync('truth.json', JSON.stringify({ machines: truth }, null, 1))
const L = []
const esc = (s) => String(s).replace(/"/g, '\\"')
for (const m of machines) {
  const ns = (ms) => `${ms}000000`
  L.push(`counters,tag=${m.name}.PartCount value=0i ${ns(SHIFT_START)}`, `counters,tag=${m.name}.ScrapCount value=0i ${ns(SHIFT_START)}`)
  for (const p of series[m.name]) {
    L.push(`counters,tag=${m.name}.PartCount value=${p.count}i ${ns(p.ts + MIN)}`)
    L.push(`counters,tag=${m.name}.ScrapCount value=${p.scrap}i ${ns(p.ts + MIN)}`)
    L.push(`states,tag=${m.name}.State value="${esc(p.state)}" ${ns(p.ts)}`)
    L.push(`states,tag=${m.name}.DownReason value="${esc(p.reason)}" ${ns(p.ts)}`)
    L.push(`analog,tag=${m.name}.Temperature value=${p.temp.toFixed(3)},quality="${p.quality}" ${ns(p.ts)}`)
  }
}
fs.writeFileSync('shift.lp', L.join('\n') + '\n')
console.log('lines', L.length)
