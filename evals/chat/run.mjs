// Chat release gate: asks every case through the real /api/chat (as an admin session minted in-process),
// scores the answers (score.mjs) and writes results.json + report.md. Exit code 1 when the gate fails.
// Runs INSIDE the mosaic container:
//   docker exec -w /app mosaic node /data/evals/run.mjs <uid> <email> <cases.json> <out-dir> [--smoke] [--baseline <file>] [--only id,id]
// Smoke set: cases marked smoke:true (about 4 per suite, ~2 min). Full set nightly or before a release.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { scoreCase, summarise, reportMarkdown } from './score.mjs'
const require = createRequire('/app/package.json')
const { SignJWT } = require('jose')

const args = process.argv.slice(2)
const [uid, email, casesFile, outDir] = args
const flag = n => args.includes(n)
const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined }
if (!uid || !email || !casesFile || !outDir) { console.error('usage: run.mjs <uid> <email> <cases.json> <out-dir> [--smoke] [--baseline f] [--only a,b]'); process.exit(2) }

const secret = process.env.AUTH_SECRET || fs.readFileSync(path.join(os.homedir(), '.mosaic', 'secret.key'), 'utf8').trim()
const key = new TextEncoder().encode(secret.padEnd(32, secret).slice(0, 64))
const tok = await new SignJWT({ id: uid, email, name: 'Release gate', role: 'admin' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('3h').setIssuedAt().sign(key)
const BASE = `http://127.0.0.1:${process.env.PORT || 3001}`

async function chat(question, timeoutMs) {
  const t0 = Date.now()
  const r = await fetch(BASE + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `claude_session=${tok}` },
    body: JSON.stringify({ messages: [{ role: 'user', content: question }], followups: false }), signal: AbortSignal.timeout(timeoutMs) })
  const tools = [], open = new Map(); let answer = '', error = null, clarify = null
  const dec = new TextDecoder(); let buf = ''
  try {
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true })
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 2)
        if (!line.startsWith('data:')) continue
        let e; try { e = JSON.parse(line.slice(5)) } catch { continue }
        if (e.type === 'tool_start') { const x = { name: e.name, tool: e.input?.tool_name, t: (Date.now() - t0) / 1000 }; tools.push(x); open.set(e.id, x) }
        else if (e.type === 'tool_result') { const x = open.get(e.id); if (x) { x.result = JSON.stringify(e.result).slice(0, 2000); x.done = (Date.now() - t0) / 1000 } }
        else if (e.type === 'text') answer += e.text
        else if (e.type === 'error' || e.type === 'turn_failed') error = e
        else if (e.type === 'clarify') clarify = e.question
      }
    }
  } catch (e) { error = { message: String(e.message || e) } }
  return { status: r.status, seconds: Math.round((Date.now() - t0) / 100) / 10, answer: clarify ? `[asked: ${clarify}] ${answer}` : answer, tools, error }
}

const suite = JSON.parse(fs.readFileSync(casesFile, 'utf8'))
const only = opt('--only')?.split(',')
let cases = suite.cases.filter(c => (!flag('--smoke') || c.smoke) && (!only || only.includes(c.id)))
fs.mkdirSync(outDir, { recursive: true })
const results = [], runs = {}
for (const c of cases) {
  const run = await chat(c.question, (c.max_seconds || 150) * 1000 + 60000)
  runs[c.id] = run
  const s = scoreCase(c, run)
  results.push(s)
  console.log(`${s.pass ? 'PASS' : 'FAIL'} ${c.id} ${run.seconds}s ${s.reasons.join('; ')}`)
}
const baseline = opt('--baseline') && fs.existsSync(opt('--baseline')) ? JSON.parse(fs.readFileSync(opt('--baseline'), 'utf8')) : null
const summary = summarise(results, baseline)
const title = `Chat release gate: ${suite.suite}${flag('--smoke') ? ' (smoke)' : ''}, ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`
fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify({ suite: suite.suite, summary, results, runs, passed: results.filter(r => r.pass).map(r => r.id), score: summary.score }, null, 1))
fs.writeFileSync(path.join(outDir, 'report.md'), reportMarkdown(title, summary, results))
console.log(JSON.stringify({ gate: summary.gate, score: summary.score, passed: summary.passed, n: summary.n, median_s: summary.median_s, regressed: summary.regressed }))
process.exit(summary.gate === 'pass' ? 0 : 1)
