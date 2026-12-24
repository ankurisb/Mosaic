// Litmus Edge setup checks — what the setup wizard runs (Settings → MCP servers → Litmus Edge → Check).
// Every step is checked live from the Mosaic server and returns pass / warn / fail / skip with the exact fix.
// HTTPS calls trust ONLY the certificate chain Litmus Edge presents (the same trust the connector will use),
// so a pass here means the connector's own verified connection will work.
//
// Nothing here changes Litmus Edge. The two "can this login change things?" probes are built so that they
// cannot have an effect even when they are allowed: a DeviceHub "stop devices" for a device ID that does not
// exist, and a DataHub write whose body is not valid line protocol (rejected before anything is stored).

import https from 'node:https'
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import crypto from 'node:crypto'
import { litmusCfgFromValues, readEdgeCert, verifiesWith, trustBundle, nameCovers, normFp, type EdgeCert, type LitmusCfg } from './mcp-litmus'

export type StepStatus = 'pass' | 'warn' | 'fail' | 'skip'
export interface CheckStep { id: string; title: string; status: StepStatus; detail: string; fix?: string; data?: Record<string, unknown> }
export interface DeviceInfo { name: string; id: string; driver?: string; measurement?: string; first?: string; last?: string; points_7d?: number }
export interface LitmusCheckResult {
  at: string; url: string; ok: boolean; steps: CheckStep[]
  cert?: { sha256: string; sha256_display: string; subject: string; issuer: string; names: string[]; valid_to: string; self_signed: boolean }
  version?: string; devices?: DeviceInfo[]
}

/** Litmus Edge versions this connector has been validated against. */
export const LITMUS_TESTED_VERSIONS = ['4.4.3']

const fmtFp = (hex: string) => (hex.match(/../g) || []).join(':')

// ── I/O (injectable for tests) ──────────────────────────────────────────────────────────────────────────
export interface CheckDeps {
  lookup: (h: string) => Promise<string[]>
  tcp: (host: string, port: number, ms: number) => Promise<'open' | 'closed' | 'timeout'>
  readCert: (address: string, port: number, servername?: string) => Promise<EdgeCert>
  verify: (address: string, port: number, servername: string, trust: string) => Promise<{ ok: boolean; reason?: string }>
  edge: (c: LitmusCfg, trust: string, method: string, path: string, headers: Record<string, string>, body?: string) => Promise<{ status: number; text: string }>
  influx: (c: LitmusCfg, method: string, path: string, body?: string) => Promise<{ status: number; text: string }>
  nats: (c: LitmusCfg, trust: string, token: string) => Promise<{ ok: boolean; reason?: string }>
}

function tcpProbe(host: string, port: number, ms: number): Promise<'open' | 'closed' | 'timeout'> {
  return new Promise(resolve => {
    const s = net.connect({ host, port })
    const t = setTimeout(() => { s.destroy(); resolve('timeout') }, ms)
    s.once('connect', () => { clearTimeout(t); s.destroy(); resolve('open') })
    s.once('error', () => { clearTimeout(t); resolve('closed') })
  })
}
function edgeRequest(c: LitmusCfg, trust: string, method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: c.address, port: c.port, path, method, servername: net.isIP(c.host) ? undefined : c.host, ca: trust, rejectUnauthorized: true,
      checkServerIdentity: (_h, cert) => tls.checkServerIdentity(c.host, cert), timeout: 12_000,
      headers: { Host: c.port === 443 ? c.host : `${c.host}:${c.port}`, ...headers, ...(body != null ? { 'Content-Length': Buffer.byteLength(body) } : {}) } }, res => {
      const chunks: Buffer[] = []; let n = 0
      res.on('data', (d: Buffer) => { n += d.length; if (n < 4_000_000) chunks.push(d) })
      res.on('end', () => resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('timeout', () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    if (body != null) req.write(body)
    req.end()
  })
}
function influxRequest(c: LitmusCfg, method: string, path: string, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const auth = 'Basic ' + Buffer.from(`${c.dbUser || ''}:${c.dbPassword || ''}`).toString('base64')
    const req = http.request({ host: c.address, port: 8086, path, method, timeout: 12_000, headers: { Authorization: auth, ...(body != null ? { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) } : {}) } }, res => {
      const chunks: Buffer[] = []; let n = 0
      res.on('data', (d: Buffer) => { n += d.length; if (n < 4_000_000) chunks.push(d) })
      res.on('end', () => resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('timeout', () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    if (body != null) req.write(body)
    req.end()
  })
}
/** NATS: read INFO, upgrade to TLS (pinned) if the server requires it, CONNECT with the token, PING → PONG. */
function natsProbe(c: LitmusCfg, trust: string, token: string): Promise<{ ok: boolean; reason?: string }> {
  return new Promise(resolve => {
    let sock: net.Socket | tls.TLSSocket = net.connect({ host: c.address, port: 4222 })
    let buf = '', stage: 'info' | 'reply' = 'info'
    const done = (r: { ok: boolean; reason?: string }) => { clearTimeout(timer); sock.destroy(); resolve(r) }
    const timer = setTimeout(() => done({ ok: false, reason: 'no answer within 10 s' }), 10_000)
    const send = () => sock.write(`CONNECT ${JSON.stringify({ auth_token: token, verbose: false, pedantic: false, tls_required: sock instanceof tls.TLSSocket, name: 'mosaic-setup-check', lang: 'node', version: '1' })}\r\nPING\r\n`)
    const onData = (d: Buffer) => {
      buf += d.toString('utf8')
      if (stage === 'info') {
        const i = buf.indexOf('\r\n'); if (i < 0) return
        const line = buf.slice(0, i); buf = buf.slice(i + 2)
        if (!line.startsWith('INFO ')) return done({ ok: false, reason: 'not a NATS server' })
        let info: { tls_required?: boolean } = {}
        try { info = JSON.parse(line.slice(5)) } catch { /* */ }
        stage = 'reply'
        if (info.tls_required) {
          sock.removeListener('data', onData)
          const t = tls.connect({ socket: sock as net.Socket, servername: net.isIP(c.host) ? undefined : c.host, ca: trust, rejectUnauthorized: true, checkServerIdentity: (_h, cert) => tls.checkServerIdentity(c.host, cert) })
          t.once('secureConnect', () => { sock = t; t.on('data', onData); send() })
          t.once('error', e => done({ ok: false, reason: `TLS: ${(e as NodeJS.ErrnoException).code || e.message}` }))
        } else send()
        return
      }
      if (/PONG/.test(buf)) return done({ ok: true })
      const err = /-ERR\s+'?([^'\r\n]+)/.exec(buf); if (err) return done({ ok: false, reason: err[1] })
    }
    sock.on('data', onData)
    sock.once('error', e => done({ ok: false, reason: (e as NodeJS.ErrnoException).code || e.message }))
  })
}
export const realDeps: CheckDeps = {
  lookup: async h => (await (await import('node:dns')).promises.lookup(h, { all: true })).map(a => a.address),
  tcp: tcpProbe,
  readCert: (a, p, s) => readEdgeCert(a, p, { servername: s }),
  verify: (a, p, s, t) => verifiesWith(a, p, s, t),
  edge: edgeRequest, influx: influxRequest, nats: natsProbe,
}

// ── the checks ─────────────────────────────────────────────────────────────────────────────────────────
/** How a change request for a non-existent device was answered: a permission refusal, an answer that says
 *  nothing about permissions (validation / not found), or acceptance. */
/** The permission scopes in a Litmus access token (a JWT), or null if the token is opaque or lists none.
 *  The payload is only read, not trusted for anything else: it came straight from Litmus Edge over the pinned TLS. */
export function tokenScopes(token: string): string[] | null {
  const p = token.split('.')
  if (p.length !== 3) return null
  try {
    const c = JSON.parse(Buffer.from(p[1], 'base64url').toString('utf8')) as { scopes?: unknown; gscopes?: unknown }
    const all = [c.scopes, c.gscopes].flatMap(x => Array.isArray(x) ? x.map(String) : [])
    return all.length ? all : null
  } catch { return null }
}
/** Scopes a read-only client should not hold. Every Viewer also gets auth:AcceptEula and auth:ChangePassword
 *  (its own account housekeeping, no access to Litmus Edge data or configuration). */
export function writeScopes(scopes: string[]): string[] {
  return scopes.filter(s => !/:View[A-Za-z]*$/.test(s) && s !== 'auth:AcceptEula' && s !== 'auth:ChangePassword')
}

export function probeVerdict(status: number, msg: string): 'refused' | 'inconclusive' | 'allowed' {
  if (status === 401 || status === 403 || /permission|forbidden|unauthori[sz]ed|denied|not allowed|access|privilege|role/i.test(msg)) return 'refused'
  if (/invalid|incorrect|uuid|not found|no such|does not exist|doesn't exist|unknown|cannot find|validation|length/i.test(msg) || status >= 400) return 'inconclusive'
  return 'allowed'
}

export async function runLitmusChecks(vals: Record<string, string>, deps: CheckDeps = realDeps): Promise<LitmusCheckResult> {
  const steps: CheckStep[] = []
  const out: LitmusCheckResult = { at: new Date().toISOString(), url: String(vals.LITMUS_URL || ''), ok: false, steps }
  const add = (s: CheckStep) => { steps.push(s); return s }
  const stop = () => { for (const id of ['address', 'ports', 'certificate', 'api_client', 'version', 'datahub', 'nats', 'data']) if (!steps.some(s => s.id === id)) add({ id, title: TITLES[id], status: 'skip', detail: 'Not run: an earlier step failed.' }); out.ok = false; return out }

  // 1. Address
  let c: LitmusCfg
  try { c = litmusCfgFromValues(vals) } catch (e) { add({ id: 'address', title: TITLES.address, status: 'fail', detail: (e as Error).message, fix: 'Enter the Litmus Edge address as https://host or https://host:port.' }); return stop() }
  out.url = c.url
  let ips: string[] = []
  if (net.isIP(c.address)) ips = [c.address]
  else {
    try { ips = await deps.lookup(c.address) }
    catch { add({ id: 'address', title: TITLES.address, status: 'fail', detail: `"${c.address}" does not resolve from the Mosaic server.`, fix: `Ask the site's IT to add a DNS record for ${c.address}, or enter Litmus Edge's IP address and set "Name on the certificate".` }); return stop() }
  }
  add({ id: 'address', title: TITLES.address, status: 'pass', detail: `${c.address}${net.isIP(c.address) ? '' : ` → ${ips.join(', ')}`}, port ${c.port}.` })

  // 2. Ports
  const [pApi, pDb, pNats] = await Promise.all([deps.tcp(c.address, c.port, 5000), deps.tcp(c.address, 8086, 5000), deps.tcp(c.address, 4222, 5000)])
  const portWord = (s: string) => s === 'open' ? 'open' : s === 'timeout' ? 'no answer (likely a firewall dropping it)' : 'refused'
  const fwFix = (port: number) => `Allow TCP ${port} from the Mosaic server to ${c.address}: on Litmus Edge (appliance installs) System → Network → Firewall, and on any plant firewall between the two networks.`
  if (pApi !== 'open') { add({ id: 'ports', title: TITLES.ports, status: 'fail', detail: `HTTPS ${c.port}: ${portWord(pApi)}.`, fix: fwFix(c.port) }); return stop() }
  const portIssues: string[] = []
  if (pDb !== 'open') portIssues.push(`DataHub history 8086: ${portWord(pDb)}`)
  if (pNats !== 'open') portIssues.push(`live topics 4222: ${portWord(pNats)}`)
  const needDb = !!c.dbUser, needNats = !!c.natsToken
  add({ id: 'ports', title: TITLES.ports, status: (needDb && pDb !== 'open') || (needNats && pNats !== 'open') ? 'fail' : portIssues.length ? 'warn' : 'pass',
    detail: `HTTPS ${c.port}: open. ${portIssues.length ? portIssues.join('; ') + '.' : 'DataHub 8086 and NATS 4222: open.'}`,
    fix: portIssues.length ? [pDb !== 'open' ? fwFix(8086) : '', pNats !== 'open' ? `${needNats ? '' : '(Only needed for live topics.) '}${fwFix(4222)}` : ''].filter(Boolean).join(' ') : undefined })

  // 3. Certificate
  let cert: EdgeCert
  try { cert = await deps.readCert(c.address, c.port, c.tlsName) }
  catch (e) { add({ id: 'certificate', title: TITLES.certificate, status: 'fail', detail: `No TLS answer: ${(e as Error).message}`, fix: `Check that ${c.url} is Litmus Edge's HTTPS address.` }); return stop() }
  out.cert = { sha256: cert.sha256, sha256_display: fmtFp(cert.sha256), subject: cert.subject, issuer: cert.issuer, names: cert.names, valid_to: cert.validTo, self_signed: cert.selfSigned }
  const trust = trustBundle(cert, c.caPem)
  const certNotes: string[] = [`Fingerprint ${fmtFp(cert.sha256)}`, `issued to ${cert.names.join(', ') || cert.subject}`, cert.selfSigned ? 'self-signed' : `by ${cert.issuer}`, `valid to ${cert.validTo}`]
  const daysLeft = (Date.parse(cert.validTo) - Date.now()) / 86_400_000
  const confirmed = normFp(c.certSha256)
  if (!nameCovers(cert.names, c.host)) {
    add({ id: 'certificate', title: TITLES.certificate, status: 'fail', detail: `${certNotes.join('; ')}. It does not cover "${c.host}".`,
      fix: `Set "Name on the certificate" to ${cert.names.filter(n => !net.isIP(n))[0] || cert.names[0] || 'the certificate\'s name'} (Mosaic maps it to ${c.address}), or install a certificate on Litmus Edge that covers ${c.host}.`, data: { names: cert.names } })
    return stop()
  }
  if (confirmed && confirmed !== cert.sha256) {
    add({ id: 'certificate', title: TITLES.certificate, status: 'fail', detail: `${certNotes.join('; ')}. This is NOT the certificate confirmed earlier (${fmtFp(confirmed).slice(0, 23)}…).`, fix: 'Check with the Litmus Edge administrator whether the certificate was renewed. Only then confirm the new fingerprint.' })
    return stop()
  }
  const v = await deps.verify(c.address, c.port, c.host, trust)
  if (!v.ok) {
    const chainIssue = /ISSUER|VERIFY_LEAF|SELF_SIGNED_CERT_IN_CHAIN|UNTRUSTED/i.test(v.reason || '')
    add({ id: 'certificate', title: TITLES.certificate, status: 'fail', detail: `${certNotes.join('; ')}. Verification against it failed (${v.reason}).`,
      fix: chainIssue ? 'Litmus Edge does not send its issuing CA. Paste the company root CA certificate (PEM) into "Company root CA".' : 'Contact support with this report.' })
    return stop()
  }
  add({ id: 'certificate', title: TITLES.certificate, status: daysLeft < 0 ? 'fail' : (!confirmed || daysLeft < 30) ? 'warn' : 'pass',
    detail: `${certNotes.join('; ')}.${daysLeft < 30 && daysLeft >= 0 ? ` Expires in ${Math.floor(daysLeft)} days.` : ''}`,
    fix: daysLeft < 0 ? 'The certificate has expired: renew it on Litmus Edge, then confirm the new fingerprint.'
      : !confirmed ? `Compare this fingerprint with the one shown on Litmus Edge, then click "Use this certificate".` : daysLeft < 30 ? 'Plan the renewal; afterwards confirm the new fingerprint here.' : undefined,
    data: { confirm_needed: !confirmed } })
  if (daysLeft < 0) return stop()

  // 4. API client
  if (!c.clientId || !c.clientSecret) { add({ id: 'api_client', title: TITLES.api_client, status: 'fail', detail: 'API client ID and secret are required.', fix: 'Litmus Edge → System → Access Control → Tokens → Add API Credentials → OAuth 2.0 Client, group Viewers only.' }); return stop() }
  let bearer = ''
  try {
    const r = await deps.edge(c, trust, 'POST', '/auth/v3/oauth/token', { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + Buffer.from(`${c.clientId}:${c.clientSecret}`).toString('base64') }, 'grant_type=client_credentials')
    if (r.status !== 200) { add({ id: 'api_client', title: TITLES.api_client, status: 'fail', detail: `Login refused (HTTP ${r.status}).`, fix: 'Check the client ID and secret (the secret is shown only once; regenerate it under System → Access Control → Tokens if lost).' }); return stop() }
    bearer = String((JSON.parse(r.text) as { access_token?: string }).access_token || '')
    if (!bearer) throw new Error('no access token in the reply')
  } catch (e) { add({ id: 'api_client', title: TITLES.api_client, status: 'fail', detail: `Login failed: ${(e as Error).message}`, fix: 'Check the client ID and secret.' }); return stop() }
  const gql = (query: string, variables: Record<string, unknown> = {}) => deps.edge(c, trust, 'POST', '/devicehub/v2', { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` }, JSON.stringify({ query, variables }))
  let devicesRaw: Array<{ ID: string; Name: string; DriverID?: string }> = []
  const dl = await gql('query { ListDevices { ID Name DriverID } }')
  let dlj: { data?: { ListDevices?: typeof devicesRaw }; errors?: Array<{ message?: string }> } = {}
  try { dlj = JSON.parse(dl.text) } catch { /* */ }
  if (dl.status !== 200 || dlj.errors?.length || !Array.isArray(dlj.data?.ListDevices)) {
    add({ id: 'api_client', title: TITLES.api_client, status: 'fail', detail: `Logged in, but reading DeviceHub was refused (HTTP ${dl.status}${dlj.errors?.[0]?.message ? `: ${dlj.errors[0].message}` : ''}).`, fix: 'Put the API client in the Viewers group (it needs View on DeviceHub).' })
    return stop()
  }
  devicesRaw = dlj.data!.ListDevices!
  const n = `${devicesRaw.length} device${devicesRaw.length === 1 ? '' : 's'}`
  // Read-only, from Litmus's own permission list: the access token is a JWT whose `scopes` claim names every
  // permission the client holds (Viewers: "<component>:View" plus auth:AcceptEula / auth:ChangePassword).
  // Nothing is sent to Litmus Edge for this. (Verified on 4.4.3: Litmus checks a device exists before it checks
  // permissions, so a change request for a non-existent device cannot prove read-only.)
  const scopes = tokenScopes(bearer)
  if (scopes) {
    const extra = writeScopes(scopes)
    add({ id: 'api_client', title: TITLES.api_client, status: extra.length ? 'fail' : 'pass',
      detail: extra.length ? `Logged in and readable (${n}), but the client holds permissions beyond View: ${extra.slice(0, 8).join(', ')}${extra.length > 8 ? ` and ${extra.length - 8} more` : ''}.`
        : `Logged in; DeviceHub readable (${n}); the client holds only View permissions (${scopes.length} scopes), so it is read-only.`,
      fix: extra.length ? 'Edit the API client so its only group is Viewers. Mosaic blocks writes itself, but the client should not be able to make them either.' : undefined,
      data: { scopes } })
    if (extra.length) return stop()
  } else {
    // Token without scopes (other versions): fall back to a change request for a random, non-existent device.
    const pr = await gql('mutation StopDevicesRequest($input: StopDevicesRequest!) { StopDevices(input: $input) }', { input: { IDs: [crypto.randomUUID()] } })
    let prj: { data?: unknown; errors?: Array<{ message?: string }> } = {}
    try { prj = JSON.parse(pr.text) } catch { /* */ }
    const probeMsg = [pr.status === 401 || pr.status === 403 ? `HTTP ${pr.status}` : '', ...(prj.errors || []).map(e => e.message || '')].join(' ').trim()
    const outcome = probeVerdict(pr.status, probeMsg)
    add({ id: 'api_client', title: TITLES.api_client, status: outcome === 'refused' ? 'pass' : outcome === 'inconclusive' ? 'warn' : 'fail',
      detail: outcome === 'refused' ? `Logged in; DeviceHub readable (${n}); a change request was refused, so the client is read-only.`
        : outcome === 'inconclusive' ? `Logged in; DeviceHub readable (${n}). Read-only could not be proven: the token lists no permissions and Litmus Edge answered a test request without a permission decision (${probeMsg || `HTTP ${pr.status}`}).`
        : `Logged in and readable, but a change request was accepted (${probeMsg || `HTTP ${pr.status}`}): this client can change Litmus Edge.`,
      fix: outcome === 'refused' ? undefined : outcome === 'inconclusive'
        ? 'Confirm on Litmus Edge (System → Access Control → Tokens) that the client\'s only group is Viewers. Mosaic blocks writes itself either way.'
        : 'Edit the API client so its only group is Viewers. Mosaic blocks writes itself, but the client should not be able to make them either.' })
    if (outcome === 'allowed') return stop()
  }

  // 5. Version
  try {
    const r = await deps.edge(c, trust, 'GET', '/dm/deviceinfo', { Authorization: `Bearer ${bearer}` })
    const m = /"(?:firmware[_ ]?version|firmwareVersion|version|le_version)"\s*:\s*"v?(\d+\.\d+\.\d+)/i.exec(r.text) || /\b(\d+\.\d+\.\d+)\b/.exec(r.text)
    out.version = m?.[1]
    const tested = !!out.version && LITMUS_TESTED_VERSIONS.some(t => t.split('.').slice(0, 2).join('.') === out.version!.split('.').slice(0, 2).join('.'))
    add({ id: 'version', title: TITLES.version, status: r.status === 200 && tested ? 'pass' : 'warn',
      detail: out.version ? `Litmus Edge ${out.version}. Validated with: ${LITMUS_TESTED_VERSIONS.join(', ')}.` : `Version not reported (HTTP ${r.status}).`,
      fix: tested ? undefined : 'Not yet validated on this version: the connection works read-only, but report anything unexpected.' })
  } catch (e) { add({ id: 'version', title: TITLES.version, status: 'warn', detail: `Could not read the version: ${(e as Error).message}` }) }

  // 6. DataHub (history)
  let measurements: string[] = []
  if (!c.dbUser) add({ id: 'datahub', title: TITLES.datahub, status: 'warn', detail: 'No DataHub user entered: live values only, no history.', fix: 'Litmus Edge → DataHub → DB Users → create a user with READ on tsdata, then enter it here.' })
  else if (pDb !== 'open') add({ id: 'datahub', title: TITLES.datahub, status: 'fail', detail: 'Port 8086 is not reachable.', fix: fwFix(8086) })
  else {
    try {
      const q = await deps.influx(c, 'GET', `/query?db=tsdata&q=${encodeURIComponent('SHOW MEASUREMENTS')}`)
      if (q.status === 401) { add({ id: 'datahub', title: TITLES.datahub, status: 'fail', detail: 'DataHub refused the login (wrong user or password).', fix: 'Check the DataHub user under DataHub → DB Users (names admin, user and observer are reserved).' }) }
      else if (q.status === 403 || /not authorized/i.test(q.text)) { add({ id: 'datahub', title: TITLES.datahub, status: 'fail', detail: 'The DataHub user cannot read tsdata.', fix: 'Give the user READ on tsdata (DataHub → DB Users).' }) }
      else if (q.status !== 200) { add({ id: 'datahub', title: TITLES.datahub, status: 'fail', detail: `DataHub answered HTTP ${q.status}.` }) }
      else {
        try { const j = JSON.parse(q.text) as { results?: Array<{ series?: Array<{ values?: string[][] }> }> }; measurements = (j.results?.[0]?.series?.[0]?.values || []).map(v => v[0]) } catch { /* */ }
        // Write probe that cannot store anything: the body is not valid line protocol.
        const w = await deps.influx(c, 'POST', '/write?db=tsdata', 'mosaic_readonly_probe')
        const ro = w.status === 403 || /not authorized/i.test(w.text)
        add({ id: 'datahub', title: TITLES.datahub, status: ro ? 'pass' : 'warn',
          detail: `Logged in; tsdata readable (${measurements.length} measurement${measurements.length === 1 ? '' : 's'}). ${ro ? 'Writes are refused (read-only).' : 'This user is allowed to WRITE to tsdata (nothing was written).'} DataHub uses plain HTTP: the password crosses the network unencrypted.`,
          fix: ro ? 'Keep 8086 open only from the Mosaic server.' : 'Set the DataHub user to READ only (DataHub → DB Users). Mosaic never writes, but the user should not be able to.' })
      }
    } catch (e) { add({ id: 'datahub', title: TITLES.datahub, status: 'fail', detail: `DataHub check failed: ${(e as Error).message}` }) }
  }

  // 7. NATS (optional)
  if (!c.natsToken) add({ id: 'nats', title: TITLES.nats, status: 'skip', detail: 'No NATS token entered: live topic reads are off (device tag values still work).' })
  else {
    const n = await deps.nats(c, trust, c.natsToken)
    add({ id: 'nats', title: TITLES.nats, status: n.ok ? 'pass' : 'fail', detail: n.ok ? 'NATS accepted the token.' : `NATS refused: ${n.reason}.`, fix: n.ok ? undefined : 'Check the token (System → Access Control → Tokens) and that 4222 is open from the Mosaic server.' })
  }

  // 8. Data
  const devices: DeviceInfo[] = devicesRaw.slice(0, 60).map(d => ({ name: d.Name, id: d.ID, driver: d.DriverID, measurement: measurements.find(m => m === `${d.Name}.${d.ID}`) || measurements.find(m => d.ID && m.includes(d.ID)) }))
  if (c.dbUser && measurements.length) {
    await Promise.all(devices.filter(d => d.measurement).map(async d => {
      try {
        const one = async (order: 'ASC' | 'DESC') => {
          const r = await deps.influx(c, 'GET', `/query?db=tsdata&q=${encodeURIComponent(`SELECT * FROM "${d.measurement!.replace(/"/g, '')}" ORDER BY time ${order} LIMIT 1`)}`)
          const j = JSON.parse(r.text) as { results?: Array<{ series?: Array<{ values?: unknown[][] }> }> }
          return String(j.results?.[0]?.series?.[0]?.values?.[0]?.[0] ?? '') || undefined
        }
        d.first = await one('ASC'); d.last = await one('DESC')
      } catch { /* best effort */ }
    }))
  }
  out.devices = devices
  const withHist = devices.filter(d => d.first)
  const noHist = devices.filter(d => !d.measurement)
  add({ id: 'data', title: TITLES.data, status: !devices.length ? 'warn' : c.dbUser && (!withHist.length || noHist.length) ? 'warn' : 'pass',
    detail: !devices.length ? 'DeviceHub has no devices yet.'
      : `${devices.length} device${devices.length === 1 ? '' : 's'}${c.dbUser ? `; ${withHist.length} with stored history${withHist.length ? ` (oldest ${withHist.map(d => d.first!).sort()[0]})` : ''}` : ''}.${c.dbUser && noHist.length ? ` No history for: ${noHist.slice(0, 8).map(d => d.name).join(', ')}${noHist.length > 8 ? ' …' : ''}.` : ''}`,
    fix: !devices.length ? 'Add devices in DeviceHub first.' : c.dbUser && noHist.length ? 'For devices that should have history, tick "Enable Data Store" in the device\'s settings (DeviceHub → device → Edit → Optional Settings).' : undefined })

  out.ok = !steps.some(s => s.status === 'fail')
  return out
}

const TITLES: Record<string, string> = {
  address: 'Address', ports: 'Network ports', certificate: 'Certificate', api_client: 'API client (read-only)',
  version: 'Litmus Edge version', datahub: 'DataHub history login', nats: 'Live topics (NATS)', data: 'Devices and stored history',
}

/** The site commissioning report (Markdown): what was checked, what passed, what is outstanding. */
export function litmusReportMarkdown(r: LitmusCheckResult, meta: { site?: string; by?: string; mosaicVersion?: string } = {}): string {
  const icon: Record<StepStatus, string> = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' }
  const L: string[] = []
  L.push(`# Litmus Edge commissioning report${meta.site ? ` — ${meta.site}` : ''}`, '')
  L.push(`- Checked: ${r.at}${meta.by ? ` by ${meta.by}` : ''}`, `- Litmus Edge: ${r.url}${r.version ? ` (version ${r.version})` : ''}`, `- Mosaic: ${meta.mosaicVersion || ''}`, `- Result: **${r.ok ? 'ready to connect' : 'not ready: see FAIL items'}**`, '')
  if (r.cert) L.push('## Certificate', '', `- SHA-256: \`${r.cert.sha256_display}\``, `- Issued to: ${r.cert.names.join(', ') || r.cert.subject}`, `- Issuer: ${r.cert.self_signed ? 'self-signed' : r.cert.issuer}`, `- Valid to: ${r.cert.valid_to}`, '')
  L.push('## Checks', '', '| Step | Result | Detail | Action |', '|---|---|---|---|')
  for (const s of r.steps) L.push(`| ${s.title} | ${icon[s.status]} | ${s.detail.replace(/\|/g, '/')} | ${(s.fix || '').replace(/\|/g, '/')} |`)
  if (r.devices?.length) {
    L.push('', '## Devices', '', '| Device | History from | Latest |', '|---|---|---|')
    for (const d of r.devices) L.push(`| ${d.name} | ${d.first || '—'} | ${d.last || '—'} |`)
  }
  L.push('', 'Credentials are stored encrypted in Mosaic and are not included in this report.')
  return L.join('\n') + '\n'
}
