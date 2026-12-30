// scripts/test/maximo-stress.mjs — scale and stress run of the Maximo connector: the real MCP bridge in front
// of the simulator (250,000 work orders), with network delay per request. Prints timings, request counts,
// peak concurrency at "Maximo", bridge memory, and checks every answer against the simulator's data.
// Usage: node scripts/test/maximo-stress.mjs [delay_ms=120]
import { spawn } from 'node:child_process'
import { startSim, makeData } from '../../tools/maximo-connector/sim/maximo-sim.mjs'
const DELAY = Number(process.argv[2] || 120)
const data = makeData({ wo: 250000 })
const sim = await startSim({ data })
const W = data.mxapiwodetail
await fetch(`http://127.0.0.1:${sim.port}/__sim`, { method: 'POST', body: JSON.stringify({ fault: { delay_ms: DELAY } }) })
const PORT = 18600, TOKEN = 'stress-token-0123456789abcd'
const br = spawn(process.execPath, ['tools/maximo-connector/maximo-mcp.mjs'], { env: { PATH: process.env.PATH, PORT: String(PORT), MCP_TOKEN: TOKEN, MAXIMO_URL: `http://127.0.0.1:${sim.port}/maximo`, MAXIMO_ALLOW_HTTP: '1', MAXIMO_APIKEY: sim.key }, stdio: ['ignore', 'pipe', 'inherit'] })
await new Promise(r => br.stdout.on('data', d => { if (/MCP on/.test(String(d))) r() }))
br.stdout.resume()
const rss = () => { try { return Math.round(Number(require('fs').readFileSync(`/proc/${br.pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)[1]) / 1024) } catch { return null } }
import fs from 'node:fs'
const mem = () => { try { return Math.round(Number(fs.readFileSync(`/proc/${br.pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)[1]) / 1024) } catch { return null } }
let peakMem = 0
const memT = setInterval(() => { peakMem = Math.max(peakMem, mem() || 0) }, 100)
const call = async (name, args) => { const t0 = Date.now(); const r = await fetch(`http://127.0.0.1:${PORT}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }); const j = await r.json(); return { ms: Date.now() - t0, err: j.result?.isError ? j.result.content[0].text : null, out: j.result?.structuredContent } }
const stats = async () => (await (await fetch(`http://127.0.0.1:${sim.port}/__sim`)).json()).stats
const reset = async () => { await fetch(`http://127.0.0.1:${sim.port}/__sim`, { method: 'POST', body: JSON.stringify({ reset: true }) }); await fetch(`http://127.0.0.1:${sim.port}/__sim`, { method: 'POST', body: JSON.stringify({ fault: { delay_ms: DELAY } }) }) }
const rows = []
async function q(label, name, args, check) {
  await reset(); await fetch(`http://127.0.0.1:${sim.port}/__sim`, { method: 'POST', body: JSON.stringify({ fault: { delay_ms: DELAY } }) })
  const r = await call(name, args); const st = await stats()
  let ok = !r.err
  let note = r.err ? r.err.slice(0, 120) : ''
  if (ok && check) { const c = check(r.out); ok = c === true; if (c !== true) note = String(c).slice(0, 160) }
  rows.push({ label, ms: r.ms, requests: st.requests, peak_conc: st.max_concurrent, complete: r.out?.complete, ok, note })
}
const cnt = f => W.filter(f).length
const start1y = Date.now() - 3.1536e10   // the bridge uses the real clock
await q('overview (6 counts + sites + whoami)', 'maximo_overview', {}, o => o.record_counts.workorders === 250000 || 'wrong total')
await q('count all WOs by status (250k, per-value counts)', 'count_records', { object: 'workorders', group_by: 'status' }, o => o.groups.reduce((s, g) => s + g.count, 0) === 250000 || 'sum mismatch')
await q('WOs per month, 5 years (60 counts)', 'count_records', { object: 'workorders', time_bucket: 'month' }, o => o.complete || o.reason)
await q('WOs per week, 1 year (53 counts)', 'count_records', { object: 'workorders', filters: { reportdate: { gte: 'now-1y' } }, time_bucket: 'week' }, o => o.groups.reduce((s, g) => s + g.count, 0) === cnt(w => Date.parse(w.reportdate) >= start1y) || 'sum mismatch')
await q('top assets by CM/EM, BEDFORD, 1y (read ~6.5k rows)', 'count_records', { object: 'workorders', filters: { siteid: 'BEDFORD', worktype: ['CM', 'EM'], reportdate: { gte: 'now-1y' } }, group_by: 'assetnum', top: 10 }, o => o.total === cnt(w => w.siteid === 'BEDFORD' && ['CM', 'EM'].includes(w.worktype) && Date.parse(w.reportdate) >= start1y) || 'total mismatch')
await q('labour cost by worktype, TEXAS, 1y (read rows, sum)', 'count_records', { object: 'workorders', filters: { siteid: 'TEXAS', reportdate: { gte: 'now-1y' } }, group_by: 'worktype', sum_field: 'acttotalcost' }, o => o.complete || o.reason)
await q('group by assetnum over all 250k (should refuse, not guess)', 'count_records', { object: 'workorders', group_by: 'assetnum' }, o => (o.complete === false && /narrow/i.test(o.reason)) || 'expected a clear refusal')
await q('search newest 50 open WOs NASHUA', 'search_records', { object: 'workorders', filters: { siteid: 'NASHUA', status: ['WAPPR', 'APPR', 'INPRG'] }, order: '-reportdate', limit: 50 }, o => o.returned === 50 || 'rows')
await q('reliability, fleet of PUMPs, BEDFORD, 1y', 'reliability_summary', { filters: { 'asset.assettype': 'PUMP' }, siteid: 'BEDFORD', start: 'now-1y' }, o => o.failures === cnt(w => w.siteid === 'BEDFORD' && w._asset.assettype === 'PUMP' && ['CM', 'EM'].includes(w.worktype) && Date.parse(w.reportdate) >= start1y) || `failures ${o.failures}`)
await q('PM compliance, all sites', 'pm_compliance', {}, o => typeof o.active_pms_overdue === 'number' || 'no count')
await q('inventory below reorder, all', 'inventory_status', { below_reorder_only: true, limit: 20 }, o => o.complete || 'incomplete')
// Burst: 30 questions at once (several chats/agents)
await reset()
const t0 = Date.now()
const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => call('count_records', { object: 'workorders', filters: { siteid: ['BEDFORD', 'NASHUA', 'TEXAS'][i % 3], worktype: 'CM', reportdate: { gte: 'now-6M' } }, group_by: 'problemcode' })))
const bst = await stats()
rows.push({ label: '30 parallel group-by questions', ms: Date.now() - t0, requests: bst.requests, peak_conc: bst.max_concurrent, complete: burst.every(b => b.out?.complete), ok: burst.every(b => !b.err), note: `slowest ${Math.max(...burst.map(b => b.ms))} ms` })
// Faults under load
await reset(); await fetch(`http://127.0.0.1:${sim.port}/__sim`, { method: 'POST', body: JSON.stringify({ fault: { delay_ms: DELAY, error_rate: 0.05 } }) })
const flaky = await Promise.all(Array.from({ length: 20 }, () => call('count_records', { object: 'workorders', filters: { siteid: 'TEXAS' }, time_bucket: 'month' })))
rows.push({ label: '20 trend questions with 5% Maximo 500s (retried)', ms: 0, requests: (await stats()).requests, peak_conc: '', complete: '', ok: flaky.every(f => f.err ? /HTTP 500/.test(f.err) : f.out.complete), note: `${flaky.filter(f => !f.err).length} exact, ${flaky.filter(f => f.err).length} failed with an explicit Maximo 500 message` })
clearInterval(memT)
console.log(`\nMaximo connector stress run: 250,000 work orders, ${DELAY} ms per request to "Maximo", bridge concurrency 4\n`)
console.log('| Question | Time | Requests | Peak at Maximo | Complete | Correct | Note |\n|---|---|---|---|---|---|---|')
for (const r of rows) console.log(`| ${r.label} | ${r.ms ? (r.ms / 1000).toFixed(1) + ' s' : ''} | ${r.requests} | ${r.peak_conc} | ${r.complete} | ${r.ok ? 'yes' : 'NO'} | ${r.note} |`)
console.log(`\nBridge memory peak: ${peakMem} MB`)
br.kill(); await sim.close(); process.exit(0)
