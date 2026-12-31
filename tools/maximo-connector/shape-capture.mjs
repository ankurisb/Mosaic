// shape-capture.mjs : record the SHAPE of a real Maximo's records (field names and value kinds, never values),
// to compare with the simulator (lib/maximo-shape.test.ts reads lib/test-fixtures/maximo-real-shape.json).
// Run inside the Maximo connector container, which already holds the address and key:
//   docker exec <mcp-maximo-…> node shape-capture.mjs > maximo-real-shape.json
// Reads at most 20 records per object, read-only. Prints nothing secret: no key, no values.
import https from 'node:https'
import http from 'node:http'
import { OS, CHILD_SELECT } from './maximo-core.mjs'
import { shapeOf } from './shape.mjs'

const ROOT = new URL(process.env.MAXIMO_URL || '')
const API = process.env.MAXIMO_API_PATH || '/api'
const KEY = process.env.MAXIMO_APIKEY || ''
if (!ROOT.host || !KEY) { console.error('needs MAXIMO_URL and MAXIMO_APIKEY in the environment'); process.exit(2) }
// Certificates are always verified (the key is never sent to an unverified server); a private CA can be given.
// A self-signed certificate confirmed only by its fingerprint is not supported here: capture from a server
// with a CA-signed certificate, or pass that CA in MAXIMO_CA_PEM.
const pem = t => String(t).replace(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/g, (_m, kind, body) =>
  `-----BEGIN ${kind}-----\n${body.replace(/\s+/g, '').match(/.{1,64}/g).join('\n')}\n-----END ${kind}-----\n`)
const tlsOpts = process.env.MAXIMO_CA_PEM ? { ca: pem(process.env.MAXIMO_CA_PEM) } : {}

function get(os, select) {
  const u = new URL(`${ROOT.pathname.replace(/\/+$/, '')}${API}/os/${os}`, ROOT.origin)
  u.searchParams.set('oslc.select', select); u.searchParams.set('oslc.pageSize', '20'); u.searchParams.set('lean', '1')
  const lib = u.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method: 'GET', headers: { apikey: KEY, Accept: 'application/json' }, timeout: 60000, ...tlsOpts }, res => {
      let b = ''; res.on('data', c => { b += c }); res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} ${b.slice(0, 160)}`))
        try { resolve(JSON.parse(b)) } catch { reject(new Error('not JSON')) }
      })
    })
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout'))); req.end()
  })
}
const out = {}, notes = {}
for (const [name, o] of Object.entries(OS)) {
  const sel = `*${CHILD_SELECT[name] || ''}`
  try { out[name] = shapeOf((await get(o.os, sel)).member) }
  catch (e) {
    try { out[name] = shapeOf((await get(o.os, '*')).member); notes[name] = `children refused: ${String(e.message).slice(0, 120)}` }
    catch (e2) { notes[name] = String(e2.message).slice(0, 160) }
  }
}
process.stdout.write(JSON.stringify({ ...out, _notes: notes, _captured: new Date().toISOString().slice(0, 10) }, null, 1) + '\n')
