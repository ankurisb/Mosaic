// tools/cdf-connector/cdf-mcp.mjs — MCP server for Cognite Data Fusion and Rockwell FactoryTalk DataMosaix. Read-only
// unless the administrator lists write operations.
//
// The logic is in cdf-core.mjs; this file is the transport: MCP Streamable HTTP (JSON responses) on POST /mcp with a
// bearer token, and HTTPS requests to https://<cluster>.cognitedata.com/api/v1/projects/<project>. Node built-ins only.
//
// Configuration (Mosaic's MCP manager passes these; secrets are removed from the environment once read):
//   CDF_CLUSTER           e.g. westeurope-1, az-eastus-1, az-pnq-gp-001, api (→ https://<cluster>.cognitedata.com)
//   CDF_BASE_URL          full base instead of the cluster (e.g. a private endpoint)
//   CDF_PROJECT           the CDF / DataMosaix project name
//   CDF_AUTH              datamosaix (FactoryTalk Hub client secret, Auth0) | entra (Microsoft Entra app) |
//                         oidc (any OIDC client-credentials provider) | bearer (a token, tests only)
//   CDF_CLIENT_ID / CDF_CLIENT_SECRET                                                                           (secret)
//   CDF_TENANT_ID         Entra tenant (entra)
//   CDF_TOKEN_URL         token address (default: DataMosaix https://datamosaix-prod.us.auth0.com/oauth/token;
//                         Entra https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token)
//   CDF_AUDIENCE          Auth0 audience (default https://cognitedata.com for DataMosaix)
//   CDF_SCOPES            scopes (default for Entra: https://<cluster>.cognitedata.com/.default)
//   CDF_TOKEN             bearer token (bearer)                                                              (secret)
//   CDF_CERT_SHA256 / CDF_CA_PEM / CDF_HTTPS_PROXY / CDF_ALLOW_HTTP   as for the other connectors
//   CDF_TIMEOUT_MS (60000) · CDF_CONCURRENCY (4) · CDF_RETRIES (4)
//   CDF_WRITE_OPS         operationIds that may change data (default none) · CDF_API_DENY path prefixes call_api may not reach
//   CDF_* limits          see DEFAULTS in cdf-core.mjs (CDF_DP_PAGE, CDF_HISTORY_CAP, CDF_MODE, CDF_TIME_ZONE …)
//   MCP_TOKEN             bearer token Mosaic uses to call this server                                            (secret)

import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import tls from 'node:tls'
import { makeTools, TOOLS, WRITE_TOOLS, cdfError, configFrom, findOp } from './cdf-core.mjs'

const PORT = parseInt(process.env.PORT || '8815', 10)
const take = k => { const v = process.env[k]; delete process.env[k]; return v == null ? '' : String(v) }
const MCP_TOKEN = take('MCP_TOKEN').trim()
const AUTH = String(process.env.CDF_AUTH || 'datamosaix').trim().toLowerCase()
const CLIENT_ID = take('CDF_CLIENT_ID').trim()
const CLIENT_SECRET = take('CDF_CLIENT_SECRET')
const STATIC_TOKEN = take('CDF_TOKEN').trim()
const CA_PEM = take('CDF_CA_PEM').trim()
const PIN = take('CDF_CERT_SHA256').replace(/[^0-9a-f]/gi, '').toUpperCase()
const CLUSTER = String(process.env.CDF_CLUSTER || '').trim().toLowerCase()
const BASE = new URL((process.env.CDF_BASE_URL || '').trim().replace(/\/+$/, '') || (CLUSTER ? `https://${CLUSTER}.cognitedata.com` : 'https://cluster.invalid'))
const PROJECT = String(process.env.CDF_PROJECT || '').trim()
const PLAIN = BASE.protocol === 'http:'
const TENANT = String(process.env.CDF_TENANT_ID || '').trim()
const TOKEN_URL = (process.env.CDF_TOKEN_URL || '').trim() || (AUTH === 'datamosaix' ? 'https://datamosaix-prod.us.auth0.com/oauth/token' : AUTH === 'entra' && TENANT ? `https://login.microsoftonline.com/${encodeURIComponent(TENANT)}/oauth2/v2.0/token` : '')
const AUDIENCE = (process.env.CDF_AUDIENCE || '').trim() || (AUTH === 'datamosaix' ? 'https://cognitedata.com' : '')
const SCOPES = (process.env.CDF_SCOPES || '').trim() || (AUTH === 'entra' ? `${BASE.origin}/.default` : '')
const PROXY = (process.env.CDF_HTTPS_PROXY || '').trim()
const TIMEOUT_MS = Math.min(Math.max(parseInt(process.env.CDF_TIMEOUT_MS || '', 10) || 60000, 1000), 600000)
const CONC = Math.max(1, Math.min(16, parseInt(process.env.CDF_CONCURRENCY || '4', 10)))
const RETRIES = Math.max(0, Math.min(8, parseInt(process.env.CDF_RETRIES || '4', 10)))
const CFG = configFrom(process.env)
const WRITE_OPS = new Set(String(CFG.write_ops).split(',').map(s => s.trim()).filter(Boolean))

const die = m => { console.error(`cdf-mcp: ${m}`); process.exit(1) }
if (MCP_TOKEN.length < 16) die('MCP token missing or too short')
if (!['datamosaix', 'entra', 'oidc', 'bearer'].includes(AUTH)) die('CDF_AUTH must be datamosaix, entra, oidc or bearer')
if (!PROJECT || !/^[a-z0-9][a-z0-9-]{1,63}$/i.test(PROJECT)) die('CDF_PROJECT is required (letters, digits and -)')
if (!CLUSTER && !process.env.CDF_BASE_URL) die('CDF_CLUSTER (or CDF_BASE_URL) is required')
if (CLUSTER && !/^[a-z0-9-]{2,40}$/.test(CLUSTER)) die('CDF_CLUSTER looks wrong (e.g. westeurope-1)')
if (AUTH !== 'bearer' && (!CLIENT_ID || !CLIENT_SECRET)) die('CDF_CLIENT_ID and CDF_CLIENT_SECRET are required')
if (AUTH !== 'bearer' && !TOKEN_URL) die(AUTH === 'entra' ? 'CDF_TENANT_ID (or CDF_TOKEN_URL) is required for Entra' : 'CDF_TOKEN_URL is required')
if (AUTH === 'bearer' && !STATIC_TOKEN) die('CDF_TOKEN is required for bearer sign-in')
if (PLAIN && process.env.CDF_ALLOW_HTTP !== '1') die('the CDF address is http:// — set CDF_ALLOW_HTTP=1 only on an isolated test network')

const pem = t => String(t).replace(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/g, (_m, kind, body) =>
  `-----BEGIN ${kind}-----\n${body.replace(/\s+/g, '').match(/.{1,64}/g).join('\n')}\n-----END ${kind}-----\n`)
const CA = CA_PEM ? pem(CA_PEM) : undefined

// ---- sockets: direct, through a proxy (CONNECT), with pinning or CA -------------------------------------
function tunnel(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = new URL(PROXY)
    const auth = p.username ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}` } : {}
    const r = http.request({ host: p.hostname, port: Number(p.port || 3128), method: 'CONNECT', path: `${host}:${port}`, headers: { Host: `${host}:${port}`, ...auth }, timeout: timeoutMs })
    r.on('connect', (res, sock) => res.statusCode === 200 ? resolve(sock) : (sock.destroy(), reject(new Error(`the proxy refused the tunnel to ${host}:${port} (HTTP ${res.statusCode})`))))
    r.on('timeout', () => r.destroy(new Error(`no answer from the proxy within ${timeoutMs / 1000}s`)))
    r.on('error', e => reject(new Error(`proxy: ${e.message}`)))
    r.end()
  })
}
async function secureSocket(u, timeoutMs) {
  const host = u.hostname, port = Number(u.port || 443)
  const raw = PROXY ? await tunnel(host, port, timeoutMs) : undefined
  const pinned = PIN && host === BASE.hostname
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ socket: raw, host, port: raw ? undefined : port, servername: /^[\d.]+$|:/.test(host) ? undefined : host, rejectUnauthorized: !pinned, ...(CA ? { ca: CA } : {}) })
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`no TLS answer from ${host} within ${timeoutMs / 1000}s`)) }, timeoutMs)
    sock.once('error', e => { clearTimeout(timer); reject(/certificate|self.signed|unable to verify/i.test(e.message) ? new Error(`${host}: the certificate is not trusted (${e.message}). If a proxy inspects TLS, add its CA certificate to the connection.`) : e) })
    sock.once('secureConnect', () => {
      clearTimeout(timer)
      if (pinned) {
        const fp = crypto.createHash('sha256').update(sock.getPeerCertificate()?.raw || Buffer.alloc(0)).digest('hex').toUpperCase()
        if (fp !== PIN) { sock.destroy(); return reject(new Error(`the Cognite cluster's certificate has CHANGED: it now presents SHA-256 ${(fp.match(/../g) || []).join(':')}, not the confirmed one. Nothing was sent. If it was renewed on purpose, confirm the new certificate in Mosaic.`)) }
      }
      resolve(sock)
    })
  })
}
const agent = PLAIN ? new http.Agent({ keepAlive: true, maxSockets: CONC }) : (PIN || PROXY) ? null : new https.Agent({ keepAlive: true, maxSockets: CONC + 2, ...(CA ? { ca: CA } : {}) })
const tokAgent = (PROXY || PLAIN) ? null : new https.Agent({ keepAlive: true, maxSockets: 2, ...(CA ? { ca: CA } : {}) })

function request(u, { method = 'GET', headers = {}, body = null, timeoutMs = TIMEOUT_MS, maxBytes = 256 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const plain = u.protocol === 'http:'
    const custom = !plain && (PROXY || (PIN && u.hostname === BASE.hostname))
    const go = sock => {
      const opts = { method, headers: { ...headers, Host: u.host, ...(body != null ? { 'Content-Length': Buffer.byteLength(body) } : {}) }, ...(sock ? { createConnection: () => sock, host: u.hostname, port: Number(u.port || 443), path: u.pathname + u.search } : { agent: u.hostname === BASE.hostname ? agent : tokAgent }) }
      const onRes = res => {
        const chunks = []; let size = 0
        res.on('data', c => { size += c.length; if (size > maxBytes) { req.destroy(new Error(`answer larger than ${Math.round(maxBytes / 1048576)} MB — narrow the request`)); return } chunks.push(c) })
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8'), bytes: size }))
      }
      const req = sock ? http.request(opts, onRes) : (plain ? http : https).request(u, opts, onRes)
      const deadline = setTimeout(() => req.destroy(new Error(`no answer from ${u.hostname} within ${timeoutMs / 1000}s`)), timeoutMs)
      req.on('close', () => clearTimeout(deadline))
      req.on('error', reject)
      req.end(body ?? undefined)
    }
    if (custom) secureSocket(u, Math.min(timeoutMs, 30000)).then(go, reject)
    else go(null)
  })
}

// ---- sign-in ----------------------------------------------------------------------------------------------------
let token = null
export function jwtClaims(t) { try { return JSON.parse(Buffer.from(String(t).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) } catch { return {} } }
async function bearer() {
  if (AUTH === 'bearer') return STATIC_TOKEN
  if (token && token.exp > Date.now() + 60000) return token.value
  const u = new URL(TOKEN_URL)
  if (u.protocol !== 'https:' && process.env.CDF_ALLOW_HTTP !== '1') throw new Error('the token address must be https://')
  const r = AUTH === 'datamosaix'
    ? await request(u, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, audience: AUDIENCE }), timeoutMs: 30000 })
    : await request(u, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...(SCOPES ? { scope: SCOPES } : {}), ...(AUDIENCE ? { audience: AUDIENCE } : {}) }).toString(), timeoutMs: 30000 })
  if (r.status !== 200) throw Object.assign(new Error(r.status === 401 || r.status === 400 || r.status === 403 ? `the identity provider refused the client (HTTP ${r.status}): check the client ID and secret${AUTH === 'entra' ? ', the tenant ID' : ''} and the token address. ${r.text.replace(/\s+/g, ' ').slice(0, 200)}` : `token service HTTP ${r.status}: ${r.text.replace(/\s+/g, ' ').slice(0, 200)}`), { auth: true })
  let j; try { j = JSON.parse(r.text) } catch { throw new Error('the token service did not answer with JSON') }
  if (!j.access_token) throw new Error('the token service answered without an access_token')
  token = { value: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000, claims: jwtClaims(j.access_token) }
  return token.value
}

// ---- requests -------------------------------------------------------------------------------------------------------
let active = 0; const waiting = []
const slot = () => active < CONC ? (active++, Promise.resolve()) : new Promise(r => waiting.push(r)).then(() => { active++ })
const free = () => { active--; const n = waiting.shift(); if (n) n() }
const TRANSIENT = /ECONNRESET|socket hang up|EPIPE|ECONNREFUSED|other side closed|ETIMEDOUT|EAI_AGAIN/
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function call(method, path, { query = {}, body, operation, write = false } = {}) {
  const op = findOp(method, path)
  if (!op) throw new Error(`refused: ${method} ${path} is not a documented Cognite endpoint`)
  if (!op.read && !(operation && WRITE_OPS.has(operation) && op.id === operation)) throw new Error(`refused: ${method} ${op.p} changes data and operation ${op.id} is not in the connection's write list`)
  if (op.at === 'auth') throw new Error(`refused: ${op.p} is Cognite organisation administration (auth.cognite.com), not project data`)
  const u = new URL(`${op.at === 'cluster' ? '/api/v1' : `/api/v1/projects/${encodeURIComponent(PROJECT)}`}/${String(path).replace(/^\/+/, '')}`, BASE.origin)
  for (const [k, v] of Object.entries(query || {})) if (v != null && v !== '') u.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v))
  if (u.origin !== BASE.origin) throw new Error('refused: request outside the Cognite cluster')
  const what = `${method} ${op.p}`
  const payload = method === 'GET' ? null : JSON.stringify(body || {})
  for (let attempt = 0; ; attempt++) {
    await slot()
    let r; const t0 = Date.now()
    try {
      const auth = await bearer()
      r = await request(u, { method, headers: { Authorization: `Bearer ${auth}`, Accept: 'application/json', 'x-cdp-app': 'mosaic', ...(payload != null ? { 'Content-Type': 'application/json' } : {}) }, body: payload })
    } catch (e) {
      free()
      // a write that may have reached Cognite is never repeated
      if (e.auth || !op.read || /CHANGED|not trusted|proxy refused/.test(e.message) || attempt >= Math.min(RETRIES, 2) || !TRANSIENT.test(e.message)) throw attempt ? new Error(`${e.message} (after ${attempt + 1} attempts)`) : e
      await sleep(400 * 3 ** attempt); continue
    }
    free()
    console.log(JSON.stringify({ req: what, status: r.status, ms: Date.now() - t0, bytes: r.bytes, ...(op.read ? {} : { write: op.id }) }))
    if (r.status === 401 && AUTH !== 'bearer' && attempt === 0) { token = null; continue }
    if ((r.status === 429 || (op.read && (r.status === 502 || r.status === 503 || r.status === 504))) && attempt < RETRIES) {
      const ra = Number(r.headers['retry-after'])
      await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) * 1000 : 500 * 2 ** attempt + Math.random() * 250)
      continue
    }
    if (r.status < 200 || r.status >= 300) throw Object.assign(new Error(cdfError(r.status, r.text, what)), { status: r.status })
    let data = null
    if (r.text) { try { data = JSON.parse(r.text) } catch { data = r.text } }
    return { data, status: r.status, headers: {} }
  }
}

async function info() {
  await bearer().catch(() => null)
  const c = token?.claims || jwtClaims(STATIC_TOKEN)
  return { cluster: BASE.host, project: PROJECT, sign_in: AUTH, identity_provider: TOKEN_URL ? new URL(TOKEN_URL).host : 'bearer token', client: c.azp || c.client_id || c.appid || c.sub || undefined, token_expires: c.exp ? new Date(c.exp * 1000).toISOString() : undefined }
}

const tools = makeTools({ call, cfg: CFG, info })
function eq(a, b) { const x = Buffer.from(a || ''), y = Buffer.from(b || ''); return x.length === y.length && crypto.timingSafeEqual(x, y) }

async function rpc(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mosaic-cognite', version: '1.0.0' } } }
  if (method?.startsWith('notifications/')) return null
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS.map(t => ({ ...t, annotations: WRITE_TOOLS.has(t.name) ? { readOnlyHint: false, destructiveHint: true, openWorldHint: false } : { readOnlyHint: true, openWorldHint: false } })) } }
  if (method === 'tools/call') {
    const t0 = Date.now()
    try {
      const out = await tools.call(params?.name, params?.arguments || {})
      console.log(JSON.stringify({ tool: params?.name, ms: Date.now() - t0, complete: out?.complete }))
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out } }
    } catch (e) {
      console.log(JSON.stringify({ tool: params?.name, ms: Date.now() - t0, error: e.message.slice(0, 300) }))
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
}).listen(PORT, () => console.log(`mosaic-cognite MCP on :${PORT} → ${BASE.origin} project ${PROJECT} (sign-in: ${AUTH}${TOKEN_URL ? ' via ' + new URL(TOKEN_URL).host : ''}; ${WRITE_OPS.size ? `writes allowed: ${[...WRITE_OPS].join(', ')}` : 'read-only'}${PROXY ? '; via proxy' : ''})`))
