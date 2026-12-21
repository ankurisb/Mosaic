// tools/ignition-connector/ignition-mcp.mjs — read-only MCP server for an Ignition 8.3 gateway.
//
// Talks to the Mosaic WebDev project in ./webdev (HTTPS, token-checked, GET only). Exposes four read
// tools; there is no write path at all — the WebDev project has no endpoint that writes a tag.
//
//   list_tags                       browse tags under a folder (path, type, unit, history flag, live value)
//   query_alarms / query_alarm_journal  current alarms / alarm history
//   read_tag_values                 current value / quality / timestamp
//   query_tag_history               raw history, cut at max_points with an exact continuation
//   query_tag_history_aggregated    server-side buckets (SimpleAverage, Min, Max, LastValue, …)
//   check_tag_data_quality          bad/uncertain periods and gaps, scanned inside the gateway
//
// Big ranges never come back silently short: every history answer carries
//   completeness: { complete, returned, limit, reasons?, continuation?: { start } }
// which Mosaic's gateway (partialInfo) and compute_oee (readAll) follow page by page.
//
// Transport: MCP Streamable HTTP (JSON responses), POST /mcp. Auth: Authorization: Bearer <token>,
// compared in constant time against the file MCP_TOKEN_FILE. Ignition credentials are read from files:
//   IGNITION_URL (https://ignition:8043), IGNITION_PROJECT (mosaic), IGNITION_KEY_NAME (Mosaic),
//   IGNITION_KEY_FILE (secret part of the API key), IGNITION_CA_FILE (gateway cert to pin).
// Node built-ins only, so what it does on the wire is all here.

import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import crypto from 'node:crypto'

const PORT = parseInt(process.env.PORT || '8811', 10)
const IGN = new URL(process.env.IGNITION_URL || 'https://ignition:8043')
const PROJECT = process.env.IGNITION_PROJECT || 'mosaic'
// Where the endpoints live: the WebDev project (default) or the signed module's mount
// (IGNITION_BASE_PATH=/data/mosaic-connector on 8.3, as the module's install note says).
const BASE = (process.env.IGNITION_BASE_PATH || `/system/webdev/${PROJECT}`).replace(/\/+$/, '')
const KEY_NAME = process.env.IGNITION_KEY_NAME || 'Mosaic'
const read = f => fs.readFileSync(f, 'utf8').trim()
// Secrets: from files (/run/secrets/*, manual install) or from env (Mosaic-managed container, where the
// manager passes encrypted-at-rest values as env). Env values are read once and removed from process.env.
const secret = (envName, fileEnv, file) => {
  const v = process.env[envName]
  if (v != null && v !== '') { delete process.env[envName]; return String(v).trim() }
  return read(process.env[fileEnv] || file)
}
const MCP_TOKEN = secret('MCP_TOKEN', 'MCP_TOKEN_FILE', '/run/secrets/mcp_token')
const IGN_KEY = secret('IGNITION_KEY', 'IGNITION_KEY_FILE', '/run/secrets/ignition_key')
// A PEM pasted into a one-line form field loses its line breaks: rebuild each certificate block.
const pem = t => String(t).replace(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/g, (_m, kind, body) =>
  `-----BEGIN ${kind}-----\n${body.replace(/\s+/g, '').match(/.{1,64}/g).join('\n')}\n-----END ${kind}-----\n`)
// Plain HTTP only when explicitly allowed (many plant gateways run HTTP-only on a private network);
// the API token then crosses that network in clear, so the default stays HTTPS with a pinned CA.
const PLAIN = IGN.protocol === 'http:'
if (PLAIN && process.env.IGNITION_ALLOW_HTTP !== '1') { console.error('ignition-mcp: IGNITION_URL is http:// — set IGNITION_ALLOW_HTTP=1 to accept an unencrypted gateway connection on a private network'); process.exit(1) }
const CA = PLAIN ? null : (process.env.IGNITION_CA_PEM ? pem(process.env.IGNITION_CA_PEM) : fs.readFileSync(process.env.IGNITION_CA_FILE || '/run/secrets/ignition_ca.pem'))
delete process.env.IGNITION_CA_PEM
const TIMEOUT_MS = parseInt(process.env.IGNITION_TIMEOUT_MS || '120000', 10)
if (MCP_TOKEN.length < 16) { console.error('ignition-mcp: MCP token missing or too short'); process.exit(1) }
const agent = PLAIN ? new http.Agent({ keepAlive: true, maxSockets: 4 }) : new https.Agent({ ca: CA, keepAlive: true, maxSockets: 4 })

function eq(a, b) { const x = Buffer.from(a || ''), y = Buffer.from(b || ''); return x.length === y.length && crypto.timingSafeEqual(x, y) }

function ign(endpoint, params) {
  const u = new URL(`${BASE}/${endpoint}`, IGN)
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v))
  return new Promise((resolve, reject) => {
    const req = (PLAIN ? http : https).request(u, { method: 'GET', agent, timeout: TIMEOUT_MS, headers: { 'X-Ignition-API-Token': `${KEY_NAME}:${IGN_KEY}`, Accept: 'application/json' } }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        if (res.statusCode !== 200) return reject(new Error(`Ignition ${endpoint}: HTTP ${res.statusCode} ${body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 700)}`))
        try { resolve(JSON.parse(body)) } catch { reject(new Error(`Ignition ${endpoint}: response is not JSON`)) }
      })
    })
    req.on('timeout', () => req.destroy(new Error(`Ignition ${endpoint}: no answer within ${TIMEOUT_MS / 1000}s`)))
    req.on('error', reject)
    req.end()
  })
}

// Times: epoch ms, ISO 8601, or relative to now ("now", "now-1h", "-30m", "now-2d"; units s m h d w).
const UNIT = { s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7, w: 6.048e8 }
const ms = v => {
  if (typeof v === 'number') return v
  const sv = String(v).trim()
  const n = Number(sv); if (Number.isFinite(n) && /^\d+$/.test(sv)) return n
  const rel = /^(?:now)?\s*(?:([+-])\s*(\d+(?:\.\d+)?)\s*([smhdw]))?$/i.exec(sv)
  if (rel && (sv.toLowerCase().startsWith('now') || rel[1])) return Date.now() + (rel[1] ? (rel[1] === '-' ? -1 : 1) * Number(rel[2]) * UNIT[rel[3].toLowerCase()] : 0)
  const t = Date.parse(sv); if (!Number.isFinite(t)) throw new Error(`not a time: ${v} (use ISO 8601, epoch ms, or now / now-1h / -30m)`)
  return t
}
const pathsOf = (a, max = 20) => { const p = a.paths ?? a.tag_paths ?? a.path; const arr = Array.isArray(p) ? p : p ? [p] : []; if (!arr.length) throw new Error('paths is required'); if (arr.length > max) throw new Error(`at most ${max} tags per call — split into several calls, or use screen_fleet_tags / list_tags (which returns live values) for many machines`); return arr.map(String) }

const AGGS = ['Average', 'SimpleAverage', 'Minimum', 'Maximum', 'MinMax', 'LastValue', 'Sum', 'Count', 'Range', 'Variance', 'StdDev', 'DurationOn', 'DurationOff', 'CountOn', 'CountOff']
const TOOLS = [
  { name: 'list_tags', description: 'List the tags under a folder of the Ignition tag provider (recursive): full path, data type, engineering unit, whether history is recorded, and the live value.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Folder to browse, e.g. "[default]Plant/Line1". Default: every tag provider except System (Edge gateways call theirs [edge]); the result lists the providers found.' },
      limit: { type: 'integer', minimum: 1, maximum: 20000, description: 'Most tags to return (default 5000, max 20000); the result says complete:false when cut.' } } } },
  { name: 'read_tag_values', description: 'Read the current value, quality and timestamp of up to 100 tags (list_tags on a folder also returns live values for every tag under it).',
    inputSchema: { type: 'object', properties: { paths: { type: 'array', maxItems: 100, items: { type: 'string' }, description: 'Full tag paths, e.g. "[default]Plant/Line1/VMC-89/SpindleTemp".' } }, required: ['paths'] } },
  { name: 'query_tag_history', description: 'Raw recorded history of up to 20 tags between start and end (ISO time or epoch ms). Returns at most max_points values per call; when the range holds more, completeness.complete is false and completeness.continuation gives the start of the next page — call again with it to get the rest. For long ranges of fast tags prefer query_tag_history_aggregated.',
    inputSchema: { type: 'object', properties: {
      paths: { type: 'array', maxItems: 20, items: { type: 'string' } }, start: { type: 'string', description: 'ISO 8601 or epoch ms' }, end: { type: 'string', description: 'ISO 8601 or epoch ms' },
      max_points: { type: 'integer', minimum: 0, maximum: 100000, description: 'Values per call (default 10000, 0 = the maximum, 100000).' } }, required: ['paths', 'start', 'end'] } },
  { name: 'query_tag_history_aggregated', description: 'History aggregated by the Ignition historian into fixed time buckets (e.g. hourly Average, Maximum). Cheap for months of 1-second data.',
    inputSchema: { type: 'object', properties: {
      paths: { type: 'array', maxItems: 20, items: { type: 'string' } }, start: { type: 'string' }, end: { type: 'string' },
      interval_minutes: { type: 'number', minimum: 0.0167, description: 'Bucket size in minutes (default 60).' },
      aggregation: { type: 'string', enum: AGGS, description: 'PctBad/PctGood do not reflect stored sample quality on Ignition 8.3.11 — use check_tag_data_quality for quality. Default SimpleAverage (mean of recorded values). "Average" is Ignition\'s time-weighted mean; in 8.3.11 it is wrong in the last bucket when data stops before the window end, and returns 0 on very large windows (the connector detects the zeros and falls back, with a warning).' },
      max_buckets: { type: 'integer', minimum: 1, maximum: 100000, description: 'Default 10000.' } }, required: ['paths', 'start', 'end'] } },
  { name: 'check_tag_data_quality', description: 'Data-quality report for up to 5 tags over a range, computed inside the gateway from the quality flag of every recorded sample: sample counts (good / bad / uncertain), each period of Bad or Uncertain data, and each gap with no data longer than max_gap_s (default: 5 × the tag\'s typical interval, at least 10 s). Use this — not PctBad/PctGood aggregates, which do not reflect stored quality on this historian, and not hourly counts, which cannot see Bad data.',
    inputSchema: { type: 'object', properties: {
      paths: { type: 'array', maxItems: 5, items: { type: 'string' } }, start: { type: 'string' }, end: { type: 'string' },
      max_gap_s: { type: 'number', minimum: 1, description: 'Report gaps longer than this many seconds.' } }, required: ['paths', 'start', 'end'] } },
  { name: 'query_alarms', description: 'Current alarms on the gateway (its live alarm table: active ones, and recently cleared or acknowledged ones still held): source tag, alarm name, priority, state, active/cleared/ack times and the value that triggered it. Filter by source (wildcards, e.g. "*Plant/CHE/*"), priority (Diagnostic, Low, Medium, High, Critical) and state (ActiveUnacked, ActiveAcked, ClearUnacked, ClearAcked).',
    inputSchema: { type: 'object', properties: {
      source: { type: 'string', description: 'Source path filter with * wildcards, e.g. "*Plant/CHE/*" or "*SpindleTemp*".' },
      priority: { type: 'string', description: 'Comma-separated priorities.' }, state: { type: 'string', description: 'Comma-separated states.' },
      limit: { type: 'integer', minimum: 1, maximum: 10000 } } } },
  { name: 'query_alarm_journal', description: 'Alarm HISTORY from the gateway\'s alarm journal for a time range: every alarm event with source, name, priority, state and active/cleared/ack times, newest first. Use for "which alarms were most frequent / longest / unacknowledged over a period". Pages with a continuation when more than limit events.',
    inputSchema: { type: 'object', properties: {
      start: { type: 'string', description: 'ISO 8601 or epoch ms' }, end: { type: 'string', description: 'ISO 8601 or epoch ms' },
      source: { type: 'string' }, priority: { type: 'string' }, state: { type: 'string' },
      journal: { type: 'string', description: 'Journal name when the gateway has several.' },
      limit: { type: 'integer', minimum: 1, maximum: 10000 } }, required: ['start', 'end'] } },
]

async function callTool(name, a = {}) {
  switch (name) {
    case 'list_tags': return ign('tags', { path: a.path || '', limit: a.limit })
    case 'read_tag_values': return ign('read', { paths: pathsOf(a, 100) })
    case 'query_tag_history': {
      const mp = a.max_points == null ? 10000 : Number(a.max_points) === 0 ? 100000 : Math.min(100000, Math.max(1, Number(a.max_points)))
      return ign('hist', { paths: pathsOf(a), start: ms(a.start), end: ms(a.end), max_points: mp, mode: 'raw' })
    }
    case 'query_tag_history_aggregated': {
      const agg = a.aggregation || 'SimpleAverage'
      if (!AGGS.includes(agg)) throw new Error(`aggregation must be one of ${AGGS.join(', ')}`)
      const iv = Math.max(1, Math.round(Number(a.interval_minutes ?? 60) * 60))
      return ign('hist', { paths: pathsOf(a), start: ms(a.start), end: ms(a.end), mode: 'agg', interval_s: iv, agg, max_points: Math.min(100000, Number(a.max_buckets ?? 10000)) })
    }
    case 'query_alarms': return ign('alarms', { mode: 'status', source: a.source, priority: a.priority, state: a.state, limit: a.limit })
    case 'query_alarm_journal': return ign('alarms', { mode: 'journal', start: ms(a.start), end: ms(a.end), source: a.source, priority: a.priority, state: a.state, journal: a.journal, limit: a.limit })
    case 'check_tag_data_quality': {
      const p = pathsOf(a); if (p.length > 5) throw new Error('at most 5 tags per quality check')
      return ign('hist', { paths: p, start: ms(a.start), end: ms(a.end), mode: 'scan', max_gap_s: a.max_gap_s })
    }
    default: throw Object.assign(new Error(`unknown tool ${name}`), { code: -32602 })
  }
}

async function rpc(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mosaic-ignition', version: '1.0.0' } } }
  if (method?.startsWith('notifications/')) return null
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
  if (method === 'tools/call') {
    const t0 = Date.now()
    try {
      const out = await callTool(params?.name, params?.arguments || {})
      console.log(JSON.stringify({ tool: params?.name, ms: Date.now() - t0, returned: out?.completeness?.returned, complete: out?.completeness?.complete }))
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out } }
    } catch (e) {
      if (e.code === -32602) return { jsonrpc: '2.0', id, error: { code: -32602, message: e.message } }
      console.log(JSON.stringify({ tool: params?.name, ms: Date.now() - t0, error: e.message }))
      return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: e.message }] } }
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } }
}

http.createServer((req, res) => {
  if (req.url === '/healthz') { res.writeHead(200).end('ok'); return }
  if (!req.url.startsWith('/mcp')) { res.writeHead(404).end(); return }
  const auth = req.headers.authorization || ''
  if (!eq(auth.replace(/^Bearer\s+/i, ''), MCP_TOKEN)) { res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}'); return }
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return }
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
}).listen(PORT, () => console.log(`mosaic-ignition MCP on :${PORT} → ${IGN.origin}${BASE}`))
