// Managed Litmus Edge connector built on Litmus Automation's official MCP server
// (ghcr.io/litmusautomation/litmus-mcp-server). The server is stateless: every request carries the Litmus
// Edge address and credentials as HTTP headers. Mosaic wraps it so that:
//   * the Litmus Edge credentials never reach the AI or the container: Mosaic stores them encrypted and adds
//     them as headers to each request it makes to the sidecar (lib/mcp-gateway);
//   * the Litmus Edge certificate is pinned. The sidecar gets the certificate chain an administrator confirmed
//     as its ONLY trust anchor (REQUESTS_CA_BUNDLE / SSL_CERT_FILE), so its own verification is real; Mosaic
//     re-checks the fingerprint before each session; and any `tls_warning` in a reply (the server's fallback
//     of retrying without verification) is treated as a failure, never as data;
//   * a curated read-only policy: DeviceHub/tag reads, live values, DataHub history, digital-twin reads and
//     system events are allowed; everything that creates/changes/deletes, runs containers, captures packets,
//     reads network/firewall details, drives Litmus Edge Manager, the generic SDK tools, and the server-info
//     tool (it can download and install a CLI) is blocked;
//   * routing arguments (Litmus Edge Manager bridge ids, NATS host/port) are stripped, so a call can never be
//     redirected to another machine.

import tls from 'node:tls'
import net from 'node:net'
import crypto from 'node:crypto'
import type { ToolDecision } from './mcp-policy'

export const LITMUS_CATALOG_ID = 'litmus'

/** Pre-approved read tools (Litmus MCP server 1.5.0; names verified against its tool list). */
export const LITMUS_READ_TOOLS = new Set([
  'get_litmusedge_driver_list', 'get_devicehub_devices', 'get_device_connection_status',
  'get_devicehub_device_tags', 'get_current_value_of_devicehub_tag', 'get_tag_status', 'get_all_tags_status',
  'get_litmusedge_friendly_name', 'get_cloud_activation_status',
  'list_nats_topics', 'get_current_value_from_topic', 'get_multiple_values_from_topic',
  'get_historical_data_from_influxdb', 'list_influxdb_measurements', 'get_device_historical_data',
  'query_tag_data', 'get_tag_statistics', 'get_device_data_for_inference',
  'list_digital_twin_models', 'list_digital_twin_instances', 'list_static_attributes', 'list_dynamic_attributes',
  'list_transformations', 'get_digital_twin_hierarchy',
  'get_system_events', 'get_system_event_stats',
])
export function litmusDecision(tool: string): ToolDecision { return LITMUS_READ_TOOLS.has(tool) ? 'allow' : 'block' }

/** Arguments Mosaic removes before a call (and hides from the AI): they route the call elsewhere. */
export const LITMUS_STRIPPED_ARGS = ['project_id', 'lem_device_id', 'device_id', 'nats_source', 'nats_port']
export function litmusArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(args || {}) }
  for (const k of LITMUS_STRIPPED_ARGS) delete out[k]
  return out
}

/** Settings an administrator enters (stored encrypted). */
export interface LitmusCfg {
  url: string                 // https://host[:port] as entered
  host: string                // host the sidecar uses (the certificate's name if tlsName is set)
  port: number
  address: string             // what Mosaic connects to for checks (URL host: name or IP)
  tlsName?: string            // certificate name to use when the URL is an IP the certificate does not cover
  clientId: string
  clientSecret: string
  dbUser?: string
  dbPassword?: string
  natsToken?: string
  certSha256: string          // confirmed leaf certificate fingerprint (hex, upper case, no separators)
  caPem?: string              // optional company root CA (when the edge does not send its full chain)
}
export const normFp = (s: string | null | undefined) => String(s || '').replace(/[^0-9a-f]/gi, '').toUpperCase()

export function parseLitmusUrl(raw: string): { host: string; port: number; url: string } {
  const s = String(raw || '').trim().replace(/\/+$/, '')
  const m = /^https:\/\/(\[[0-9a-f:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(s)
  if (!m) throw new Error('The Litmus Edge URL must be https://host or https://host:port (HTTPS only, no path).')
  const port = m[2] ? Number(m[2]) : 443
  if (!(port > 0 && port < 65536)) throw new Error('Invalid port in the Litmus Edge URL.')
  return { host: m[1].replace(/^\[|\]$/g, ''), port, url: s }
}

export function litmusCfgFromValues(v: Record<string, string>): LitmusCfg {
  const u = parseLitmusUrl(v.LITMUS_URL || '')
  const tlsName = String(v.LITMUS_TLS_NAME || '').trim().toLowerCase() || undefined
  if (tlsName && !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(tlsName)) throw new Error('The certificate name must be a DNS name.')
  return {
    url: u.url, address: u.host, port: u.port, host: tlsName || u.host, tlsName,
    clientId: String(v.LITMUS_CLIENT_ID || '').trim(),
    clientSecret: String(v.LITMUS_CLIENT_SECRET || ''),
    dbUser: String(v.LITMUS_DB_USER || '').trim() || undefined,
    dbPassword: v.LITMUS_DB_PASSWORD || undefined,
    natsToken: v.LITMUS_NATS_TOKEN || undefined,
    certSha256: normFp(v.LITMUS_CERT_SHA256),
    caPem: String(v.LITMUS_CA_PEM || '').trim() || undefined,
  }
}

/** The headers the Litmus MCP server reads per request. Certificate verification is always on. */
export function litmusHeaders(c: LitmusCfg): Record<string, string> {
  const hostPart = net.isIPv6(c.host) ? `[${c.host}]` : c.host
  const h: Record<string, string> = {
    EDGE_URL: `https://${hostPart}${c.port === 443 ? '' : `:${c.port}`}`,
    EDGE_API_CLIENT_ID: c.clientId,
    EDGE_API_CLIENT_SECRET: c.clientSecret,
    VALIDATE_CERTIFICATE: 'true',
    INFLUX_HOST: c.host, INFLUX_PORT: '8086', INFLUX_DB_NAME: 'tsdata',
    NATS_SOURCE: c.host, NATS_PORT: '4222',
  }
  if (c.dbUser) h.INFLUX_USERNAME = c.dbUser
  if (c.dbPassword) h.INFLUX_PASSWORD = c.dbPassword
  if (c.natsToken) h.NATS_PASSWORD = c.natsToken
  return h
}

/** The server marks data that crossed an unverified channel with `tls_warning`; Mosaic never accepts it. */
export function tlsWarningIn(text: string): boolean { return /"tls_warning"\s*:|TLS certificate verification FAILED/i.test(text || '') }

// ── Certificate reading (server side, before the sidecar is involved) ──────────────────────────────────
export interface EdgeCert {
  sha256: string              // leaf, hex upper
  subject: string
  issuer: string
  names: string[]             // DNS names and IPs the leaf covers (SAN; CN if no SAN)
  validFrom: string
  validTo: string
  selfSigned: boolean
  chainPem: string[]          // leaf first, as presented
  coversAddress: boolean      // the address/name used is on the certificate
}
const pem = (der: Buffer) => `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')}\n-----END CERTIFICATE-----\n`

function namesOf(cert: tls.PeerCertificate): string[] {
  const out: string[] = []
  for (const part of String(cert.subjectaltname || '').split(/,\s*/)) {
    const m = /^(DNS|IP Address):(.+)$/.exec(part.trim()); if (m) out.push(m[2].trim().toLowerCase())
  }
  if (!out.length && cert.subject?.CN) out.push(String(cert.subject.CN).toLowerCase())
  return out
}
export function nameCovers(names: string[], host: string): boolean {
  const h = host.toLowerCase()
  return names.some(n => n === h || (n.startsWith('*.') && h.endsWith(n.slice(1)) && h.split('.').length === n.split('.').length))
}

/** Read the certificate Litmus Edge presents (no trust decision; that is the pin). */
export function readEdgeCert(address: string, port: number, opts: { servername?: string; timeoutMs?: number } = {}): Promise<EdgeCert> {
  return new Promise((resolve, reject) => {
    const servername = opts.servername || (net.isIP(address) ? undefined : address)
    const sock = tls.connect({ host: address, port, servername, rejectUnauthorized: false, timeout: opts.timeoutMs ?? 8000 })
    const fail = (e: Error) => { sock.destroy(); reject(e) }
    sock.once('timeout', () => fail(new Error(`no TLS answer from ${address}:${port} within ${Math.round((opts.timeoutMs ?? 8000) / 1000)} s`)))
    sock.once('error', fail)
    sock.once('secureConnect', () => {
      const leaf = sock.getPeerCertificate(true)
      if (!leaf || !leaf.raw) return fail(new Error('the server presented no certificate'))
      const chain: Buffer[] = []
      let cur: tls.DetailedPeerCertificate | undefined = leaf
      const seen = new Set<string>()
      while (cur && cur.raw && !seen.has(cur.fingerprint256)) { seen.add(cur.fingerprint256); chain.push(cur.raw); cur = cur.issuerCertificate }
      const names = namesOf(leaf)
      const host = opts.servername || address
      resolve({
        sha256: crypto.createHash('sha256').update(leaf.raw).digest('hex').toUpperCase(),
        subject: Object.entries(leaf.subject || {}).map(([k, v]) => `${k}=${v}`).join(', '),
        issuer: Object.entries(leaf.issuer || {}).map(([k, v]) => `${k}=${v}`).join(', '),
        names, validFrom: leaf.valid_from, validTo: leaf.valid_to,
        selfSigned: JSON.stringify(leaf.subject) === JSON.stringify(leaf.issuer),
        chainPem: chain.map(pem),
        coversAddress: nameCovers(names, host),
      })
      sock.end()
    })
  })
}

/** Would a client that trusts only `trustPem` accept this server under `servername`? (What the sidecar will see.) */
export function verifiesWith(address: string, port: number, servername: string, trustPem: string, timeoutMs = 8000): Promise<{ ok: boolean; reason?: string }> {
  return new Promise(resolve => {
    const sock = tls.connect({ host: address, port, servername: net.isIP(servername) ? undefined : servername, ca: trustPem, rejectUnauthorized: true, timeout: timeoutMs,
      checkServerIdentity: (h, cert) => tls.checkServerIdentity(servername, cert) })
    const done = (r: { ok: boolean; reason?: string }) => { sock.destroy(); resolve(r) }
    sock.once('secureConnect', () => done({ ok: true }))
    sock.once('timeout', () => done({ ok: false, reason: 'timeout' }))
    sock.once('error', e => done({ ok: false, reason: (e as NodeJS.ErrnoException).code || e.message }))
  })
}

/** The trust file given to the sidecar: the presented chain (leaf first) plus an optional company root CA. */
export function trustBundle(cert: EdgeCert, caPem?: string): string {
  const parts = [...cert.chainPem]
  if (caPem && /-----BEGIN CERTIFICATE-----/.test(caPem)) parts.push(caPem.trim() + '\n')
  return parts.join('')
}

export class LitmusSetupError extends Error {}

/** Re-check the pin before a session: the certificate must be the one an administrator confirmed. */
const checked = new Map<string, number>()
export function _resetLitmusChecks() { checked.clear() }
export async function ensureLitmusPin(connId: string, c: LitmusCfg, read: (c: LitmusCfg) => Promise<EdgeCert> = x => readEdgeCert(x.address, x.port, { servername: x.tlsName })): Promise<void> {
  if (!c.certSha256) throw new LitmusSetupError('No Litmus Edge certificate has been confirmed for this connection. Open it under Settings → MCP servers → Edit and confirm the certificate.')
  const at = checked.get(connId)
  if (at && Date.now() - at < 10 * 60_000) return
  let cert: EdgeCert
  try { cert = await read(c) }
  catch (e) { throw new LitmusSetupError(`Could not reach Litmus Edge at ${c.url}: ${(e as Error).message}. Check that it is running and that port ${c.port} is open from the Mosaic server.`) }
  if (cert.sha256 !== c.certSha256) {
    checked.delete(connId)
    throw new LitmusSetupError(`Litmus Edge's certificate has CHANGED (now ${cert.sha256.slice(0, 16)}…; confirmed ${c.certSha256.slice(0, 16)}…). Mosaic will not connect until an administrator checks it with whoever runs Litmus Edge and confirms the new one (Settings → MCP servers → Edit → Read certificate). It may be a renewal, or a different machine answering at this address.`)
  }
  checked.set(connId, Date.now())
}
export function forgetLitmusPin(connId: string) { checked.delete(connId) }

/** Tools that read live values over Litmus Edge's NATS (4222). NATS requires a login (auth_required on 4.4.3):
 *  without a token the server drops the connection and each of these waits out a 30 s timeout, so they are
 *  hidden and refused when no token is configured. Current values then come from DataHub (stored every second). */
export const LITMUS_NATS_TOOLS = new Set(['list_nats_topics', 'get_current_value_from_topic', 'get_multiple_values_from_topic', 'get_current_value_of_devicehub_tag'])
export const litmusHasNats = (vals: Record<string, string>) => !!String(vals.LITMUS_NATS_TOKEN || '').trim()
export const LITMUS_NO_NATS_MSG = 'Live topics are not configured on this Litmus Edge connection (no NATS token), so this tool is unavailable. Take the current value as the latest stored point instead: get_device_data_for_inference with time_range "5m", sample_size 1 and include_statistics false (all tags of a device), or query_tag_data for one tag; give the timestamp with the value.'

export const LITMUS_PROMPT = 'Litmus Edge (official Litmus MCP server): Mosaic supplies the Litmus Edge address and credentials, so never pass project_id, lem_device_id, device_id, nats_source or nats_port. '
  + 'Find devices with get_devicehub_devices and their tags with get_devicehub_device_tags. Current values: if get_current_value_of_devicehub_tag is listed use it; otherwise use the latest stored point from get_device_data_for_inference (time_range "5m", sample_size 1, include_statistics false) and give its timestamp. '
  + 'History: get_historical_data_from_influxdb (measurement = the device measurement from list_influxdb_measurements, up to 100,000 records) for long or dense windows, query_tag_data (max 500 records) for short ones, get_tag_statistics for min/max/average; DataHub keeps a limited window on the edge, so say how far back data goes. '
  + 'If a device or tag has no history, say that DataHub storage may be off for it rather than guessing.'

/** Everything the sidecar needs for a VERIFIED connection, checked before it is started: the presented
 *  certificate must be the confirmed one, and a client trusting only the resulting trust file must accept
 *  the server under the name the sidecar will use. Throws LitmusSetupError with the exact fix otherwise. */
export async function litmusSidecarExtras(vals: Record<string, string>, read: typeof readEdgeCert = readEdgeCert, verify: typeof verifiesWith = verifiesWith,
  lookup: (h: string) => Promise<string> = async h => (await (await import('node:dns')).promises.lookup(h)).address): Promise<{ trust_pem: string; extra_hosts?: Array<{ name: string; ip: string }>; trust_dirs: string[] }> {
  let c: LitmusCfg
  try { c = litmusCfgFromValues(vals) } catch (e) { throw new LitmusSetupError((e as Error).message) }
  if (!c.certSha256) throw new LitmusSetupError('Read the Litmus Edge certificate and confirm its fingerprint before saving.')
  let cert: EdgeCert
  try { cert = await read(c.address, c.port, { servername: c.tlsName }) }
  catch (e) { throw new LitmusSetupError(`Could not reach Litmus Edge at ${c.url}: ${(e as Error).message}`) }
  if (cert.sha256 !== c.certSha256) throw new LitmusSetupError(`The certificate Litmus Edge presents now (${cert.sha256.slice(0, 16)}…) is not the one confirmed (${c.certSha256.slice(0, 16)}…). Read it again and check it with the Litmus Edge administrator.`)
  if (!nameCovers(cert.names, c.host)) {
    throw new LitmusSetupError(`Litmus Edge's certificate is for ${cert.names.join(', ') || cert.subject}, not "${c.host}". Enter one of those names as "Name on the certificate" (Mosaic maps it to ${c.address}), or install a certificate that covers ${c.host}.`)
  }
  const trust_pem = trustBundle(cert, c.caPem)
  const v = await verify(c.address, c.port, c.host, trust_pem)
  if (!v.ok) {
    const chainIssue = /UNABLE_TO_GET_ISSUER|UNABLE_TO_VERIFY_LEAF|SELF_SIGNED_CERT_IN_CHAIN|CERT_UNTRUSTED/i.test(v.reason || '')
    throw new LitmusSetupError(chainIssue
      ? `Litmus Edge's certificate is issued by ${cert.issuer}, but it does not send that issuer's certificate. Paste your company's root CA certificate (PEM) into "Company root CA" and try again.`
      : `A client that trusts only this certificate could not verify Litmus Edge as "${c.host}" (${v.reason}).`)
  }
  let extra_hosts: Array<{ name: string; ip: string }> | undefined
  if (c.tlsName) {
    let ip = c.address
    if (!net.isIP(ip)) { try { ip = await lookup(c.address) } catch { throw new LitmusSetupError(`Could not resolve ${c.address}.`) } }
    extra_hosts = [{ name: c.tlsName, ip }]
  }
  // The official server runs litmus-cli (Go) with a clean environment, so SSL_CERT_FILE never reaches it: it uses
  // the system store, fails on the edge certificate and is retried unverified (tls_warning). Mounting the trust
  // file as /etc/ssl/certs makes the CLI verify against exactly the confirmed certificate too.
  return { trust_pem, ...(extra_hosts ? { extra_hosts } : {}), trust_dirs: ['/etc/ssl/certs'] }
}

// ── Completeness of Litmus history replies ─────────────────────────────────────────────────────────────────
// The official server's history tools say nothing when they hit their record limit (verified in its source,
// LitmusMCPServer 1.5.0):
//   query_tag_data                    ORDER BY time DESC LIMIT ≤500   → keeps the NEWEST records; the window start is missing
//   get_historical_data_from_influxdb SELECT * … LIMIT n (no order)   → keeps the OLDEST records (all tags mixed); the newest are missing
//   get_device_historical_data        same as above, per matched measurement, and the device name is FUZZY-matched
// A reply whose record count reaches the limit is therefore marked incomplete, with the span it does cover.

export interface LitmusPartial { returned: number; limit: number; reason: string; covers?: { from: string; to: string }; how_to_get_all: string }

const LIMITS: Record<string, { def: number; max: number; keeps: 'newest' | 'oldest' }> = {
  query_tag_data: { def: 500, max: 500, keeps: 'newest' },
  get_historical_data_from_influxdb: { def: 10000, max: 100000, keeps: 'oldest' },
  get_device_historical_data: { def: 1000, max: 100000, keeps: 'oldest' },
}

function spanOf(rows: unknown): { from: string; to: string } | undefined {
  if (!Array.isArray(rows) || !rows.length) return undefined
  let lo = Infinity, hi = -Infinity, loS = '', hiS = ''
  for (const r of rows) {
    const t = (r as { time?: unknown })?.time
    const ms = typeof t === 'number' ? (t > 1e14 ? t / 1e6 : t) : Date.parse(String(t))
    if (!Number.isFinite(ms)) continue
    if (ms < lo) { lo = ms; loS = new Date(ms).toISOString() }
    if (ms > hi) { hi = ms; hiS = new Date(ms).toISOString() }
  }
  return loS ? { from: loS, to: hiS } : undefined
}

/** The limit actually applied: the server echoes its query for some tools ("… LIMIT 10000"); otherwise
 *  the requested limit clamped the way the server clamps it. */
function effectiveLimit(tool: string, args: Record<string, unknown>, query?: unknown): number {
  const m = typeof query === 'string' ? /\bLIMIT\s+(\d+)/i.exec(query) : null
  if (m) return Number(m[1])
  const L = LIMITS[tool]
  const req = Number(args.limit)
  return Math.min(Number.isFinite(req) && req > 0 ? Math.floor(req) : L.def, L.max)
}

const HOW_ALL = {
  newest: 'Only the NEWEST records of the window came back (this tool returns at most 500), so the start of the window is missing. For min/max/average/count use get_tag_statistics (computed by DataHub over the whole window); for every point use get_historical_data_from_influxdb with time_range covering the window and limit up to 100000, and check it is not cut off too.',
  oldest: 'Only the OLDEST records of the window came back (the limit was reached and Litmus returns the earliest rows first), so the most recent data is missing: do not report any value from this as the latest. Raise limit (max 100000) or shorten time_range, or use get_tag_statistics for min/max/average/count.',
}

/** null when the reply is complete; otherwise what came back, the limit, the span covered and how to get all of it. */
export function litmusPartial(tool: string, args: Record<string, unknown>, value: unknown): LitmusPartial | null {
  const L = LIMITS[tool]
  if (!L || !value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  if (tool === 'get_device_historical_data') {
    const results = Array.isArray(v.results) ? v.results as Array<Record<string, unknown>> : []
    const lim = effectiveLimit(tool, args)
    const cut = results.filter(r => Number(r.count) >= lim)
    if (!cut.length) return null
    return { returned: Number(cut[0].count), limit: lim, reason: `record limit reached for ${cut.map(r => String(r.measurement)).join(', ')}`, covers: spanOf(cut[0].data), how_to_get_all: HOW_ALL.oldest }
  }
  const count = Number(v.count ?? (Array.isArray(v.data) ? v.data.length : NaN))
  if (!Number.isFinite(count)) return null
  const lim = effectiveLimit(tool, args, v.query)
  if (count < lim) return null
  return { returned: count, limit: lim, reason: `record limit reached (${lim})`, covers: spanOf(v.data), how_to_get_all: HOW_ALL[L.keeps] }
}

/** get_device_historical_data fuzzy-matches the device name (difflib, cutoff 0.35): a name that is not a device
 *  can return ANOTHER device's data. Warn when no matched measurement is exactly "<device_query>.<id>". */
export function litmusFuzzyWarning(tool: string, args: Record<string, unknown>, value: unknown): string | null {
  if (tool !== 'get_device_historical_data' || !value || typeof value !== 'object') return null
  const q = String(args.device_query || '').trim().toLowerCase()
  const matched = Array.isArray((value as Record<string, unknown>).matched_measurements) ? (value as { matched_measurements: unknown[] }).matched_measurements.map(String) : []
  if (!q || !matched.length) return null
  const exact = matched.some(m => m.toLowerCase() === q || m.toLowerCase().startsWith(q + '.'))
  return exact ? null : `NAME NOT MATCHED: no device is named "${args.device_query}". Litmus matched it loosely to ${matched.slice(0, 5).join(', ')}. This data is NOT for "${args.device_query}": do not present it as such. Check the device list (get_devicehub_devices) and ask which device is meant.`
}
