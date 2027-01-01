// tools/maximo-connector/maximo-mcp.mjs — read-only MCP server for IBM Maximo (Maximo Application Suite
// Manage 8.x / 9.x, Maximo 7.6.1.x with the /api route).
//
// The logic is in maximo-core.mjs; this file is the transport: MCP Streamable HTTP (JSON responses) on
// POST /mcp with a bearer token, and HTTPS GETs to Maximo's REST API with the API key in the "apikey"
// header. There is no other HTTP method in this file: the connector cannot change Maximo.
//
// Configuration (Mosaic's MCP manager passes these; secrets are removed from the environment once read):
//   MAXIMO_URL          https://manage.example.com/maximo   (the Manage application's /maximo root)
//   MAXIMO_AUTH         apikey (default) | maxauth | basic
//   MAXIMO_APIKEY       the API key of a read-only Maximo user (apikey sign-in)                  (secret)
//   MAXIMO_USER / MAXIMO_PASSWORD  user and password (maxauth / basic sign-in)             (secret)
//   MAXIMO_API_PATH     /api (default; MAS and 7.6.1.2+) or /oslc
//   MAXIMO_CERT_SHA256  SHA-256 of the server certificate to pin (optional; recommended for private CAs)
//   MAXIMO_CA_PEM       CA or server certificate (PEM) to trust instead of the public CAs (optional)
//   MAXIMO_ALLOW_HTTP   1 to allow http:// (isolated networks only: the key then crosses the network in clear)
//   MAXIMO_ALLOW_WRITE  1 to offer write tools (create work order / SR, work log, status, field update; never delete).
//                       Mosaic still holds every write call for a person's approval.
//   MAXIMO_SITES        comma-separated site IDs this connection may read (optional; default all the user may read)
//   MAXIMO_EXTRA_OS     extra object structures the generic query may read (optional; the server's own list is read anyway)
//   MAXIMO_ALLOW_PEOPLE 0 to keep labour, craft, crew, shift and person records out (default: read, without contact details)
//   MAXIMO_TIMEOUT_MS   per request (default 60000) · MAXIMO_CONCURRENCY parallel requests to Maximo (default 4)
//   MCP_TOKEN           bearer token Mosaic uses to call this server                           (secret)
// Node built-ins only.

import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import tls from 'node:tls'
import { makeTools, TOOLS, maximoError } from './maximo-core.mjs'
import { makeWriter, WRITE_TOOLS, WRITE_TOOL_NAMES } from './maximo-write.mjs'

const PORT = parseInt(process.env.PORT || '8812', 10)
const take = k => { const v = process.env[k]; delete process.env[k]; return v == null ? '' : String(v).trim() }
const MCP_TOKEN = take('MCP_TOKEN')
const APIKEY = take('MAXIMO_APIKEY')
// Sign-in: apikey (MAS, 7.6.1.2+ with API keys) · maxauth (Maximo native sign-in, the "maxauth" header with
// base64 user:password, common on 7.6) · basic (HTTP Basic, for 7.6 behind LDAP / application-server security).
// Credentials only ever go in headers, after the certificate check; never in the URL or the log.
const MXUSER = take('MAXIMO_USER')
const MXPASS = (() => { const v = process.env.MAXIMO_PASSWORD; delete process.env.MAXIMO_PASSWORD; return v == null ? '' : String(v) })()   // not trimmed: spaces can be part of a password
export const AUTH_MODE = String(process.env.MAXIMO_AUTH || (!APIKEY && MXUSER ? 'maxauth' : 'apikey')).trim().toLowerCase()
const CRED = MXUSER && MXPASS ? Buffer.from(`${MXUSER}:${MXPASS}`).toString('base64') : ''
let sessionCookie = ''   // JSESSIONID / LtpaToken2 from Maximo, reused so each request does not open a new session
function authHeaders() {
  const h = AUTH_MODE === 'maxauth' ? { maxauth: CRED } : AUTH_MODE === 'basic' ? { Authorization: `Basic ${CRED}` } : { apikey: APIKEY }
  return sessionCookie ? { ...h, Cookie: sessionCookie } : h
}
const CA_PEM = take('MAXIMO_CA_PEM')
const PIN = take('MAXIMO_CERT_SHA256').replace(/[^0-9a-f]/gi, '').toUpperCase()
const ROOT = new URL((process.env.MAXIMO_URL || '').replace(/\/+$/, '') || 'https://maximo.invalid/maximo')
const API = '/' + (process.env.MAXIMO_API_PATH || '/api').replace(/^\/+|\/+$/g, '')
const PLAIN = ROOT.protocol === 'http:'
const TIMEOUT_MS = Math.min(Math.max(parseInt(process.env.MAXIMO_TIMEOUT_MS || '', 10) || 60000, 1000), 600000)   // 1 s – 10 min
const CONC = Math.max(1, Math.min(16, parseInt(process.env.MAXIMO_CONCURRENCY || '4', 10)))
const SITES = String(process.env.MAXIMO_SITES || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
const ALLOW_WRITE = process.env.MAXIMO_ALLOW_WRITE === '1'     // write tools listed and callable only with this
if (MCP_TOKEN.length < 16) { console.error('maximo-mcp: MCP token missing or too short'); process.exit(1) }
if (!['apikey', 'maxauth', 'basic'].includes(AUTH_MODE)) { console.error('maximo-mcp: MAXIMO_AUTH must be apikey, maxauth or basic'); process.exit(1) }
if (AUTH_MODE === 'apikey' && !APIKEY) { console.error('maximo-mcp: MAXIMO_APIKEY is required'); process.exit(1) }
if (AUTH_MODE !== 'apikey' && !CRED) { console.error(`maximo-mcp: MAXIMO_USER and MAXIMO_PASSWORD are required for ${AUTH_MODE} sign-in`); process.exit(1) }
if (PLAIN && process.env.MAXIMO_ALLOW_HTTP !== '1') { console.error('maximo-mcp: MAXIMO_URL is http:// — set MAXIMO_ALLOW_HTTP=1 to accept an unencrypted connection on an isolated network'); process.exit(1) }

const pem = t => String(t).replace(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/g, (_m, kind, body) =>
  `-----BEGIN ${kind}-----\n${body.replace(/\s+/g, '').match(/.{1,64}/g).join('\n')}\n-----END ${kind}-----\n`)
// Trust: with a pinned fingerprint, the TLS session is opened first and the server certificate compared with the
// pin (plus, if a CA PEM is given, validated against it); only then is the request carrying the API key written
// to that same socket. Without a pin: normal verification against the public CAs (or the given CA PEM).
const agent = PLAIN ? new http.Agent({ keepAlive: true, maxSockets: CONC }) : PIN ? null : new https.Agent({ keepAlive: true, maxSockets: CONC, ...(CA_PEM ? { ca: pem(CA_PEM) } : {}) })
function pinnedSocket(timeoutMs) {
  return new Promise((resolve, reject) => {
    const port = Number(ROOT.port || 443)
    const sock = tls.connect({ host: ROOT.hostname, port, servername: /^[\d.]+$|:/.test(ROOT.hostname) ? undefined : ROOT.hostname, rejectUnauthorized: false, ...(CA_PEM ? { ca: pem(CA_PEM) } : {}) })
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`no TLS answer within ${timeoutMs / 1000}s`)) }, timeoutMs)
    sock.once('error', e => { clearTimeout(timer); reject(e) })
    sock.once('secureConnect', () => {
      clearTimeout(timer)
      const raw = sock.getPeerCertificate()?.raw
      const fp = raw ? crypto.createHash('sha256').update(raw).digest('hex').toUpperCase() : ''
      if (fp !== PIN) { sock.destroy(); return reject(new Error(`Maximo's certificate has CHANGED: it now presents SHA-256 ${(fp.match(/../g) || []).join(':') || 'none'}, not the confirmed one. The API key was not sent. If the certificate was renewed on purpose, confirm the new one in Mosaic (Settings → MCP servers → Edit).`)) }
      if (CA_PEM && !sock.authorized) { sock.destroy(); return reject(new Error(`Maximo's certificate is not signed by the configured CA: ${sock.authorizationError}`)) }
      resolve(sock)
    })
  })
}

// Concurrency limit towards Maximo (a slow Manage server answers bursts with timeouts).
let active = 0; const waiting = []
const slot = () => active < CONC ? (active++, Promise.resolve()) : new Promise(r => waiting.push(r)).then(() => { active++ })
const free = () => { active--; const n = waiting.shift(); if (n) n() }

// Transient failures (Maximo 5xx, a dropped connection) are retried twice with backoff; a timeout, a 4xx and a
// certificate problem are not (they need a person, and repeating a slow query only adds load).
const TRANSIENT = /HTTP 50[0234]\b|ECONNRESET|socket hang up|EPIPE|ECONNREFUSED|other side closed/
async function get(rel, params = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await getOnce(rel, params) }
    catch (e) {
      if (attempt >= 2 || !TRANSIENT.test(e.message) || /CHANGED|not signed|no answer within/.test(e.message)) throw attempt ? new Error(`${e.message} (after ${attempt + 1} attempts)`) : e
      console.log(JSON.stringify({ retry: rel, attempt: attempt + 1, error: e.message.slice(0, 120) }))
      await new Promise(r => setTimeout(r, 300 * 3 ** attempt))
    }
  }
}
function getOnce(rel, params = {}) { return requestOnce('GET', rel, params).then(r => r.json) }
// An attachment's bytes (doclinks). Capped by MAXIMO_ATTACHMENT_MAX_MB (default 20): larger files are not downloaded.
const ATTACH_MAX_BYTES = Math.max(1, Number(process.env.MAXIMO_ATTACHMENT_MAX_MB) || 20) * 1024 * 1024
async function getFile(rel) {
  const r = await requestOnce('GET', rel, {}, {}, undefined, true)
  return r.too_large ? { too_large: true, limit_mb: ATTACH_MAX_BYTES / 1048576 } : { buf: r.buf, mime: r.mime }
}
// One request to Maximo. GET answers 200 with JSON; a write (POST, optionally x-method-override: PATCH) answers
// 200/201/204. Nothing else is ever sent: no DELETE, no other override (enforced here, not only in the tools).
function requestOnce(method, rel, params = {}, extraHeaders = {}, payload, raw = false) {
  if (method !== 'GET' && method !== 'POST') return Promise.reject(new Error(`refused: ${method} is never sent to Maximo`))
  const ov = String(extraHeaders['x-method-override'] || '')
  if (ov && ov.toUpperCase() !== 'PATCH') return Promise.reject(new Error(`refused: x-method-override ${ov} is never sent to Maximo`))
  if (method === 'POST' && !ALLOW_WRITE) return Promise.reject(new Error('refused: writing is not enabled on this connection (MAXIMO_ALLOW_WRITE)'))
  const u = new URL(`${ROOT.pathname.replace(/\/+$/, '')}${API}/${rel.replace(/^\/+/, '')}`, ROOT.origin)
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, String(v))
  if (u.origin !== ROOT.origin) return Promise.reject(new Error('refused: request outside the Maximo server'))
  return slot().then(() => new Promise((resolve, reject) => {
    const t0 = Date.now()
    const sockP = PIN && !PLAIN ? pinnedSocket(Math.min(TIMEOUT_MS, 30000)) : Promise.resolve(null)
    sockP.then(sock => {
    const data = payload === undefined ? null : Buffer.from(JSON.stringify(payload))
    const base = { ...authHeaders(), Accept: raw ? '*/*' : 'application/json', ...extraHeaders, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': String(data.length) } : {}) }
    const opts = sock ? { method, createConnection: () => sock, timeout: TIMEOUT_MS, headers: { ...base, Host: ROOT.host, Connection: 'close' } }
      : { method, agent, timeout: TIMEOUT_MS, headers: base }
    const onRes = res => {
      const chunks = []; let size = 0
      const cap = raw ? ATTACH_MAX_BYTES : 64 * 1024 * 1024
      res.on('data', c => { size += c.length; if (size > cap) { if (raw && res.statusCode === 200) { tooLarge = true; res.destroy(); return } req.destroy(new Error('Maximo answer larger than 64 MB — narrow the query')); return } chunks.push(c) })
      let tooLarge = false
      res.on('close', () => { if (tooLarge) resolve({ status: 200, too_large: true }) })
      res.on('end', () => {
        if (raw && res.statusCode === 200) {
          console.log(JSON.stringify({ file: rel, ms: Date.now() - t0, bytes: size }))
          return resolve({ status: 200, buf: Buffer.concat(chunks), mime: String(res.headers['content-type'] || '').split(';')[0].trim() })
        }
        const body = Buffer.concat(chunks).toString('utf8')
        const sc = [].concat(res.headers['set-cookie'] || []).map(c => String(c).split(';')[0]).filter(c => /^(JSESSIONID|LtpaToken2?)=/i.test(c))
        if (sc.length) sessionCookie = sc.join('; ')
        if (res.statusCode === 401) sessionCookie = ''
        const okCodes = method === 'GET' ? [200] : [200, 201, 204]
        if (!okCodes.includes(res.statusCode)) return reject(new Error(maximoError(res.statusCode, body, `${method === 'GET' ? '' : 'write to '}${rel.split('?')[0]}`)))
        console.log(JSON.stringify({ [method === 'GET' ? 'get' : 'write']: rel, ms: Date.now() - t0, bytes: size, status: res.statusCode }))
        if (!body.trim()) return method === 'GET' ? reject(new Error(`Maximo ${rel}: empty answer`)) : resolve({ status: res.statusCode, json: null, location: res.headers.location })
        try { resolve({ status: res.statusCode, json: JSON.parse(body), location: res.headers.location }) } catch { reject(new Error(`Maximo ${rel}: the answer is not JSON (a login page or proxy in between?)`)) }
      })
    }
    const req = sock ? http.request({ ...opts, host: ROOT.hostname, port: Number(ROOT.port || 443), path: u.pathname + u.search }, onRes)
      : (PLAIN ? http : https).request(u, opts, onRes)
    // Deadline for the whole request (the socket timeout option does not apply to a pre-opened pinned socket).
    const deadline = setTimeout(() => req.destroy(new Error(`Maximo ${rel}: no answer within ${TIMEOUT_MS / 1000}s`)), TIMEOUT_MS)
    req.on('close', () => clearTimeout(deadline))
    req.on('timeout', () => req.destroy(new Error(`Maximo ${rel}: no answer within ${TIMEOUT_MS / 1000}s`)))
    req.on('error', e => reject(/certificate|CHANGED|self.signed|unable to verify/i.test(e.message) ? e : new Error(`Maximo ${rel}: ${e.message}`)))
    req.end(data || undefined)
    }, e => reject(/CHANGED|not signed/.test(e.message) ? e : new Error(`Maximo ${rel}: ${e.message}`))).catch(e => reject(new Error(`Maximo ${rel}: ${e.message}`)))
  }).finally(free))
}

const tools = makeTools({ get, getFile, sites: SITES, extraOs: process.env.MAXIMO_EXTRA_OS || '', allowPeople: process.env.MAXIMO_ALLOW_PEOPLE !== '0' })
// Writes: never retried automatically (a repeated POST could create a second work order); the writer itself
// returns the first result for an identical call within 10 minutes.
const writer = ALLOW_WRITE ? makeWriter({ send: ({ method, rel, params, headers, body }) => requestOnce(method, rel, params, headers, body), get, sites: SITES, extraOs: process.env.MAXIMO_EXTRA_OS || '' }) : null
function eq(a, b) { const x = Buffer.from(a || ''), y = Buffer.from(b || ''); return x.length === y.length && crypto.timingSafeEqual(x, y) }

async function rpc(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mosaic-maximo', version: '1.0.0' } } }
  if (method?.startsWith('notifications/')) return null
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: [
    ...TOOLS.map(t => ({ ...t, annotations: { readOnlyHint: true, openWorldHint: false } })),
    ...(writer ? WRITE_TOOLS.map(t => ({ ...t, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } })) : []),
  ] } }
  if (method === 'tools/call') {
    const t0 = Date.now()
    try {
      const isWrite = WRITE_TOOL_NAMES.has(params?.name)
      if (isWrite && !writer) throw Object.assign(new Error('writing is not enabled on this connection (MAXIMO_ALLOW_WRITE)'), { code: -32602 })
      const out = isWrite ? await writer.call(params?.name, params?.arguments || {}) : await tools.call(params?.name, params?.arguments || {})
      console.log(JSON.stringify({ tool: params?.name, ms: Date.now() - t0, complete: out?.complete }))
      // A file (get_attachment) goes as an MCP embedded resource next to the JSON, never inside it.
      const file = out && typeof out === 'object' ? out.__file : null
      if (file) delete out.__file
      const content = [{ type: 'text', text: JSON.stringify(out) }]
      if (file) content.push({ type: 'resource', resource: { uri: `maximo-attachment:///${encodeURIComponent(file.name)}`, mimeType: file.mime, blob: file.base64 } })
      return { jsonrpc: '2.0', id, result: { content, structuredContent: out } }
    } catch (e) {
      if (e.code === -32602) return { jsonrpc: '2.0', id, error: { code: -32602, message: e.message } }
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
}).listen(PORT, () => console.log(`mosaic-maximo MCP on :${PORT} → ${ROOT.origin}${ROOT.pathname}${API} (sites: ${SITES.join(',') || 'all'}; writes: ${ALLOW_WRITE ? 'enabled, approval in Mosaic' : 'off'})`))
