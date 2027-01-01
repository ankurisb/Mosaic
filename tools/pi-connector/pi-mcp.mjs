// tools/pi-connector/pi-mcp.mjs — read-only MCP server for AVEVA PI System, through PI Web API.
//
// The logic is in pi-core.mjs; this file is the transport: MCP Streamable HTTP (JSON responses) on POST /mcp with a
// bearer token, and HTTPS GETs to PI Web API. There is no other HTTP method towards PI in this file: the connector
// cannot write to PI (PI Web API writes need POST/PUT/PATCH/DELETE).
//
// Configuration (Mosaic's MCP manager passes these; secrets are removed from the environment once read):
//   PI_URL                https://piwebapi.example.com/piwebapi   (PI Web API root, ending in /piwebapi)
//   PI_AUTH               basic (default) | bearer | oidc
//   PI_USER / PI_PASSWORD a read-only account (basic; DOMAIN\user or user@domain)                      (secret)
//   PI_TOKEN              a bearer token (bearer)                                                         (secret)
//   PI_OIDC_TOKEN_URL / PI_OIDC_CLIENT_ID / PI_OIDC_CLIENT_SECRET / PI_OIDC_SCOPE
//                         OAuth client-credentials against AVEVA Identity / your IdP (oidc)               (secret)
//   PI_DATA_SERVER        default PI Data Archive for tags given by name (optional when there is one)
//   PI_AF_DATABASE        default AF database path \\AFSERVER\Database (optional when there is one)
//   PI_CERT_SHA256        SHA-256 of the server certificate to pin (optional; recommended for private CAs)
//   PI_CA_PEM             CA or server certificate (PEM) to trust instead of the public CAs (optional)
//   PI_ALLOW_HTTP         1 to allow http:// (isolated networks only: credentials then cross the network in clear)
//   PI_TIMEOUT_MS         per request (default 60000) · PI_CONCURRENCY parallel requests to PI Web API (default 4)
//   MCP_TOKEN             bearer token Mosaic uses to call this server                                    (secret)
// Kerberos / NTLM (Windows integrated sign-in) are not used: PI Web API's Basic method over HTTPS, for a dedicated
// read-only account, is the supported way (the setup guide shows where to enable it). Node built-ins only.

import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import tls from 'node:tls'
import { makeTools, TOOLS, piError } from './pi-core.mjs'

const PORT = parseInt(process.env.PORT || '8813', 10)
const take = k => { const v = process.env[k]; delete process.env[k]; return v == null ? '' : String(v) }
const MCP_TOKEN = take('MCP_TOKEN').trim()
const AUTH = String(process.env.PI_AUTH || 'basic').trim().toLowerCase()
const USER = take('PI_USER').trim()
const PASS = take('PI_PASSWORD')                     // not trimmed: spaces can be part of a password
const TOKEN = take('PI_TOKEN').trim()
const OIDC = { url: take('PI_OIDC_TOKEN_URL').trim(), id: take('PI_OIDC_CLIENT_ID').trim(), secret: take('PI_OIDC_CLIENT_SECRET'), scope: take('PI_OIDC_SCOPE').trim() }
const CA_PEM = take('PI_CA_PEM').trim()
const PIN = take('PI_CERT_SHA256').replace(/[^0-9a-f]/gi, '').toUpperCase()
const ROOT = new URL((process.env.PI_URL || '').trim().replace(/\/+$/, '') || 'https://pi.invalid/piwebapi')
const PLAIN = ROOT.protocol === 'http:'
const TIMEOUT_MS = Math.min(Math.max(parseInt(process.env.PI_TIMEOUT_MS || '', 10) || 60000, 1000), 600000)
const CONC = Math.max(1, Math.min(16, parseInt(process.env.PI_CONCURRENCY || '4', 10)))
if (MCP_TOKEN.length < 16) { console.error('pi-mcp: MCP token missing or too short'); process.exit(1) }
if (!['basic', 'bearer', 'oidc'].includes(AUTH)) { console.error('pi-mcp: PI_AUTH must be basic, bearer or oidc'); process.exit(1) }
if (AUTH === 'basic' && (!USER || !PASS)) { console.error('pi-mcp: PI_USER and PI_PASSWORD are required for basic sign-in'); process.exit(1) }
if (AUTH === 'bearer' && !TOKEN) { console.error('pi-mcp: PI_TOKEN is required for bearer sign-in'); process.exit(1) }
if (AUTH === 'oidc' && (!OIDC.url || !OIDC.id || !OIDC.secret)) { console.error('pi-mcp: PI_OIDC_TOKEN_URL, PI_OIDC_CLIENT_ID and PI_OIDC_CLIENT_SECRET are required for oidc sign-in'); process.exit(1) }
if (PLAIN && process.env.PI_ALLOW_HTTP !== '1') { console.error('pi-mcp: PI_URL is http:// — set PI_ALLOW_HTTP=1 to accept an unencrypted connection on an isolated network'); process.exit(1) }

const pem = t => String(t).replace(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/g, (_m, kind, body) =>
  `-----BEGIN ${kind}-----\n${body.replace(/\s+/g, '').match(/.{1,64}/g).join('\n')}\n-----END ${kind}-----\n`)

// ---- sign-in ----------------------------------------------------------------------------------
let oidcToken = null   // { value, exp }
async function bearer() {
  if (AUTH === 'bearer') return TOKEN
  if (oidcToken && oidcToken.exp > Date.now() + 60000) return oidcToken.value
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: OIDC.id, client_secret: OIDC.secret, ...(OIDC.scope ? { scope: OIDC.scope } : {}) }).toString()
  const j = await new Promise((resolve, reject) => {
    const u = new URL(OIDC.url)
    if (u.protocol !== 'https:' && process.env.PI_ALLOW_HTTP !== '1') return reject(new Error('the OIDC token address must be https://'))
    const req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', timeout: 20000, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), Accept: 'application/json' } }, res => {
      let b = ''; res.on('data', c => { b += c }); res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`the identity provider refused the client credentials (HTTP ${res.statusCode}): ${b.replace(/\s+/g, ' ').slice(0, 200)}`))
        try { resolve(JSON.parse(b)) } catch { reject(new Error('the identity provider did not answer with JSON')) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('no answer from the identity provider within 20 s')))
    req.on('error', reject); req.end(body)
  })
  if (!j.access_token) throw new Error('the identity provider answered without an access_token')
  oidcToken = { value: j.access_token, exp: Date.now() + (Number(j.expires_in) || 300) * 1000 }
  return oidcToken.value
}
async function authHeader() {
  if (AUTH === 'basic') return { Authorization: `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}` }
  return { Authorization: `Bearer ${await bearer()}` }
}

// ---- trust ------------------------------------------------------------------------------------
// With a pinned fingerprint the TLS session is opened first and the certificate compared with the pin; only then is
// the request carrying the credentials written to that socket. Without a pin: normal verification (public CAs or
// the given CA PEM).
const agent = PLAIN ? new http.Agent({ keepAlive: true, maxSockets: CONC }) : PIN ? null : new https.Agent({ keepAlive: true, maxSockets: CONC, ...(CA_PEM ? { ca: pem(CA_PEM) } : {}) })
function pinnedSocket(timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: ROOT.hostname, port: Number(ROOT.port || 443), servername: /^[\d.]+$|:/.test(ROOT.hostname) ? undefined : ROOT.hostname, rejectUnauthorized: false, ...(CA_PEM ? { ca: pem(CA_PEM) } : {}) })
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`no TLS answer within ${timeoutMs / 1000}s`)) }, timeoutMs)
    sock.once('error', e => { clearTimeout(timer); reject(e) })
    sock.once('secureConnect', () => {
      clearTimeout(timer)
      const raw = sock.getPeerCertificate()?.raw
      const fp = raw ? crypto.createHash('sha256').update(raw).digest('hex').toUpperCase() : ''
      if (fp !== PIN) { sock.destroy(); return reject(new Error(`PI Web API's certificate has CHANGED: it now presents SHA-256 ${(fp.match(/../g) || []).join(':') || 'none'}, not the confirmed one. The credentials were not sent. If the certificate was renewed on purpose, confirm the new one in Mosaic (Settings → MCP servers → Edit).`)) }
      if (CA_PEM && !sock.authorized) { sock.destroy(); return reject(new Error(`PI Web API's certificate is not signed by the configured CA: ${sock.authorizationError}`)) }
      resolve(sock)
    })
  })
}

// ---- requests ---------------------------------------------------------------------------------
let active = 0; const waiting = []
const slot = () => active < CONC ? (active++, Promise.resolve()) : new Promise(r => waiting.push(r)).then(() => { active++ })
const free = () => { active--; const n = waiting.shift(); if (n) n() }
const TRANSIENT = /HTTP 50[0234]\b|could not reach the PI Data Archive|ECONNRESET|socket hang up|EPIPE|ECONNREFUSED|other side closed/
async function get(rel, params = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await getOnce(rel, params) }
    catch (e) {
      if (e.status === 401 && AUTH === 'oidc' && attempt === 0) { oidcToken = null; continue }   // token revoked or expired early
      if (attempt >= 2 || !TRANSIENT.test(e.message) || /CHANGED|not signed|no answer within/.test(e.message)) throw attempt ? new Error(`${e.message} (after ${attempt + 1} attempts)`) : e
      console.log(JSON.stringify({ retry: rel.split('?')[0], attempt: attempt + 1, error: e.message.slice(0, 120) }))
      await new Promise(r => setTimeout(r, 300 * 3 ** attempt))
    }
  }
}
async function getOnce(rel, params = {}) {
  const u = new URL(`${ROOT.pathname.replace(/\/+$/, '')}/${rel.replace(/^\/+/, '')}`, ROOT.origin)
  for (const [k, v] of Object.entries(params)) {
    if (v == null || v === '') continue
    for (const x of Array.isArray(v) ? v : [v]) u.searchParams.append(k, String(x))
  }
  if (u.origin !== ROOT.origin) throw new Error('refused: request outside the PI Web API server')
  const auth = await authHeader()
  await slot()
  try {
    return await new Promise((resolve, reject) => {
      const t0 = Date.now()
      const sockP = PIN && !PLAIN ? pinnedSocket(Math.min(TIMEOUT_MS, 30000)) : Promise.resolve(null)
      sockP.then(sock => {
        const headers = { ...auth, Accept: 'application/json', 'X-Requested-With': 'mosaic' }
        const opts = sock ? { method: 'GET', createConnection: () => sock, headers: { ...headers, Host: ROOT.host, Connection: 'close' } } : { method: 'GET', agent, headers }
        const onRes = res => {
          const chunks = []; let size = 0
          res.on('data', c => { size += c.length; if (size > 128 * 1024 * 1024) { req.destroy(new Error('PI Web API answer larger than 128 MB — narrow the request')); return } chunks.push(c) })
          res.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8')
            if (res.statusCode !== 200) return reject(Object.assign(new Error(piError(res.statusCode, body, rel.split('?')[0].split('/').slice(0, 1).concat(rel.split('?')[0].split('/').slice(2)).join('/'))), { status: res.statusCode }))
            console.log(JSON.stringify({ get: rel.split('?')[0].replace(/F1[A-Za-z0-9_-]{6,}/g, '{id}'), ms: Date.now() - t0, bytes: size }))
            try { resolve(JSON.parse(body)) } catch { reject(new Error('PI Web API answered with something that is not JSON (a sign-in page or proxy in between?)')) }
          })
        }
        const req = sock ? http.request({ ...opts, host: ROOT.hostname, port: Number(ROOT.port || 443), path: u.pathname + u.search }, onRes) : (PLAIN ? http : https).request(u, opts, onRes)
        const deadline = setTimeout(() => req.destroy(new Error(`PI Web API: no answer within ${TIMEOUT_MS / 1000}s`)), TIMEOUT_MS)
        req.on('close', () => clearTimeout(deadline))
        req.on('error', e => reject(/certificate|CHANGED|self.signed|unable to verify|no answer within/i.test(e.message) ? e : new Error(`PI Web API: ${e.message}`)))
        req.end()
      }, reject)
    })
  } finally { free() }
}

const tools = makeTools({ get, dataServer: (process.env.PI_DATA_SERVER || '').trim(), afDatabase: (process.env.PI_AF_DATABASE || '').trim() })
function eq(a, b) { const x = Buffer.from(a || ''), y = Buffer.from(b || ''); return x.length === y.length && crypto.timingSafeEqual(x, y) }

async function rpc(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mosaic-pi', version: '1.0.0' } } }
  if (method?.startsWith('notifications/')) return null
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS.map(t => ({ ...t, annotations: { readOnlyHint: true, openWorldHint: false } })) } }
  if (method === 'tools/call') {
    const t0 = Date.now()
    try {
      const out = await tools.call(params?.name, params?.arguments || {})
      console.log(JSON.stringify({ tool: params?.name, ms: Date.now() - t0, complete: out?.complete }))
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out } }
    } catch (e) {
      if (e.code === -32602) return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: e.message }] } }
      console.log(JSON.stringify({ tool: params?.name, ms: Date.now() - t0, error: e.message }))
      return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: e.message }] } }
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } }
}

process.on('unhandledRejection', e => console.error(JSON.stringify({ unhandled: String(e?.message || e) })))
http.createServer((req, res) => {
  if (req.url === '/healthz') { res.writeHead(200).end('ok'); return }
  if (!req.url.startsWith('/mcp')) { res.writeHead(404).end(); return }
  if (!eq((req.headers.authorization || '').replace(/^Bearer\s+/i, ''), MCP_TOKEN)) { req.resume(); req.on('end', () => res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}')); return }
  if (req.method !== 'POST') { req.resume(); req.on('end', () => res.writeHead(405, { Allow: 'POST' }).end()); return }
  let body = ''
  req.on('data', c => { body += c; if (body.length > 1_000_000) req.destroy() })
  req.on('end', async () => {
    let msg
    try { msg = JSON.parse(body) } catch { res.writeHead(400).end('{"jsonrpc":"2.0","error":{"code":-32700,"message":"parse error"}}'); return }
    const batch = Array.isArray(msg)
    const outs = (await Promise.all((batch ? msg : [msg]).map(rpc))).filter(Boolean)
    if (!outs.length) { res.writeHead(202).end(); return }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(batch ? outs : outs[0]))
  })
}).listen(PORT, () => console.log(`mosaic-pi MCP on :${PORT} → ${ROOT.origin}${ROOT.pathname} (sign-in: ${AUTH}; read-only)`))
