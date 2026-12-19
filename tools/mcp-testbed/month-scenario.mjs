// month-scenario.mjs — 30 days, 3 machines, with problems planted at known times and the exact answers.
// Window: 2026-11-18 00:00 → 2026-12-18 00:00 UTC. Shifts (UTC): A 06–14, B 14–22, C 22–06.
//
// Planted facts (what a good analysis should find):
//  • VMC-89 spindle thermal drift 3–9 Dec: spindle temperature climbs ~55 → ~78 °C, cycles slow up to
//    20 %, scrap rises to ~9 %, bore diameter drifts up (Cpk falls). Fixed by "Spindle bearing
//    replacement" 10 Dec 08:00–12:00; normal afterwards.
//  • PRESS-77 night shift (C) loses time to "Material shortage" at 22:00 most nights → worst shift.
//  • Sundays 06:00–14:00: planned stop on all machines (not a loss).
//  • PRESS-77 part counter resets to 0 at 2026-11-23 03:17 (PLC restart) — must not read as negative output.
//  • PRESS-77 PartCount tag is Bad quality 2026-11-28 10:00–13:00 (comms outage; production continued).
//
// Exports generate() → { machines, series, truth }.

export const START = Date.parse('2026-11-18T00:00:00Z')
export const DAYS = 30
const MIN = 60_000, DAY = 86_400_000

export function generate() {
  let seed = 7
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const machines = [
    { name: 'PRESS-77', ideal: 6, kwRun: 22, failures: ['Hydraulic fault', 'Die crack'], other: ['Die change'], failRate: 0.0016, changeRate: 0.004 },
    { name: 'VMC-89', ideal: 45, kwRun: 15, failures: ['Tool breakage', 'Spindle overheat'], other: ['Waiting for QC'], failRate: 0.0012, changeRate: 0.003 },
    { name: 'LATHE-12', ideal: 30, kwRun: 11, failures: ['Chuck jam', 'Coolant pump trip'], other: ['Setup change'], failRate: 0.001, changeRate: 0.0035 },
  ]
  const shiftOf = (t) => { const h = new Date(t).getUTCHours(); return h >= 6 && h < 14 ? 'A' : h >= 14 && h < 22 ? 'B' : 'C' }
  const isSundayStop = (t) => { const d = new Date(t); return d.getUTCDay() === 0 && d.getUTCHours() >= 6 && d.getUTCHours() < 14 }
  const series = {}, truth = { window: { from: new Date(START).toISOString(), to: new Date(START + DAYS * DAY).toISOString() }, shifts_utc: { A: '06-14', B: '14-22', C: '22-06' }, machines: {} }

  for (const m of machines) {
    const S = series[m.name] = { minutes: [], temp10s: [], bore: [] }
    let state = 'RUNNING', reason = '', left = 30, count = 0, scrap = 0, kwh = 0, carry = 0
    const T = { daily: {}, byShift: { A: acc(), B: acc(), C: acc() }, month: acc(), failures: 0, failure_min: 0, downtime_by_reason: {}, cpk_weekly: [], temp_daily: {} }
    truth.machines[m.name] = T
    for (let i = 0; i < DAYS * 1440; i++) {
      const t = START + i * MIN
      const day = Math.floor(i / 1440), dkey = new Date(t).toISOString().slice(0, 10)
      const drift = m.name === 'VMC-89' ? Math.max(0, Math.min(1, (t - Date.parse('2026-12-03T00:00:00Z')) / (7 * DAY))) * (t < Date.parse('2026-12-10T08:00:00Z') ? 1 : 0) : 0
      const maint = m.name === 'VMC-89' && t >= Date.parse('2026-12-10T08:00:00Z') && t < Date.parse('2026-12-10T12:00:00Z')
      const nightShort = m.name === 'PRESS-77' && new Date(t).getUTCHours() === 22 && new Date(t).getUTCMinutes() === 0 && rnd() < 0.7
      if (isSundayStop(t)) { state = 'PLANNED_STOP'; reason = 'Planned stop'; left = 0 }
      else if (maint) { state = 'DOWN'; reason = 'Spindle bearing replacement'; left = 0 }
      else if (state === 'PLANNED_STOP' || (reason === 'Spindle bearing replacement')) { state = 'RUNNING'; reason = ''; left = 20 }
      if (nightShort && state === 'RUNNING') { state = 'DOWN'; reason = 'Material shortage'; left = 10 + Math.floor(rnd() * 31) }
      if (left <= 0 && state !== 'PLANNED_STOP' && !maint) {
        if (state !== 'RUNNING') { state = 'RUNNING'; reason = ''; left = 20 + Math.floor(rnd() * 60) }
      }
      if (state === 'RUNNING' && !isSundayStop(t) && !maint) {
        const r = rnd()
        const fr = m.failRate * (1 + 3 * drift)
        if (r < fr) { state = 'DOWN'; reason = m.failures[Math.floor(rnd() * m.failures.length)]; left = 8 + Math.floor(rnd() * 50); T.failures++ }
        else if (r < fr + m.changeRate) { state = 'DOWN'; reason = m.other[0]; left = 10 + Math.floor(rnd() * 25) }
        else if (r < fr + m.changeRate + 0.004) { state = 'IDLE'; reason = ''; left = 3 + Math.floor(rnd() * 10) }
      }
      left--
      // production in this minute
      let made = 0, bad = 0
      if (state === 'RUNNING') {
        const speed = (0.86 + rnd() * 0.1) / (1 + 0.2 * drift)
        carry += (60 / m.ideal) * speed
        made = Math.floor(carry); carry -= made
        const pBad = m.name === 'VMC-89' ? 0.02 + 0.07 * drift : 0.012
        for (let k = 0; k < made; k++) if (rnd() < pBad) bad++
      }
      if (m.name === 'PRESS-77' && t === Date.parse('2026-11-23T03:17:00Z')) count = 0   // PLC restart
      count += made; scrap += bad
      const kw = state === 'RUNNING' ? m.kwRun : state === 'IDLE' ? m.kwRun * 0.3 : m.kwRun * 0.05
      kwh += kw / 60
      const outage = m.name === 'PRESS-77' && t >= Date.parse('2026-11-28T10:00:00Z') && t < Date.parse('2026-11-28T13:00:00Z')
      S.minutes.push({ t, state, reason, count, scrap, kwh: +kwh.toFixed(3), countQuality: outage ? 'Bad' : 'Good' })
      // truth accumulation
      const cls = state === 'RUNNING' ? 'run' : state === 'IDLE' ? 'idle' : state === 'PLANNED_STOP' ? 'planned' : 'down'
      for (const a of [T.month, T.byShift[shiftOf(t)], (T.daily[dkey] ||= acc())]) { a[cls]++; a.parts += made; a.scrap += bad; a.kwh += kw / 60 }
      if (cls === 'down') {
        T.downtime_by_reason[reason] = (T.downtime_by_reason[reason] || 0) + 1
        if (m.failures.includes(reason)) T.failure_min++
      }
      // 10-second spindle temperature for VMC-89; bore diameter sample every 30 min while running
      if (m.name === 'VMC-89') {
        for (let s = 0; s < 6; s++) {
          const base = 55 + (state === 'RUNNING' ? 3 : -2) + 23 * drift + (rnd() - 0.5) * 1.6
          S.temp10s.push({ t: t + s * 10_000, v: +base.toFixed(2) })
          const tk = dkey; (T.temp_daily[tk] ||= { sum: 0, n: 0, max: -1 }); T.temp_daily[tk].sum += base; T.temp_daily[tk].n++; T.temp_daily[tk].max = Math.max(T.temp_daily[tk].max, base)
        }
        if (i % 30 === 0 && state === 'RUNNING') {
          const z = Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd())
          const v = 12.009 + 0.006 * drift + z * (0.0022 + 0.0008 * drift)
          S.bore.push({ t, v: +v.toFixed(4) })
        }
      }
    }
    // finalise truth
    const fin = (a) => { const planned = a.run + a.down + a.idle; const A = planned ? a.run / planned : null, P = a.run ? (a.parts * m.ideal / 60) / a.run : null, Q = a.parts ? (a.parts - a.scrap) / a.parts : null
      return { run_min: a.run, down_min: a.down, idle_min: a.idle, planned_stop_min: a.planned, parts: a.parts, scrap: a.scrap, good: a.parts - a.scrap, kwh: +a.kwh.toFixed(1),
        availability: r4(A), performance: r4(P), quality: r4(Q), oee: A != null && P != null && Q != null ? r4(A * P * Q) : null, kwh_per_good_part: a.parts - a.scrap ? +(a.kwh / (a.parts - a.scrap)).toFixed(4) : null } }
    T.month = fin(T.month)
    for (const k of Object.keys(T.byShift)) T.byShift[k] = fin(T.byShift[k])
    for (const k of Object.keys(T.daily)) T.daily[k] = fin(T.daily[k])
    T.mtbf_min = T.failures ? +(T.month.run_min / T.failures).toFixed(1) : null
    T.mttr_min = T.failures ? +(T.failure_min / T.failures).toFixed(1) : null
    T.failure_reasons = m.failures
    for (const k of Object.keys(T.temp_daily)) { const d = T.temp_daily[k]; T.temp_daily[k] = { mean: +(d.sum / d.n).toFixed(2), max: +d.max.toFixed(2) } }
    if (m.name !== 'VMC-89') delete T.temp_daily
    if (m.name === 'VMC-89') {
      for (let w = 0; w < 5; w++) {
        const a = START + w * 7 * DAY, b = Math.min(START + (w + 1) * 7 * DAY, START + DAYS * DAY)
        const xs = S.bore.filter(p => p.t >= a && p.t < b).map(p => p.v)
        const mean = xs.reduce((x, y) => x + y, 0) / xs.length
        const sd = Math.sqrt(xs.reduce((x, y) => x + (y - mean) ** 2, 0) / (xs.length - 1))
        const cpk = Math.min(12.018 - mean, mean - 12.0) / (3 * sd)
        T.cpk_weekly.push({ from: new Date(a).toISOString().slice(0, 10), to: new Date(b - 1).toISOString().slice(0, 10), n: xs.length, mean: +mean.toFixed(5), sd: +sd.toFixed(5), cpk: +cpk.toFixed(3) })
      }
    } else delete T.cpk_weekly
  }
  truth.planted = {
    vmc89_drift: '2026-12-03 → 2026-12-09: spindle temperature rising ~55→~78 °C, cycle slowdown up to 20 %, scrap up to ~9 %, bore diameter mean +0.006 mm, Cpk falls',
    vmc89_fix: '2026-12-10 08:00–12:00 UTC: Spindle bearing replacement (down 240 min), normal afterwards',
    press77_night: 'Shift C (22–06 UTC): Material shortage at 22:00 on ~70 % of nights',
    sunday_planned_stop: 'Sundays 06–14 UTC, all machines, not a loss',
    press77_counter_reset: '2026-11-23 03:17 UTC PartCount restarts from 0',
    press77_tag_outage: '2026-11-28 10:00–13:00 UTC PartCount Bad quality (production continued)',
  }
  return { machines, series, truth }
}

function acc() { return { run: 0, down: 0, idle: 0, planned: 0, parts: 0, scrap: 0, kwh: 0 } }
function r4(x) { return x == null ? null : Math.round(x * 10000) / 10000 }
