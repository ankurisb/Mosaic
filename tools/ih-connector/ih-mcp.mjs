// tools/ih-connector/ih-mcp.mjs — MCP server for Siemens Insights Hub (formerly MindSphere). Read-only unless the
// administrator lists write operations.
//
// The logic is in ih-core.mjs; this file is the transport: MCP Streamable HTTP (JSON responses) on POST /mcp with a
// bearer token, and HTTPS requests to the tenant's Insights Hub API gateway. Node built-ins only.
//
// Configuration (Mosaic's MCP manager passes these; secrets are removed from the environment once read):
//   IH_API_BASE           API gateway, e.g. https://gateway.eu1.mindsphere.io (classic address),
//                         https://api.eu1.siemens.app (new address), or a private cloud's own address
//   IH_PATH_STYLE         classic (/api/<service>/<version>) | xcelerator (/<service>-<suffix>/<version>)
//                         (default: xcelerator for *.siemens.app, classic otherwise)
//   IH_SERVICE_SUFFIX     the number in new-style paths (default: from Siemens' spec, 1000001700)
//   IH_PATH_OVERRIDES     per-service base path, e.g. "iottsaggregates=/api/iottsaggregates/v3"
//   IH_VERSIONS           per-service API version, e.g. "iottsaggregates=v3,iotfile=v3" (private clouds lag)
//   IH_AUTH               technical_user (default) | app_credentials | bearer
//   IH_TOKEN_URL          token address; technical user: https://<tenant>.piam.<region>.mindsphere.io/oauth/token
//   IH_CLIENT_ID / IH_CLIENT_SECRET   technical user or app credentials                                        (secret)
//   IH_APP_NAME / IH_APP_VERSION / IH_HOST_TENANT / IH_USER_TENANT   app credentials only
//   IH_TOKEN              a bearer token (bearer; for tests)                                                    (secret)
//   IH_CERT_SHA256        SHA-256 of the API gateway's certificate to pin (private clouds with their own CA)
//   IH_CA_PEM             CA certificate (PEM) to trust instead of the public CAs
//   IH_HTTPS_PROXY        http://proxy:3128 when the plant reaches the internet through a proxy (CONNECT tunnel)
//   IH_ALLOW_HTTP         1 to allow http:// (isolated test networks only)
//   IH_TIMEOUT_MS         per request (default 60000) · IH_CONCURRENCY parallel requests (default 4)
//   IH_RETRIES            retries on rate limit / temporary failure (default 4; Retry-After is honoured)
//   IH_WRITE_OPS          operationIds that may change data (default none) · IH_API_DENY services call_api may not reach
//   IH_* limits           see DEFAULTS in ih-core.mjs (IH_TS_PAGE, IH_HISTORY_CAP, IH_EVENT_CAP, IH_ASSET_CACHE_S …)
//   MCP_TOKEN             bearer token Mosaic uses to call this server                                          (secret)

import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import tls from 'node:tls'
import { makeTools, TOOLS, WRITE_TOOLS, ihError, configFrom, latestVersion } from './ih-core.mjs'
import SPEC from './spec-index.json' with { type: 'json' }

const PORT = parseInt(process.env.PORT || '8814', 10)
const take = k => { const v = process.env[k]; delete process.env[k]; return v == null ? '' : String(v) }
const MCP_TOKEN = take('MCP_TOKEN').trim()
const AUTH = String(process.env.IH_AUTH || 'technical_user').trim().toLowerCase()
const CLIENT_ID = take('IH_CLIENT_ID').trim()
const CLIENT_SECRET = take('IH_CLIENT_SECRET')
const STATIC_TOKEN = take('IH_TOKEN').trim()
const CA_PEM = take('IH_CA_PEM').trim()
const PIN = take('IH_CERT_SHA256').replace(/[^0-9a-f]/gi, '').toUpperCase()
const BASE = new URL((process.env.IH_API_BASE || '').trim().replace(/\/+$/, '') || 'https://gateway.invalid')
const PLAIN = BASE.protocol === 'http:'
const STYLE = (process.env.IH_PATH_STYLE || (/\.siemens\.app$/i.test(BASE.hostname) ? 'xcelerator' : 'classic')).trim().toLowerCase()
const SUFFIX = (process.env.IH_SERVICE_SUFFIX || '').trim()
const TOKEN_URL = (process.env.IH_TOKEN_URL || '').trim() || (AUTH === 'app_credentials' ? `${BASE.origin}${STYLE === 'xcelerator' ? `/technicaltokenmanager-${SUFFIX || '1000001700'}/v3` : '/api/technicaltokenmanager/v3'}/oauth/token` : '')
const APP = { name: (process.env.IH_APP_NAME || '').trim(), version: (process.env.IH_APP_VERSION || '').trim(), host: (process.env.IH_HOST_TENANT || '').trim(), user: (process.env.IH_USER_TENANT || '').trim() }
const PROXY = (process.env.IH_HTTPS_PROXY || '').trim()
const TIMEOUT_MS = Math.min(Math.max(parseInt(process.env.IH_TIMEOUT_MS || '', 10) || 60000, 1000), 600000)
const CONC = Math.max(1, Math.min(16, parseInt(process.env.IH_CONCURRENCY || '4', 10)))
const RETRIES = Math.max(0, Math.min(8, parseInt(process.env.IH_RETRIES || '4', 10)))
const listOf = s => new Map(String(s || '').split(',').map(x => x.trim()).filter(Boolean).map(x => { const i = x.indexOf('='); return [x.slice(0, i).trim(), x.slice(i + 1).trim()] }).filter(([k, v]) => k && v))
const OVERRIDES = listOf(process.env.IH_PATH_OVERRIDES)
const VERSIONS = listOf(process.env.IH_VERSIONS)
const CFG = configFrom(process.env)
for (const [k, v] of VERSIONS) CFG[`version_${k}`] = v
const WRITE_OPS = new Set(String(CFG.write_ops).split(',').map(s => s.trim()).filter(Boolean))

const die = m => { console.error(`ih-mcp: ${m}`); process.exit(1) }
if (MCP_TOKEN.length < 16) die('MCP token missing or too short')
if (!['technical_user', 'app_credentials', 'bearer'].includes(AUTH)) die('IH_AUTH must be technical_user, app_credentials or bearer')
if (!['classic', 'xcelerator'].includes(STYLE)) die('IH_PATH_STYLE must be classic or xcelerator')
if (AUTH !== 'bearer' && (!CLIENT_ID || !CLIENT_SECRET)) die('IH_CLIENT_ID and IH_CLIENT_SECRET are required')
if (AUTH === 'technical_user' && !TOKEN_URL) die('IH_TOKEN_URL is required for a technical user (https://<tenant>.piam.<region>.mindsphere.io/oauth/token)')
if (AUTH === 'app_credentials' && (!APP.name || !APP.version || !APP.host || !APP.user)) die('IH_APP_NAME, IH_APP_VERSION, IH_HOST_TENANT and IH_USER_TENANT are required for app credentials')
if (AUTH === 'bearer' && !STATIC_TOKEN) die('IH_TOKEN is required for bearer sign-in')
if (PLAIN && process.env.IH_ALLOW_HTTP !== '1') die('IH_API_BASE is http:// — set IH_ALLOW_HTTP=1 only on an isolated test network')

const pem = t => String(t).replace(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/g, (_m, kind, body) =>
  `-----BEGIN ${kind}-----\n${body.replace(/\s+/g, '').match(/.{1,64}/g).join('\n')}\n-----END ${kind}-----\n`)
const CA = CA_PEM ? pem(CA_PEM) : undefined

// ---- service → base path ----------------------------------------------------------------------------
export function basePath(service, version) {
  if (OVERRIDES.has(service)) return OVERRIDES.get(service).replace('{version}', version)
  if (STYLE === 'classic') return `/api/${service}${version ? '/' + version : ''}`
  const spec = SPEC[`${service}/${version}`] || Object.values(SPEC).find(s => s.service === service)
  if (spec?.xcelerator_base && spec.version === version) return SUFFIX ? spec.xcelerator_base.replace(/-\d+\//, `-${SUFFIX}/`) : spec.xcelerator_base
  return `/${service}-${SUFFIX || spec?.suffix || '1000001700'}${version ? '/' + version : ''}`
}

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
    sock.once('error', e => { clearTimeout(timer); reject(/certificate|self.signed|unable to verify/i.test(e.message) ? new Error(`${host}: the certificate is not trusted (${e.message}). For a private cloud with its own CA, add the CA certificate or confirm the certificate in the connection.`) : e) })
    sock.once('secureConnect', () => {
      clearTimeout(timer)
      if (pinned) {
        const fp = crypto.createHash('sha256').update(sock.getPeerCertificate()?.raw || Buffer.alloc(0)).digest('hex').toUpperCase()
        if (fp !== PIN) { sock.destroy(); return reject(new Error(`the Insights Hub gateway's certificate has CHANGED: it now presents SHA-256 ${(fp.match(/../g) || []).join(':')}, not the confirmed one. Nothing was sent. If it was renewed on purpose, confirm the new certificate in Mosaic.`)) }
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

// ---- sign-in ----------------------------------------------------------------------------------------
let token = null   // { value, exp, claims }
export function jwtClaims(t) { try { return JSON.parse(Buffer.from(String(t).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) } catch { return {} } }
async function bearer(force = false) {
  if (AUTH === 'bearer') return STATIC_TOKEN
  if (!force && token && token.exp > Date.now() + 60000) return token.value
  const u = new URL(TOKEN_URL)
  if (u.protocol !== 'https:' && process.env.IH_ALLOW_HTTP !== '1') throw new Error('the token address must be https://')
  const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')
  const r = AUTH === 'technical_user'
    ? await request(u, { method: 'POST', headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: 'grant_type=client_credentials', timeoutMs: 30000 })
    : await request(u, { method: 'POST', headers: { 'X-SPACE-AUTH-KEY': `Basic ${basic}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', appName: APP.name, appVersion: APP.version, hostTenant: APP.host, userTenant: APP.user }), timeoutMs: 30000 })
  if (r.status !== 200) throw Object.assign(new Error(r.status === 401 || r.status === 400 ? `Insights Hub refused the ${AUTH === 'technical_user' ? 'technical user' : 'app credentials'} (HTTP ${r.status}): check the client id and secret, and that the token address belongs to this tenant. ${r.text.replace(/\s+/g, ' ').slice(0, 200)}` : `token service HTTP ${r.status}: ${r.text.replace(/\s+/g, ' ').slice(0, 200)}`), { status: r.status, auth: true })
  let j; try { j = JSON.parse(r.text) } catch { throw new Error('the token service did not answer with JSON (a sign-in page or proxy in between?)') }
  if (!j.access_token) throw new Error('the token service answered without an access_token')
  token = { value: j.access_token, exp: Date.now() + (Number(j.expires_in) || 1800) * 1000, claims: jwtClaims(j.access_token) }
  return token.value
}

// ---- requests ----------------------------------------------------------------------------------------
let active = 0; const waiting = []
const slot = () => active < CONC ? (active++, Promise.resolve()) : new Promise(r => waiting.push(r)).then(() => { active++ })
const free = () => { active--; const n = waiting.shift(); if (n) n() }
const TRANSIENT = /ECONNRESET|socket hang up|EPIPE|ECONNREFUSED|other side closed|ETIMEDOUT|EAI_AGAIN/
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function call(service, path, { query = {}, method = 'GET', body, version, operation } = {}) {
  if (method !== 'GET' && !(operation && WRITE_OPS.has(operation))) throw new Error(`refused: ${method} is not allowed (operation ${operation || 'unknown'} is not in the connection's write list)`)
  const v = version || CFG[`version_${service}`] || latestVersion(service)
  const u = new URL(`${basePath(service, v)}/${String(path).replace(/^\/+/, '')}`.replace(/\/+$/, '') || '/', BASE.origin)
  for (const [k, val] of Object.entries(query || {})) if (val != null && val !== '') u.searchParams.set(k, String(val))
  if (u.origin !== BASE.origin) throw new Error('refused: request outside the Insights Hub gateway')
  const what = `${service} ${method} ${String(path).split('?')[0].replace(/[a-f0-9]{32}/g, '{id}')}`
  for (let attempt = 0; ; attempt++) {
    await slot()
    let r, t0 = Date.now()
    try {
      const auth = await bearer()
      r = await request(u, { method, headers: { Authorization: `Bearer ${auth}`, Accept: 'application/json', ...(body != null ? { 'Content-Type': 'application/json' } : {}) }, body: body != null ? JSON.stringify(body) : null })
    } catch (e) {
      free()
      if (e.auth || /CHANGED|not trusted|proxy refused/.test(e.message) || attempt >= Math.min(RETRIES, 2) || !TRANSIENT.test(e.message)) throw attempt ? new Error(`${e.message} (after ${attempt + 1} attempts)`) : e
      await sleep(400 * 3 ** attempt); continue
    }
    free()
    console.log(JSON.stringify({ req: what, status: r.status, ms: Date.now() - t0, bytes: r.bytes }))
    if (r.status === 401 && AUTH !== 'bearer' && attempt === 0) { token = null; continue }
    if ((r.status === 429 || r.status === 503 || r.status === 502 || r.status === 504) && attempt < RETRIES) {
      const ra = Number(r.headers['retry-after'])
      await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) * 1000 : 500 * 2 ** attempt + Math.random() * 250)
      continue
    }
    if (r.status < 200 || r.status >= 300) throw Object.assign(new Error(ihError(r.status, r.text, what)), { status: r.status })
    let data = null
    if (r.text) { try { data = JSON.parse(r.text) } catch { if (/json/i.test(String(r.headers['content-type']))) throw new Error(`${what}: the answer is not valid JSON`); data = r.text } }
    return { data, status: r.status, headers: { link: r.headers.link, count: r.headers.count, etag: r.headers.etag } }
  }
}

async function info() {
  await bearer().catch(() => null)
  const c = token?.claims || jwtClaims(STATIC_TOKEN)
  const scopes = [].concat(c.scope || []).map(String)
  return { api_base: BASE.origin, path_style: STYLE, region: (BASE.hostname.match(/\b(eu\d|us\d|cn\d|in\d|jp\d|[a-z]{2}-[a-z]+)\b/) || [])[0] || 'private cloud / custom', sign_in: AUTH, tenant: c.ten || c.tenant || c.subtenant || undefined, client: c.client_id || undefined, roles: scopes.filter(s => !/^(openid|uaa\.)/.test(s)).slice(0, 80), token_expires: c.exp ? new Date(c.exp * 1000).toISOString() : undefined, writes_allowed: [...WRITE_OPS] }
}

const tools = makeTools({ call, cfg: CFG, info })
function eq(a, b) { const x = Buffer.from(a || ''), y = Buffer.from(b || ''); return x.length === y.length && crypto.timingSafeEqual(x, y) }

async function rpc(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mosaic-insights-hub', version: '1.0.0' } } }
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
}).listen(PORT, () => console.log(`mosaic-insights-hub MCP on :${PORT} → ${BASE.origin} (${STYLE} paths; sign-in: ${AUTH}; ${WRITE_OPS.size ? `writes allowed: ${[...WRITE_OPS].join(', ')}` : 'read-only'}${PROXY ? '; via proxy' : ''})`))
