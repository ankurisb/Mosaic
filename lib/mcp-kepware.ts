// lib/mcp-kepware.ts
// First-class PTC Kepware (Kepware Server 6.x/7.x, KEPServerEX, Kepware Edge) connector.
//
// Kepware turns many shop-floor protocols (Modbus, Siemens S7, Rockwell EtherNet/IP, Mitsubishi,
// BACnet, MTConnect, OPC DA, ...) into one tag namespace: Channel › Device › [Group ›] Tag. Mosaic
// reads that namespace, never the machines, so any device a site onboards in Kepware is readable
// with no protocol-specific code here. Two Kepware interfaces are used, both read-only:
//
//   * OPC UA (values, browse, history): the managed OPC Foundation MCP server, exactly as the
//     'opcua' connector (lib/mcp-opcua): Mosaic opens the session with the login stored encrypted,
//     pins the server certificate, and only read tools are allowed. A Kepware connection IS an
//     OPC UA connection plus the Configuration API below.
//   * Configuration API (HTTPS REST, default port 57512): the project's channels, devices and tags
//     with driver, address, data type and scan rate; the event log; device settings that decide
//     whether a value can be trusted. This client sends GET requests only, refuses /admin paths
//     (user and licence management), and sends credentials only to the certificate an administrator
//     confirmed (SHA-256 pin, checked on the TLS handshake before any request is written).
//
// Findings from the Kepware 7.1 lab (Dec 2026) that the health check turns into warnings:
//   1. A Modbus device addressed at the Kepware machine itself (127.0.0.1, localhost or the server's
//      own IP) runs in "server" mode: Kepware serves its own empty memory, so tags read 0 with GOOD
//      quality. Wrong data that looks healthy.
//   2. 32-bit values (Float, Long, DWord) on Modbus depend on word order (DEVICE_FIRST_WORD_LOW). A
//      mismatch with the PLC gives a valid-looking but wrong number (21.5 read as 0.0) with GOOD
//      quality. Mosaic flags float values that look like a word-order mismatch.
//   3. Devices set to "Simulated" return generated values with GOOD quality.
//   4. The demo licence stops drivers after 2 hours; time-limited licences are reported from the
//      event log so an outage is not mistaken for a machine stop.
//   5. Anonymous OPC UA login, and Kepware's built-in "Anonymous Clients" group, can write tags.

import tls from 'node:tls'
import net from 'node:net'
import http from 'node:http'
import crypto from 'node:crypto'

export const KEPWARE_CATALOG_ID = 'kepware'

/** Catalog ids whose values come through the managed OPC UA MCP server (session, pinning, read policy). */
export function isOpcUaCatalog(id?: string | null): boolean {
  return id === 'opcua' || id === KEPWARE_CATALOG_ID
}

// ── Settings ─────────────────────────────────────────────────────────────────
export interface KepwareCfg {
  url: string            // https://host:57512 (base; /config/v1 is added)
  host: string
  port: number
  username: string
  password: string
  certSha256: string     // confirmed Configuration API certificate (SHA-256, upper-case hex, no colons)
}

export class KepwareSetupError extends Error {}

export const normSha256 = (s?: string | null) => String(s || '').replace(/[^0-9a-f]/gi, '').toUpperCase()

export function parseKepwareUrl(raw: string): { url: string; host: string; port: number } {
  let s = String(raw || '').trim()
  if (!s) throw new KepwareSetupError('No Kepware Configuration API address. Enter it as https://<kepware-host>:57512.')
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`
  let u: URL
  try { u = new URL(s) } catch { throw new KepwareSetupError(`"${raw}" is not a valid address. Use https://<kepware-host>:57512.`) }
  if (u.protocol !== 'https:') throw new KepwareSetupError('The Configuration API must be reached over HTTPS (port 57512 by default). Plain HTTP (57412) would send the Kepware login unencrypted; keep "Allow insecure communications" off in Kepware.')
  const port = Number(u.port || 57512)
  return { url: `https://${u.hostname.includes(':') ? `[${u.hostname}]` : u.hostname}:${port}`, host: u.hostname.replace(/^\[|\]$/g, ''), port }
}

export const hasConfigApi = (v: Record<string, string>) => !!String(v.KEPWARE_CONFIG_URL || '').trim()

/** The backup server's Configuration API (same login), when a second Kepware server is configured. */
export function kepwareBackupCfg(v: Record<string, string>): KepwareCfg | null {
  if (!String(v.KEPWARE_CONFIG_URL_BACKUP || '').trim()) return null
  const p = parseKepwareUrl(v.KEPWARE_CONFIG_URL_BACKUP)
  const prim = kepwareCfgFromValues(v)
  return { ...p, username: prim.username, password: prim.password, certSha256: normSha256(v.KEPWARE_CONFIG_CERT_SHA256_BACKUP) }
}

/** A fetcher that uses the backup server when the primary cannot be reached (network errors only: a changed
 *  certificate, a refused login or a 4xx answer never fail over). Reports which server answered. */
export function failoverFetcher(primary: KepwareCfg, backup: KepwareCfg | null, base: KepwareFetch, onServe: (role: 'primary' | 'backup', why?: string) => void,
  probe: (host: string, port: number) => Promise<boolean> = tcpOpen): KepwareFetch {
  // Fail over only when the primary cannot be REACHED (no TCP connection within 3 s); a slow answer from a reachable
  // primary (a large project serialising) is waited for with the normal timeout and never sends Mosaic to the backup.
  return async (_cfg, path, timeoutMs) => {
    if (!backup) { const r = await base(primary, path, timeoutMs); onServe('primary'); return r }
    const known = primaryDown.get(primary.url)
    let down = known && Date.now() - known.at < 15_000 ? known : null
    if (!down && !(await probe(primary.host, primary.port))) { down = { at: Date.now(), why: `no connection to ${primary.host}:${primary.port} within 3 s` }; primaryDown.set(primary.url, down) }
    if (!down) {
      primaryDown.delete(primary.url)
      try { const r = await base(primary, path, timeoutMs); onServe('primary'); return r }
      catch (e) {
        if (e instanceof KepwareSetupError || await probe(primary.host, primary.port)) throw e   // reachable: a real error, not an outage
        down = { at: Date.now(), why: (e as Error).message }; primaryDown.set(primary.url, down)
      }
    }
    const r = await base(backup, path, timeoutMs)
    onServe('backup', down.why)
    return r
  }
}
/** Can a TCP connection be opened (3 s)? */
export function tcpOpen(host: string, port: number, timeoutMs = 3_000): Promise<boolean> {
  return new Promise(resolve => {
    const sock = net.connect({ host, port })
    const done = (ok: boolean) => { sock.destroy(); resolve(ok) }
    sock.setTimeout(timeoutMs, () => done(false))
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}
const primaryDown = new Map<string, { at: number; why: string }>()
export function _resetKepwareFailover() { primaryDown.clear() }

export function kepwareCfgFromValues(v: Record<string, string>): KepwareCfg {
  const p = parseKepwareUrl(v.KEPWARE_CONFIG_URL || '')
  const own = String(v.KEPWARE_API_USER || '').trim()
  return { ...p, username: own || String(v.OPCUA_USERNAME || '').trim(), password: own ? String(v.KEPWARE_API_PASSWORD || '') : String(v.KEPWARE_API_PASSWORD || v.OPCUA_PASSWORD || ''), certSha256: normSha256(v.KEPWARE_CONFIG_CERT_SHA256) }
}

// ── Pinned HTTPS client (GET only) ───────────────────────────────────────────
const FORBIDDEN = /^\/(admin|doc)(\/|$|\?)/i
/** Paths this client may read. Everything under /project, the event log and the server state. */
export function allowedPath(path: string): boolean {
  if (!path.startsWith('/')) return false
  if (path.includes('..')) return false
  if (FORBIDDEN.test(path)) return false
  return /^\/(project(\/|\?|$)|event_log(\?|$)|transaction_log(\?|$)|status(\?|$)|about(\?|$))/.test(path)
}

export interface HttpResult { status: number; body: string }
export type KepwareFetch = (cfg: KepwareCfg, path: string, timeoutMs?: number) => Promise<HttpResult>

/** GET <url>/config/v1<path> with Basic auth. The TLS session is opened first and its leaf certificate compared
 *  with the pin; only then is the HTTP request (with the Kepware login) written to that same socket. */
export const kepwareGet: KepwareFetch = (cfg, path, timeoutMs = 20_000) => new Promise((resolve, reject) => {
  if (!allowedPath(path)) return reject(new KepwareSetupError(`Refused: "${path}" is not a read-only project or event-log path.`))
  if (!cfg.certSha256) return reject(new KepwareSetupError('The Kepware Configuration API certificate has not been confirmed. Edit the connection in Settings → MCP servers and confirm it.'))
  let done = false
  const finish = (fn: () => void) => { if (!done) { done = true; clearTimeout(timer); fn() } }
  const sock = tls.connect({ host: cfg.host, port: cfg.port, servername: net.isIP(cfg.host) ? undefined : cfg.host, rejectUnauthorized: false })
  const timer = setTimeout(() => { sock.destroy(); finish(() => reject(new Error(`Kepware Configuration API did not answer within ${Math.round(timeoutMs / 1000)} s`))) }, timeoutMs)
  sock.once('error', e => finish(() => reject(e)))
  sock.once('secureConnect', () => {
    const leaf = sock.getPeerCertificate()
    const fp = leaf?.raw ? crypto.createHash('sha256').update(leaf.raw).digest('hex').toUpperCase() : ''
    if (fp !== cfg.certSha256) {
      sock.destroy()
      return finish(() => reject(new KepwareSetupError(`The Kepware Configuration API certificate has CHANGED (now ${fp.slice(0, 16) || 'none'}…; confirmed ${cfg.certSha256.slice(0, 16)}…). Mosaic will not send the login until an administrator confirms the new certificate (Settings → MCP servers → Edit). It may be a renewal, or a different machine at this address.`)))
    }
    const req = http.request({
      method: 'GET', host: cfg.host, port: cfg.port, path: `/config/v1${path}`, createConnection: () => sock as unknown as net.Socket,
      headers: { Host: `${cfg.host}:${cfg.port}`, Authorization: 'Basic ' + Buffer.from(`${cfg.username}:${cfg.password}`).toString('base64'), Accept: 'application/json', Connection: 'close' },
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(c as Buffer))
      res.on('end', () => { sock.destroy(); finish(() => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') })) })
      res.on('error', e => finish(() => reject(e)))
    })
    req.on('error', e => finish(() => reject(e)))
    req.end()
  })
})

/** Plain-language reason for a non-200 Configuration API answer. */
export function httpError(status: number, path: string, body: string): string {
  if (status === 401) return 'Kepware refused the Configuration API login (401). Check the username and password, and that the user\'s group may read the project. Kepware answers 401 both for a wrong password and for a user without permission.'
  if (status === 403) return 'Kepware refused access to this part of the project (403): the API user\'s group lacks permission.'
  if (status === 404) return `Not found in the Kepware project: ${path.replace(/\?.*$/, '')} (check the channel, device and tag names; they are case-sensitive).`
  if (status === 429 || status === 503) return `Kepware is busy (${status}); try again shortly.`
  let msg = ''
  try { const j = JSON.parse(body); msg = String(j.message || j.description || '') } catch { msg = body.slice(0, 160) }
  return `Kepware Configuration API error ${status}${msg ? `: ${msg}` : ''}.`
}

async function getJson<T>(fetcher: KepwareFetch, cfg: KepwareCfg, path: string): Promise<T> {
  const r = await fetcher(cfg, path)
  if (r.status !== 200) throw new KepwareSetupError(httpError(r.status, path, r.body))
  try { return JSON.parse(r.body) as T } catch { throw new KepwareSetupError(`Kepware returned something other than JSON for ${path}.`) }
}

// ── Inventory ────────────────────────────────────────────────────────────────
/** Kepware TAG_DATA_TYPE enumeration (servermain.TAG_DATA_TYPE). Arrays are the scalar + 20. */
const DATA_TYPES: Record<number, string> = {
  [-1]: 'Default', 0: 'String', 1: 'Boolean', 2: 'Char', 3: 'Byte', 4: 'Short', 5: 'Word', 6: 'Long', 7: 'DWord',
  8: 'Float', 9: 'Double', 10: 'BCD', 11: 'LBCD', 12: 'Date', 13: 'LLong', 14: 'QWord',
}
export function dataTypeName(n: unknown): string {
  const k = Number(n)
  if (!Number.isFinite(k)) return String(n ?? '')
  if (DATA_TYPES[k]) return DATA_TYPES[k]
  if (k >= 20 && DATA_TYPES[k - 20]) return `${DATA_TYPES[k - 20]} Array`
  return `type ${k}`
}
const is32bit = (dt: string) => /^(Float|Long|DWord|LBCD)( Array)?$/.test(dt)
const ACCESS: Record<number, string> = { 0: 'Read Only', 1: 'Read/Write' }

type Obj = Record<string, unknown>
const nameOf = (o: Obj) => String(o['common.ALLTYPES_NAME'] ?? '')
const enc = (s: string) => encodeURIComponent(s)

export interface KepTagRow {
  channel: string; driver: string; device: string; group: string; tag: string
  address: string; data_type: string; access: string; scan_ms: number | null; node_id: string
}
export interface KepDevice {
  channel: string; driver: string; device: string; model: unknown; id: string
  simulated: boolean; collecting: boolean; settings: Obj
}
export interface KepInventory {
  at: number; channels: Array<{ channel: string; driver: string; devices: number }>
  devices: KepDevice[]; tags: KepTagRow[]; project: Obj
  unreadable_channels?: Array<{ channel: string; error: string }>   // listed, but gone or unreadable when read (left out)
}

/** Read the whole project (channels → devices → tags, nested groups). Cached per connection. */
const invCache = new Map<string, { at: number; inv: KepInventory }>()
export function _resetKepwareCache() { invCache.clear() }
export function forgetKepware(id: string) { for (const k of [...invCache.keys()]) if (k.startsWith(`${id}|`)) invCache.delete(k) }

const invFlight = new Map<string, Promise<KepInventory>>()

/** Read the whole project. One "serialize" request per channel (Kepware 6.x/7.x return the channel's devices,
 *  tag groups and tags in one reply), four channels at a time; falls back to walking the tree. Cached per
 *  connection + namespace; concurrent callers share one read. */
export async function readInventory(cacheKey: string, cfg: KepwareCfg, opts: { fetcher?: KepwareFetch; maxAgeMs?: number; namespaceIndex?: number } = {}): Promise<KepInventory> {
  const ns = opts.namespaceIndex ?? 2
  const key = `${cacheKey}|ns${ns}`
  const hit = invCache.get(key)
  if (hit && Date.now() - hit.at < (opts.maxAgeMs ?? 5 * 60_000)) return hit.inv
  const flying = invFlight.get(key)
  if (flying) return flying
  const job = (async () => {
    const f = opts.fetcher || kepwareGet
    let project: Obj = {}
    try { project = await getJson<Obj>(f, cfg, '/project') } catch { /* a reader without project-level rights still sees channels */ }
    const chRaw = await getJson<Obj[]>(f, cfg, '/project/channels')
    const channels = (Array.isArray(chRaw) ? chRaw : []).filter(c => !!nameOf(c))
    const perChannel: Array<{ channel: { channel: string; driver: string; devices: number }; devices: KepDevice[]; tags: KepTagRow[] }> = new Array(channels.length)
    let next = 0
    const skipped: Array<{ channel: string; error: string }> = []
    const worker = async () => {
      for (;;) {
        const i = next++; if (i >= channels.length) return
        // A channel removed between the list and the read (or one the user may not read) is left out and named,
        // instead of failing the whole inventory.
        try { perChannel[i] = await readChannel(f, cfg, channels[i], ns) }
        catch (e) { if (!/^Not found in the Kepware project|\(403\)/.test((e as Error).message)) throw e; skipped.push({ channel: nameOf(channels[i]), error: (e as Error).message.slice(0, 160) }) }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, channels.length) }, worker))
    const inv: KepInventory = { at: Date.now(), channels: [], devices: [], tags: [], project, ...(skipped.length ? { unreadable_channels: skipped } : {}) }
    for (const c of perChannel) { if (!c) continue; inv.channels.push(c.channel); inv.devices.push(...c.devices); for (const t of c.tags) inv.tags.push(t) }
    invCache.set(key, { at: Date.now(), inv })
    return inv
  })()
  invFlight.set(key, job)
  try { return await job } finally { invFlight.delete(key) }
}

function tagRow(t: Obj, chName: string, driver: string, dvName: string, groupPath: string[], ns: number): KepTagRow {
  const tag = nameOf(t)
  return {
    channel: chName, driver, device: dvName, group: groupPath.join('.'), tag,
    address: String(t['servermain.TAG_ADDRESS'] ?? ''), data_type: dataTypeName(t['servermain.TAG_DATA_TYPE'] ?? -1),
    access: ACCESS[Number(t['servermain.TAG_READ_WRITE_ACCESS'])] ?? String(t['servermain.TAG_READ_WRITE_ACCESS'] ?? ''),
    scan_ms: Number.isFinite(Number(t['servermain.TAG_SCAN_RATE_MILLISECONDS'])) ? Number(t['servermain.TAG_SCAN_RATE_MILLISECONDS']) : null,
    node_id: `ns=${ns};s=${[chName, dvName, ...groupPath, tag].join('.')}`,
  }
}
function deviceRow(dv: Obj, chName: string, driver: string): KepDevice {
  return {
    channel: chName, driver, device: nameOf(dv), model: dv['servermain.DEVICE_MODEL'],
    id: String(dv['servermain.DEVICE_ID_STRING'] ?? dv['servermain.DEVICE_ID_DECIMAL'] ?? dv['servermain.DEVICE_ID_HEXADECIMAL'] ?? ''),
    simulated: dv['servermain.DEVICE_SIMULATED'] === true,
    collecting: dv['servermain.DEVICE_DATA_COLLECTION'] !== false,
    settings: Object.fromEntries(Object.entries(dv).filter(([k]) => k !== 'tags' && k !== 'tag_groups')),
  }
}

async function readChannel(f: KepwareFetch, cfg: KepwareCfg, ch: Obj, ns: number) {
  const chName = nameOf(ch)
  const driver = String(ch['servermain.MULTIPLE_TYPES_DEVICE_DRIVER'] ?? '')
  const devices: KepDevice[] = [], tags: KepTagRow[] = []
  // Fast path: the whole channel in one reply.
  try {
    const r = await getJson<Obj>(f, cfg, `/project/channels/${enc(chName)}?content=serialize`)
    const body = (r && typeof r === 'object' && 'channels' in r ? r.channels : r) as Obj
    const devs = Array.isArray(body?.devices) ? body.devices as Obj[] : null
    if (devs) {
      const walk = (node: Obj, dv: string, groupPath: string[]) => {
        for (const t of (Array.isArray(node.tags) ? node.tags as Obj[] : [])) tags.push(tagRow(t, chName, driver, dv, groupPath, ns))
        for (const g of (Array.isArray(node.tag_groups) ? node.tag_groups as Obj[] : [])) walk(g, dv, [...groupPath, nameOf(g)])
      }
      for (const dv of devs) { devices.push(deviceRow(dv, chName, driver)); walk(dv, nameOf(dv), []) }
      return { channel: { channel: chName, driver, devices: devs.length }, devices, tags }
    }
  } catch { /* older servers or no permission for serialize: walk the tree */ }
  const devs = await getJson<Obj[]>(f, cfg, `/project/channels/${enc(chName)}/devices`)
  for (const dv of devs) {
    const dvName = nameOf(dv)
    if (!dvName) continue
    devices.push(deviceRow(dv, chName, driver))
    const walk = async (base: string, groupPath: string[]) => {
      const ts = await getJson<Obj[]>(f, cfg, `${base}/tags`).catch(() => [] as Obj[])
      for (const t of ts) tags.push(tagRow(t, chName, driver, dvName, groupPath, ns))
      const groups = await getJson<Obj[]>(f, cfg, `${base}/tag_groups`).catch(() => [] as Obj[])
      if (groupPath.length >= 8) return                                    // Kepware nests groups a few levels deep at most
      for (const g of groups) { const gn = nameOf(g); if (!gn) continue; await walk(`${base}/tag_groups/${enc(gn)}`, [...groupPath, gn]) }
    }
    await walk(`/project/channels/${enc(chName)}/devices/${enc(dvName)}`, [])
  }
  return { channel: { channel: chName, driver, devices: devs.length }, devices, tags }
}

/** Tags matching channel/device/match (case-insensitive substring, or a * pattern on Channel.Device.Group.Tag). */
export function filterTags(inv: KepInventory, q: { channel?: string; device?: string; match?: string }): KepTagRow[] {
  const lc = (s?: string) => String(s || '').toLowerCase()
  const re = q.match && q.match.includes('*') ? new RegExp('^' + q.match.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i') : null
  return inv.tags.filter(t =>
    (!q.channel || lc(t.channel) === lc(q.channel)) &&
    (!q.device || lc(t.device) === lc(q.device)) &&
    (!q.match || (re ? re.test([t.channel, t.device, t.group, t.tag].filter(Boolean).join('.')) || re.test(t.tag) : lc([t.channel, t.device, t.group, t.tag, t.address].join(' ')).includes(lc(q.match)))))
}

/** Filter + page the tag list. */
export function selectTags(inv: KepInventory, q: { channel?: string; device?: string; match?: string; limit?: number; offset?: number }) {
  const rows = filterTags(inv, q)
  const limit = Math.min(1000, Math.max(1, Number(q.limit) || 200))
  const offset = Math.max(0, Number(q.offset) || 0)
  return { total: rows.length, offset, limit, rows: rows.slice(offset, offset + limit), complete: offset + limit >= rows.length }
}

// ── Events ───────────────────────────────────────────────────────────────────
export interface KepEvent { timestamp: string; event: string; source: string; message: string }
/** Event log entries, newest first, identical messages folded with a count and first/last time. */
export async function readEvents(cfg: KepwareCfg, q: { limit?: number; level?: string; source?: string; since?: string } = {}, fetcher: KepwareFetch = kepwareGet) {
  const lim = Math.min(1000, Math.max(10, Number(q.limit) || 200))
  const raw = await getJson<KepEvent[]>(fetcher, cfg, `/event_log?limit=${lim}`)
  const lvl = q.level ? q.level.toLowerCase() : ''
  const since = q.since ? Date.parse(q.since) : NaN
  const kept = raw.filter(e =>
    (!lvl || lvl === 'all' || (lvl === 'warning' ? /^(warning|error)$/i.test(e.event) : String(e.event).toLowerCase() === lvl)) &&
    (!q.source || String(e.source).toLowerCase().includes(q.source.toLowerCase())) &&
    (Number.isNaN(since) || Date.parse(e.timestamp) >= since))
  const folded = new Map<string, { event: string; source: string; message: string; count: number; first: string; last: string }>()
  for (const e of kept) {
    const msg = String(e.message || '').replace(/\d{1,2}\/\d{1,2}\/\d{4} at\s+\d{1,2}:\d{2} (AM|PM)/, '<time>')
    const key = `${e.event}|${e.source}|${msg}`
    const cur = folded.get(key)
    if (cur) { cur.count++; if (e.timestamp < cur.first) cur.first = e.timestamp; if (e.timestamp > cur.last) cur.last = e.timestamp }
    else folded.set(key, { event: e.event, source: e.source, message: e.message, count: 1, first: e.timestamp, last: e.timestamp })
  }
  const items = [...folded.values()].sort((a, b) => b.last.localeCompare(a.last))
  const times = raw.map(e => String(e.timestamp)).filter(Boolean).sort()
  const covers = times.length ? { from: times[0], to: times[times.length - 1] } : null
  // A full page whose oldest entry is under an hour old: the log is busy and older faults are out of reach.
  const busy = raw.length >= lim && !!covers && (Date.parse(covers.to + 'Z') - Date.parse(covers.from + 'Z')) < 3_600_000
  return { scanned: raw.length, matched: kept.length, distinct: items.length, covers, ...(busy ? { reach_warning: `Only the last ${raw.length} log entries were read and they cover less than an hour (${covers!.from} to ${covers!.to}). Anything older is out of reach: say so rather than saying it did not happen.` } : {}), events: items }
}

// ── Health ───────────────────────────────────────────────────────────────────
export type Severity = 'error' | 'warning' | 'info'
export interface Finding { severity: Severity; code: string; where: string; message: string; fix: string }

const LOOPBACK = /^(127\.|localhost$|::1$|0\.0\.0\.0$)/i
/** The IP or host inside a Kepware device ID: "<10.0.0.5>.1", "10.0.0.5", "<10.0.0.5>,1,0", "host.name". */
export function deviceHost(id: string): string {
  const s = String(id || '').trim()
  const b = /^<([^>]+)>/.exec(s); if (b) return b[1].trim()
  const ip = /^(\d{1,3}(?:\.\d{1,3}){3})/.exec(s); if (ip) return ip[1]
  return s.split(/[,\s]/)[0]
}

/** Configuration checks that need no values: things that make Good-quality data wrong or absent. */
export function configFindings(inv: KepInventory, serverHosts: string[]): Finding[] {
  const out: Finding[] = []
  const own = new Set(serverHosts.map(h => h.toLowerCase()))
  const tagsBy = new Map<string, KepTagRow[]>()
  for (const t of inv.tags) { const k = `${t.channel}.${t.device}`; (tagsBy.get(k) || tagsBy.set(k, []).get(k)!).push(t) }
  for (const d of inv.devices) {
    const where = `${d.channel}.${d.device}`
    const host = deviceHost(d.id).toLowerCase()
    if (/modbus/i.test(d.driver) && host && (LOOPBACK.test(host) || own.has(host))) {
      out.push({ severity: 'error', code: 'modbus_server_mode', where, message: `Modbus device addressed at the Kepware machine itself (${d.id}). Kepware then acts as a Modbus SERVER and serves its own memory: tags read 0 with Good quality while the real machine is never polled.`, fix: 'Set the device ID to the PLC\'s own IP address (Device → General → ID). If the PLC really is on the same machine, use a different port and check the values against the PLC.' })
    }
    if (d.simulated) out.push({ severity: 'error', code: 'device_simulated', where, message: 'Device is set to "Simulated": Kepware generates values instead of reading the machine, and reports them with Good quality.', fix: 'Turn Simulated off (Device → General → Simulated = No) unless this is a test device.' })
    if (!d.collecting) out.push({ severity: 'warning', code: 'data_collection_off', where, message: 'Data collection is disabled for this device: its tags will not update.', fix: 'Enable Data Collection (Device → General) if the machine should be read.' })
    const s = d.settings
    if (/modbus/i.test(d.driver) && s['modbus_ethernet.DEVICE_FIRST_WORD_LOW'] !== undefined) {
      const wide = (tagsBy.get(where) || []).filter(t => is32bit(t.data_type))
      if (wide.length) out.push({ severity: 'info', code: 'modbus_word_order', where, message: `${wide.length} 32-bit tag(s) (Float/Long/DWord) depend on word order; this device uses ${s['modbus_ethernet.DEVICE_FIRST_WORD_LOW'] ? 'low word first' : 'high word first'}. A mismatch with the PLC gives a wrong number with Good quality (21.5 read as 0.0 or 1e-41).`, fix: 'Compare one known 32-bit value with the PLC/HMI. If it is wrong, change "First word low in 32-bit data types" (Device → Data Encoding).' })
    }
  }
  const p = inv.project
  if (p['uaserverinterface.PROJECT_OPC_UA_ANONYMOUS_LOGIN'] === true) out.push({ severity: 'warning', code: 'opcua_anonymous', where: 'Project', message: 'Anonymous OPC UA login is allowed. Kepware\'s built-in "Anonymous Clients" group can write tags by default.', fix: 'Turn off anonymous login (Project → OPC UA → Allow anonymous login = No) and give each client its own read-only user.' })
  return out
}

/** Event-log checks: licence limits and devices that stopped answering. */
export function eventFindings(events: Array<{ event: string; source: string; message: string; count: number; last: string }>): Finding[] {
  const out: Finding[] = []
  // Expired demo/time-limited licence: Kepware stops the driver ("Time limited usage period on feature X has expired",
  // "Stopping X device driver"). Its tags then read as unknown node ids while the device error flag stays false, so
  // the event log is the only place this shows. Still in force unless the driver was started again afterwards.
  const expired: string[] = []
  for (const e of events) {
    const m = /Time limited usage period on feature (.+?) has expired/i.exec(e.message)
    if (!m) continue
    const feat = m[1].trim()
    const restarted = events.some(x => new RegExp(`Starting ${feat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} device driver`, 'i').test(x.message) && x.last > e.last)
    if (!restarted && !expired.includes(feat)) expired.push(feat)
  }
  if (expired.length) out.push({ severity: 'error', code: 'licence_expired', where: 'Licensing', message: `The time-limited (demo) licence has EXPIRED for ${expired.join(', ')}: Kepware has stopped these drivers, so every device on them is not being read (tags read as unknown or Bad, and the device error flag stays false). This is a Kepware licensing outage, not a machine stop.`, fix: 'Activate the Kepware licence for these drivers, or restart the Kepware runtime for another demo period (lab only).' })
  const lic = events.filter(e => !/has expired/i.test(e.message) && /time limited and will expire|demo|license.*(expired|limited)/i.test(e.message))
  if (lic.length && !expired.length) {
    const feats = [...new Set(lic.map(e => (/Feature (.+?) is time limited/i.exec(e.message) || [])[1]).filter(Boolean))]
    out.push({ severity: 'warning', code: 'licence_time_limited', where: 'Licensing', message: `Time-limited (demo) licence${feats.length ? ` for ${feats.join(', ')}` : ''}: Kepware stops these drivers when it runs out (the free demo runs 2 hours per start). Values then go Bad: an outage of Kepware, not of the machines.${lic[0]?.message ? ` Latest: "${lic[0].message.slice(0, 140)}"` : ''}`, fix: 'Activate the Kepware licence for every driver in use.' })
  }
  const down = new Map<string, { n: number; last: string; msg: string }>()
  for (const e of events) {
    if (!/not responding|socket error|failed to (connect|resolve)|connection (refused|failed|closed)|timed out/i.test(e.message)) continue
    const m = /^([^|]+?)\s*\|/.exec(e.message); const where = m ? m[1].trim() : e.source
    const cur = down.get(where); down.set(where, { n: (cur?.n || 0) + e.count, last: cur && cur.last > e.last ? cur.last : e.last, msg: cur?.msg || e.message })
  }
  for (const [where, d] of down) out.push({ severity: 'warning', code: 'device_comms', where, message: `${d.n} communication error(s) in the event log, latest ${d.last} (Kepware server time; may already be resolved, the device error flag shows the current state): "${d.msg.slice(0, 160)}"`, fix: 'Check that the device is powered and reachable from the Kepware machine (address, port, firewall), and the device ID format for its driver.' })
  return out
}

/** Value checks on 32-bit floats: magnitudes no real sensor produces usually mean wrong word order. */
export function suspectFloat(v: unknown): boolean {
  const x = Number(v)
  if (!Number.isFinite(x)) return typeof v === 'number'   // NaN/Infinity from a float register
  const a = Math.abs(x)
  return a !== 0 && (a < 1e-30 || a > 1e30)
}

export interface ReadVal { value: unknown; status: string; ts?: string }
/** Parse the official OPC UA MCP server's ReadValues reply into nodeId → { value, status, source timestamp }. */
export function parseReadValues(v: unknown, asked: string[]): Map<string, ReadVal> {
  const out = new Map<string, ReadVal>()
  let res: unknown = (v && typeof v === 'object' && 'result' in (v as Obj)) ? (v as Obj).result : v
  if (typeof res === 'string') { try { res = JSON.parse(res) } catch { /* not JSON */ } }
  const list: unknown[] = Array.isArray(res) ? res
    : res && typeof res === 'object' ? (Object.values(res as Obj).find(Array.isArray) as unknown[] | undefined) || [] : []
  list.forEach((it, i) => {
    if (!it || typeof it !== 'object') return
    const o = it as Obj
    const id = String(o.nodeId ?? o.NodeId ?? asked[i] ?? '')
    const status = String(o.statusCode ?? o.StatusCode ?? o.status ?? 'Good')
    const tsRaw = o.sourceTimestamp ?? o.SourceTimestamp ?? o.serverTimestamp ?? o.ServerTimestamp ?? o.timestamp
    const ts = tsRaw ? normTs(String(tsRaw)) : undefined
    out.set(id, { value: o.value ?? o.Value, status, ...(ts ? { ts } : {}) })
  })
  return out
}
/** OPC UA timestamps may carry 7 fractional digits; Date.parse wants at most 3. */
export function normTs(s: string): string | undefined {
  const t = Date.parse(s.replace(/(\.\d{3})\d+/, '$1'))
  return Number.isFinite(t) && t > Date.parse('2000-01-01') ? new Date(t).toISOString() : undefined
}

/** OPC UA status → good | uncertain | bad (Uncertain is never folded into Good). */
export function qualityClass(status: string): 'good' | 'uncertain' | 'bad' {
  if (/^good/i.test(status)) return 'good'
  if (/^uncertain/i.test(status)) return 'uncertain'
  return 'bad'
}

/** Stale = Good but not updated for longer than 3 × the scan rate (at least 60 s), measured on Kepware's clock. */
export function staleAfterMs(scanMs: number | null | undefined): number { return Math.max(60_000, 3 * (Number(scanMs) || 0)) }
export function isStale(ts: string | undefined, scanMs: number | null | undefined, nowMs: number): boolean {
  if (!ts) return false
  return nowMs - Date.parse(ts) > staleAfterMs(scanMs)
}

/** Certificate expiry finding: error when expired, warning within 30 days. */
export function certExpiryFinding(validTo: string | undefined, what: string, nowMs = Date.now()): Finding | null {
  if (!validTo) return null
  const t = Date.parse(validTo); if (!Number.isFinite(t)) return null
  const days = Math.floor((t - nowMs) / 86_400_000)
  if (days < 0) return { severity: 'error', code: 'cert_expired', where: what, message: `${what} certificate expired on ${new Date(t).toISOString().slice(0, 10)}.`, fix: 'Renew the certificate on the Kepware server, then confirm the new one in Mosaic (Settings → MCP servers → Edit).' }
  if (days <= 30) return { severity: 'warning', code: 'cert_expiring', where: what, message: `${what} certificate expires in ${days} day(s), on ${new Date(t).toISOString().slice(0, 10)}. When it is renewed Mosaic will stop until the new certificate is confirmed.`, fix: 'Plan the renewal with whoever runs Kepware, then confirm the new certificate in Mosaic right after.' }
  return null
}

/** Kepware event times are server-local without a zone; offsetMin = server local − UTC. */
export function eventUtc(localTs: string, offsetMin: number | null): string | undefined {
  if (offsetMin == null) return undefined
  const t = Date.parse(localTs.replace(/(\.\d{3})\d+/, '$1') + 'Z')
  return Number.isFinite(t) ? new Date(t - offsetMin * 60_000).toISOString() : undefined
}
/** Offset of the Kepware server's local time from UTC, rounded to 15 min, from two clock readings. */
export function offsetMinutes(utcIso: string, localIso: string): number | null {
  const u = Date.parse(utcIso), l = Date.parse(localIso.replace(/Z$|[+-]\d\d:\d\d$/, '') + 'Z')
  if (!Number.isFinite(u) || !Number.isFinite(l)) return null
  return Math.round((l - u) / 900_000) * 15
}

/** Namespace index of Kepware's tags from the server NamespaceArray (i=2255). Kepware lists its server URI
 *  (urn:<host>:...KEPServerEX:UA Server) before the tag namespace ("KEPServerEX"), so prefer the exact name. */
export function kepwareNamespaceIndex(arr: unknown): number | null {
  if (!Array.isArray(arr)) return null
  const exact = arr.findIndex(u => /^kepserverex$/i.test(String(u).trim()))
  if (exact >= 0) return exact
  const cands = arr.map((u, i) => ({ u: String(u), i })).filter(x => x.i > 0 && /kepserverex|kepware/i.test(x.u) && !/^urn:/i.test(x.u))
  return cands.length ? cands[cands.length - 1].i : null
}

// ── Certificate read for the form (no trust decision; the administrator confirms) ──
export function readTlsCert(host: string, port: number, timeoutMs = 8000): Promise<{ sha256: string; subject: string; issuer: string; names: string[]; validTo: string; selfSigned: boolean }> {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false, timeout: timeoutMs })
    const fail = (e: Error) => { sock.destroy(); reject(e) }
    sock.once('timeout', () => fail(new Error(`no TLS answer from ${host}:${port} within ${Math.round(timeoutMs / 1000)} s`)))
    sock.once('error', fail)
    sock.once('secureConnect', () => {
      const c = sock.getPeerCertificate()
      if (!c?.raw) return fail(new Error('the server presented no certificate'))
      const names = String(c.subjectaltname || '').split(/,\s*/).map(x => x.replace(/^(DNS|IP Address):/, '').trim()).filter(Boolean)
      resolve({
        sha256: crypto.createHash('sha256').update(c.raw).digest('hex').toUpperCase(),
        subject: Object.entries(c.subject || {}).map(([k, v]) => `${k}=${v}`).join(', '),
        issuer: Object.entries(c.issuer || {}).map(([k, v]) => `${k}=${v}`).join(', '),
        names, validTo: c.valid_to, selfSigned: JSON.stringify(c.subject) === JSON.stringify(c.issuer),
      })
      sock.end()
    })
  })
}


/** Guidance added to the MCP prompt for a Kepware connection (after the OPC UA guidance). */
export const KEPWARE_PROMPT = 'Kepware: every machine onboarded in Kepware is readable here whatever its protocol (Modbus, Siemens S7, Rockwell, ...). '
  + 'Tag node ids are ns=2;s=Channel.Device[.Group].Tag. To find tags call query_kepware with action "inventory" (filter by channel, device or match such as "*Temperature"; rows carry node_id, driver, address and data type) instead of browsing thousands of nodes; then read values with ReadValues through query_mcp (many nodeIds in one call). For more than about 20 tags (a whole device, a group, every temperature tag) use query_kepware action "read" with the same filter: Mosaic reads them all and computes counts by quality and min/max. '
  + 'Before trusting values, or when values look odd, stale or zero, call query_kepware action "health": it reads every device\'s error flag and flags set-ups that give WRONG data with GOOD quality (Modbus device in server mode, simulated devices, 32-bit word order), demo licences and communication errors. Report its errors and warnings. '
  + 'For "why did a machine stop reporting" use query_kepware action "events" (event log, repeated messages folded). Mosaic is read-only on Kepware: it never writes tags or changes the project.'
