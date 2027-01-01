// lib/pi-check.ts — setup checks for an AVEVA PI connection (Settings → Data sources → Industrial connectors → AVEVA PI).
// Run inside Mosaic with the values typed in the form, before anything is saved or started. Read-only: every request
// is a GET; the checks never create, change or delete anything in PI.
//
//   address          https, ends with /piwebapi; plain http only when explicitly allowed
//   certificate      publicly trusted, or pinned (SHA-256): credentials are sent only after the pin matches; expiry flagged
//   sign_in          /system/userinfo: who PI Web API sees (Basic, Bearer, or OIDC client credentials); Kerberos-only
//                    servers are recognised and the fix given (enable Basic for the service account)
//   versions         PI Web API product version
//   data_archives    PI Data Archives visible, connected, and the default one exists
//   af_databases     AF servers and databases visible, and the default one exists
//   read_access      a point list, a current value and an AF element list can be read
//   least_privilege  who the account is, and that Mosaic never sends writes (what to keep read-only in PI)
//   response_time    a one-day summary on a real point
import tls from 'node:tls'
import net from 'node:net'
import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import { readTlsCert, certExpiryFinding } from './mcp-kepware'
import { publiclyTrusted } from './maximo-check'

export interface PiStep { id: string; title: string; status: 'pass' | 'warn' | 'fail' | 'skip'; detail: string; fix?: string }
export interface PiCheckResult { ok: boolean; at: string; steps: PiStep[]; cert?: { sha256: string; subject: string; issuer: string; valid_to: string; trusted: boolean }; identity?: Record<string, unknown>; counts?: Record<string, number | string> }
export type PiAuth = 'basic' | 'bearer' | 'oidc'
export interface PiTarget { root: URL; pin: string; caPem: string; allowHttp: boolean; auth: PiAuth; user: string; password: string; token: string; oidc: { url: string; id: string; secret: string; scope: string } }
export interface PiResponse { status: number; body: string; ms: number; wwwAuth?: string }
export type PiGet = (t: PiTarget, rel: string, params?: Record<string, string | string[]>, timeoutMs?: number, bearer?: string) => Promise<PiResponse>

const fmt = (h: string) => (h.match(/.{2}/g) || []).join(':')
const normPin = (v?: string) => String(v || '').replace(/[^0-9a-f]/gi, '').toUpperCase()
const pemFix = (t: string) => t.replace(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/g, (_m, kind, body) => `-----BEGIN ${kind}-----\n${(body.replace(/\s+/g, '').match(/.{1,64}/g) || []).join('\n')}\n-----END ${kind}-----\n`)

export function piTarget(v: Record<string, string>): PiTarget {
  const raw = String(v.PI_URL || '').trim().replace(/\/+$/, '')
  if (!raw) throw new Error('Enter the PI Web API address (https://<server>/piwebapi).')
  let root: URL
  try { root = new URL(raw) } catch { throw new Error(`Not a web address: ${raw}`) }
  if (root.protocol !== 'https:' && root.protocol !== 'http:') throw new Error('The PI Web API address must start with https://')
  const m = String(v.PI_AUTH || '').trim().toLowerCase()
  const auth: PiAuth = m === 'bearer' || m === 'oidc' ? m : 'basic'
  return { root, pin: normPin(v.PI_CERT_SHA256), caPem: String(v.PI_CA_PEM || '').trim(), allowHttp: String(v.PI_ALLOW_HTTP || '').trim() === '1', auth,
    user: String(v.PI_USER || '').trim(), password: v.PI_PASSWORD == null ? '' : String(v.PI_PASSWORD), token: String(v.PI_TOKEN || '').trim(),
    oidc: { url: String(v.PI_OIDC_TOKEN_URL || '').trim(), id: String(v.PI_OIDC_CLIENT_ID || '').trim(), secret: v.PI_OIDC_CLIENT_SECRET == null ? '' : String(v.PI_OIDC_CLIENT_SECRET), scope: String(v.PI_OIDC_SCOPE || '').trim() } }
}

/** One GET to PI Web API with the connector's trust rules: pinned (TLS first, compare, then the request on that
 *  socket), or verified against the public CAs / the given CA PEM. */
export const piGet: PiGet = (t, rel, params = {}, timeoutMs = 20_000, bearer) => new Promise((resolve, reject) => {
  const u = new URL(`${t.root.pathname.replace(/\/+$/, '')}/${rel.replace(/^\/+/, '')}`, t.root.origin)
  for (const [k, v] of Object.entries(params)) for (const x of Array.isArray(v) ? v : [v]) u.searchParams.append(k, x)
  const t0 = Date.now()
  let done = false
  const finish = (fn: () => void) => { if (!done) { done = true; clearTimeout(timer); fn() } }
  const timer = setTimeout(() => finish(() => reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`))), timeoutMs)
  const authH = t.auth === 'basic' ? `Basic ${Buffer.from(`${t.user}:${t.password}`).toString('base64')}` : `Bearer ${bearer || t.token}`
  const headers = { Authorization: authH, Accept: 'application/json', 'X-Requested-With': 'mosaic', Host: t.root.host, Connection: 'close' }
  const onRes = (res: http.IncomingMessage) => {
    const chunks: Buffer[] = []
    res.on('data', c => chunks.push(c as Buffer))
    res.on('end', () => finish(() => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8'), ms: Date.now() - t0, wwwAuth: [].concat((res.headers['www-authenticate'] as never) || []).join(', ') })))
    res.on('error', e => finish(() => reject(e)))
  }
  if (t.root.protocol === 'http:') {
    if (!t.allowHttp) return finish(() => reject(new Error('plain http is not allowed (set "Allow plain HTTP" only on an isolated network)')))
    const req = http.request(u, { method: 'GET', headers }, onRes); req.on('error', e => finish(() => reject(e))); req.end(); return
  }
  if (!t.pin) {
    const req = https.request(u, { method: 'GET', headers, ...(t.caPem ? { ca: pemFix(t.caPem) } : {}) }, onRes); req.on('error', e => finish(() => reject(e))); req.end(); return
  }
  const host = t.root.hostname, port = Number(t.root.port || 443)
  const sock = tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false, ...(t.caPem ? { ca: pemFix(t.caPem) } : {}) })
  sock.once('error', e => finish(() => reject(e)))
  sock.once('secureConnect', () => {
    const raw = sock.getPeerCertificate()?.raw
    const fp = raw ? crypto.createHash('sha256').update(raw).digest('hex').toUpperCase() : ''
    if (fp !== t.pin) { sock.destroy(); return finish(() => reject(new Error(`CERT_CHANGED:${fp}`))) }
    if (t.caPem && !sock.authorized) { sock.destroy(); return finish(() => reject(new Error(`certificate not signed by the given CA: ${sock.authorizationError}`))) }
    const req = http.request({ method: 'GET', host, port, path: u.pathname + u.search, headers, createConnection: () => sock as unknown as net.Socket }, onRes)
    req.on('error', e => finish(() => reject(e))); req.end()
  })
})

/** OAuth client-credentials token (AVEVA Identity / the site's IdP) for oidc sign-in. */
export type TokenFetch = (t: PiTarget) => Promise<string>
export const oidcToken: TokenFetch = t => new Promise((resolve, reject) => {
  let u: URL
  try { u = new URL(t.oidc.url) } catch { return reject(new Error('the token address is not a web address')) }
  if (u.protocol !== 'https:' && !t.allowHttp) return reject(new Error('the token address must be https://'))
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: t.oidc.id, client_secret: t.oidc.secret, ...(t.oidc.scope ? { scope: t.oidc.scope } : {}) }).toString()
  const req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', timeout: 15000, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), Accept: 'application/json' } }, res => {
    let b = ''; res.on('data', c => { b += c }); res.on('end', () => {
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}: ${b.replace(/\s+/g, ' ').slice(0, 200)}`))
      try { const j = JSON.parse(b); j.access_token ? resolve(j.access_token) : reject(new Error('no access_token in the answer')) } catch { reject(new Error('the answer is not JSON')) }
    })
  })
  req.on('timeout', () => req.destroy(new Error('no answer within 15 s'))); req.on('error', reject); req.end(body)
})

const errText = (body: string) => { try { const j = JSON.parse(body); return [].concat(j?.Errors || j?.Message || []).join(' ').slice(0, 300) } catch { return body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) } }
const json = (r: PiResponse) => { try { return JSON.parse(r.body) } catch { return null } }

export interface PiCheckDeps { get?: PiGet; cert?: typeof readTlsCert; trusted?: typeof publiclyTrusted; token?: TokenFetch; now?: () => number }

export async function runPiChecks(vals: Record<string, string>, deps: PiCheckDeps = {}): Promise<PiCheckResult> {
  const get0 = deps.get || piGet, certOf = deps.cert || readTlsCert, trustOf = deps.trusted || publiclyTrusted, tokenOf = deps.token || oidcToken, now = deps.now || Date.now
  const res: PiCheckResult = { ok: false, at: new Date(now()).toISOString(), steps: [] }
  const add = (s: PiStep) => { res.steps.push(s); return s }
  let t: PiTarget
  try { t = piTarget(vals) } catch (e) { add({ id: 'address', title: 'PI Web API address', status: 'fail', detail: (e as Error).message }); return res }

  // 1. Address
  const path = t.root.pathname.replace(/\/+$/, '')
  if (t.root.protocol === 'http:' && !t.allowHttp) { add({ id: 'address', title: 'PI Web API address', status: 'fail', detail: 'The address uses plain http://, so the credentials would cross the network unencrypted.', fix: 'Use the https:// address. Only on an isolated network, set "Allow plain HTTP" to 1.' }); return res }
  add({ id: 'address', title: 'PI Web API address', status: /\/piwebapi$/i.test(path) ? 'pass' : 'warn', detail: `${t.root.origin}${path}`, ...(/\/piwebapi$/i.test(path) ? {} : { fix: 'The address normally ends with /piwebapi (open it in a browser on the PI network: PI Web API answers with a list of links).' }) })

  // 2. Certificate
  if (t.root.protocol === 'https:') {
    const port = Number(t.root.port || 443)
    try {
      const [c, tr] = await Promise.all([certOf(t.root.hostname, port), trustOf(t.root.hostname, port)])
      res.cert = { sha256: c.sha256, subject: c.subject, issuer: c.issuer, valid_to: c.validTo, trusted: tr.trusted }
      if (t.pin && t.pin !== c.sha256) add({ id: 'certificate', title: 'Certificate', status: 'fail', detail: `PI Web API presents SHA-256 ${fmt(c.sha256)} (${c.subject}), not the confirmed ${fmt(t.pin)}. The credentials were not sent.`, fix: 'If the certificate was renewed on purpose, check the new fingerprint with whoever runs PI and confirm it here. Otherwise something else answers at this address.' })
      else if (t.pin) add({ id: 'certificate', title: 'Certificate', status: 'pass', detail: `Pinned: ${c.subject}, SHA-256 ${fmt(c.sha256)}${tr.trusted ? ', also publicly trusted' : ''}; valid to ${c.validTo}.` })
      else if (tr.trusted) add({ id: 'certificate', title: 'Certificate', status: 'pass', detail: `Publicly trusted: ${c.subject}, issued by ${c.issuer}; valid to ${c.validTo}. Pinning it is optional (it also blocks a swapped certificate).` })
      else add({ id: 'certificate', title: 'Certificate', status: 'fail', detail: `Not publicly trusted (${tr.reason || 'unknown issuer'}): ${c.subject}${c.selfSigned ? ' (self-signed: PI Web API\'s installer default)' : ''}, SHA-256 ${fmt(c.sha256)}.`, fix: 'Compare this fingerprint with the PI Web API server\'s certificate (ask whoever runs PI, or view it in a browser on the PI network), then press "Use this certificate" to pin it.' })
      const exp = certExpiryFinding(c.validTo, 'PI Web API', now())
      if (exp) add({ id: 'cert_expiry', title: 'Certificate expiry', status: exp.severity === 'error' ? 'fail' : 'warn', detail: exp.message.replace('Kepware', 'PI Web API'), fix: 'Plan the renewal with whoever runs PI; Mosaic stops until a renewed pinned certificate is confirmed.' })
    } catch (e) {
      add({ id: 'certificate', title: 'PI Web API reachable', status: 'fail', detail: `No TLS answer from ${t.root.host}: ${(e as Error).message}.`, fix: 'Check the address and DNS, and that the firewall allows HTTPS (usually port 443) from the Mosaic server to the PI Web API server.' })
      return res
    }
    if (res.steps.some(s => s.id === 'certificate' && s.status === 'fail')) return res
  }

  // 3. Sign-in
  const signTitle = t.auth === 'basic' ? 'Sign-in (Basic)' : t.auth === 'bearer' ? 'Sign-in (bearer token)' : 'Sign-in (OIDC client credentials)'
  if (t.auth === 'basic' && (!t.user || !t.password)) { add({ id: 'sign_in', title: signTitle, status: 'fail', detail: 'User or password not entered.', fix: 'Enter the read-only service account (DOMAIN\\user or user@domain) and its password.' }); return res }
  if (t.auth === 'bearer' && !t.token) { add({ id: 'sign_in', title: signTitle, status: 'fail', detail: 'No token entered.' }); return res }
  let bearer: string | undefined
  if (t.auth === 'oidc') {
    if (!t.oidc.url || !t.oidc.id || !t.oidc.secret) { add({ id: 'sign_in', title: signTitle, status: 'fail', detail: 'Token address, client ID or client secret not entered.' }); return res }
    try { bearer = await tokenOf(t) } catch (e) { add({ id: 'sign_in', title: signTitle, status: 'fail', detail: `The identity provider refused the client credentials: ${(e as Error).message}`, fix: 'Check the token address, client ID and secret, and that the client is allowed the client-credentials grant for PI Web API\'s audience or scope.' }); return res }
  }
  const get: PiGet = (tt, rel, params, ms) => get0(tt, rel, params, ms, bearer)
  try {
    const r = await get(t, 'system/userinfo')
    if (r.status === 200) {
      const u = json(r)
      if (!u) { add({ id: 'sign_in', title: signTitle, status: 'fail', detail: 'PI Web API answered with a page that is not JSON (a sign-in page or a proxy in between).', fix: 'Use the PI Web API address itself (…/piwebapi), not a portal, and make sure no proxy rewrites requests.' }); return res }
      res.identity = { name: u.Name, identity_type: u.IdentityType, authenticated: u.IsAuthenticated, impersonation: u.ImpersonationLevel }
      if (u.IsAuthenticated === false || /anonymous/i.test(String(u.IdentityType || ''))) { add({ id: 'sign_in', title: signTitle, status: 'fail', detail: `PI Web API treats this connection as anonymous (${u.Name || 'no name'}).`, fix: 'Anonymous access is enabled on this PI Web API. Sign in with a named read-only account so PI security applies to it.' }); return res }
      add({ id: 'sign_in', title: signTitle, status: 'pass', detail: `Accepted. PI Web API sees ${u.Name} (${u.IdentityType || 'identity'}). (${r.ms} ms)` })
      if (t.auth === 'basic' && t.root.protocol === 'http:') add({ id: 'plain_http_password', title: 'Password over plain HTTP', status: 'warn', detail: 'The password crosses the network unencrypted on every request.', fix: 'Use https:// unless this network is isolated.' })
    } else if (r.status === 401) {
      const offers = (r.wwwAuth || '').toLowerCase()
      const basicOffered = offers.includes('basic'), bearerOffered = offers.includes('bearer')
      const kerberosOnly = !!offers && !basicOffered && !bearerOffered && /negotiate|ntlm|kerberos/.test(offers)
      add({ id: 'sign_in', title: signTitle, status: 'fail', detail: kerberosOnly ? `PI Web API only offers Windows sign-in (${r.wwwAuth}); it does not accept ${t.auth === 'basic' ? 'Basic' : 'bearer tokens'}.` : `Refused (HTTP 401): ${errText(r.body) || 'the credentials were not accepted'}${offers ? `. It offers: ${r.wwwAuth}` : ''}`,
        fix: kerberosOnly ? 'In PI System Explorer (or the PI Web API Admin utility), open PI Web API\'s configuration (Configuration database → System Configuration) and add Basic to AuthenticationMethods (keep Kerberos for other users), then restart the PI Web API service. HTTPS stays mandatory.' : t.auth === 'basic' ? 'Check the user (DOMAIN\\user or user@domain) and password, that the account is not locked, and that Basic is in PI Web API\'s AuthenticationMethods.' : 'The token was not accepted: check it has not expired and that PI Web API is configured for bearer (OpenID Connect) sign-in.' })
      return res
    } else if (r.status === 404) {
      const h = await get(t, '')
      if (h.status === 200 && json(h)?.Links) add({ id: 'sign_in', title: signTitle, status: 'pass', detail: `Accepted (this PI Web API version has no /system/userinfo; the home page answered). (${h.ms} ms)` })
      else { add({ id: 'sign_in', title: signTitle, status: 'fail', detail: `No PI Web API at this address (HTTP ${r.status}).`, fix: 'The address should end with /piwebapi.' }); return res }
    } else { add({ id: 'sign_in', title: signTitle, status: 'fail', detail: `HTTP ${r.status}: ${errText(r.body)}` }); return res }
  } catch (e) {
    const m = (e as Error).message
    add({ id: 'sign_in', title: signTitle, status: 'fail', detail: m.startsWith('CERT_CHANGED') ? 'The certificate changed between checks; the credentials were not sent.' : `Request failed: ${m}` }); return res
  }

  // 4. Version
  try {
    const r = await get(t, 'system')
    const s = r.status === 200 ? json(r) : null
    if (s?.ProductVersion) add({ id: 'versions', title: 'PI Web API version', status: 'pass', detail: `${s.ProductTitle || 'PI Web API'} ${s.ProductVersion}.` })
  } catch { /* optional */ }

  // 5. Data Archives
  res.counts = {}
  let firstPoint: { WebId: string; Name: string } | null = null
  let dsWebId = ''
  try {
    const r = await get(t, 'dataservers')
    const items = r.status === 200 ? (json(r)?.Items || []) as Array<{ WebId: string; Name: string; IsConnected?: boolean; ServerVersion?: string }> : []
    const want = String(vals.PI_DATA_SERVER || '').trim().replace(/^\\\\/, '')
    const chosen = want ? items.find(d => d.Name.toLowerCase() === want.toLowerCase()) : items.length === 1 ? items[0] : undefined
    const down = items.filter(d => d.IsConnected === false).map(d => d.Name)
    if (!items.length) add({ id: 'data_archives', title: 'PI Data Archives', status: r.status === 200 ? 'warn' : 'fail', detail: r.status === 200 ? 'PI Web API lists no PI Data Archive for this account.' : `HTTP ${r.status}: ${errText(r.body)}`, fix: 'The account needs a PI mapping (or PI identity) on the Data Archive; without it PI hides the server. Tags will not be readable.' })
    else if (want && !chosen) add({ id: 'data_archives', title: 'PI Data Archives', status: 'fail', detail: `No PI Data Archive named "${want}". Visible: ${items.map(d => d.Name).join(', ')}.`, fix: 'Correct "Default PI Data Archive", or leave it blank if there is only one.' })
    else add({ id: 'data_archives', title: 'PI Data Archives', status: down.length ? 'warn' : !chosen ? 'warn' : 'pass', detail: `${items.map(d => `${d.Name}${d.ServerVersion ? ` ${d.ServerVersion}` : ''}${d.IsConnected === false ? ' (not connected)' : ''}`).join(', ')}.${chosen ? ` Tags given by name are read from ${chosen.Name}.` : ''}`,
      ...(down.length ? { fix: `PI Web API cannot reach ${down.join(', ')}. Check that server and the network between PI Web API and it.` } : !chosen ? { fix: 'Several Data Archives: set "Default PI Data Archive" so tags given by name go to the right one (the AI can still use full paths).' } : {}) })
    if (chosen) dsWebId = chosen.WebId
  } catch (e) { add({ id: 'data_archives', title: 'PI Data Archives', status: 'fail', detail: (e as Error).message }) }

  // 6. AF databases
  let dbWebId = ''
  try {
    const r = await get(t, 'assetservers')
    const servers = r.status === 200 ? (json(r)?.Items || []) as Array<{ WebId: string; Name: string }> : []
    const dbs: Array<{ WebId: string; Name: string; Path: string }> = []
    for (const s of servers) { const d = await get(t, `assetservers/${encodeURIComponent(s.WebId)}/assetdatabases`); if (d.status === 200) dbs.push(...(json(d)?.Items || [])) }
    const want = String(vals.PI_AF_DATABASE || '').trim().toLowerCase()
    const chosen = want ? dbs.find(d => d.Path.toLowerCase() === want || d.Name.toLowerCase() === want) : dbs.length === 1 ? dbs[0] : undefined
    if (!dbs.length) add({ id: 'af_databases', title: 'AF databases', status: 'warn', detail: servers.length ? 'AF servers are visible but no database can be read.' : 'No AF server visible.', fix: 'Optional: asset hierarchy and event frames need read access to an AF database (AF security: Read on the database and its elements). Tags still work without AF.' })
    else if (want && !chosen) add({ id: 'af_databases', title: 'AF databases', status: 'fail', detail: `No AF database "${vals.PI_AF_DATABASE}". Visible: ${dbs.map(d => d.Path).join(', ')}.`, fix: 'Copy the database path as shown here (\\\\AFSERVER\\Database), or leave it blank if there is only one.' })
    else add({ id: 'af_databases', title: 'AF databases', status: chosen ? 'pass' : 'warn', detail: `${dbs.map(d => d.Path).join(', ')}.${chosen ? ` Assets and event frames come from ${chosen.Path}.` : ''}`, ...(!chosen ? { fix: 'Several AF databases: set "Default AF database" so asset questions go to the right one.' } : {}) })
    if (chosen) dbWebId = chosen.WebId
  } catch (e) { add({ id: 'af_databases', title: 'AF databases', status: 'warn', detail: (e as Error).message }) }

  // 7. Read access
  try {
    const parts: string[] = []
    let status: PiStep['status'] = 'pass'
    if (dsWebId) {
      const p = await get(t, `dataservers/${encodeURIComponent(dsWebId)}/points`, { nameFilter: '*', maxCount: '1', selectedFields: 'Items.WebId;Items.Name' })
      const it = p.status === 200 ? (json(p)?.Items || [])[0] : null
      if (it) {
        firstPoint = it
        const v = await get(t, `streams/${encodeURIComponent(it.WebId)}/value`)
        const vv = v.status === 200 ? json(v) : null
        parts.push(vv ? `read point ${it.Name}: current value ${typeof vv.Value === 'object' && vv.Value ? vv.Value.Name : vv.Value} at ${vv.Timestamp}` : `listed point ${it.Name} but its value was refused (HTTP ${v.status})`)
        if (!vv) status = 'warn'
      } else { parts.push(`could not list points (HTTP ${p.status})`); status = 'warn' }
    }
    if (dbWebId) {
      const e = await get(t, `assetdatabases/${encodeURIComponent(dbWebId)}/elements`, { maxCount: '1000', searchFullHierarchy: 'true', selectedFields: 'Items.Name' })
      const n = e.status === 200 ? (json(e)?.Items || []).length : -1
      res.counts.af_elements = n >= 1000 ? '1,000+' : n
      parts.push(n >= 0 ? `${n >= 1000 ? '1,000+' : n} AF elements` : `AF elements refused (HTTP ${e.status})`)
      if (n < 0) status = 'warn'
    }
    if (parts.length) add({ id: 'read_access', title: 'What the account can read', status, detail: parts.join('; ') + '.', ...(status !== 'pass' ? { fix: 'Give the account read access: a PI mapping with Read on the points (PI Data Archive) and Read on the AF database (AF security).' } : {}) })
  } catch (e) { add({ id: 'read_access', title: 'What the account can read', status: 'warn', detail: (e as Error).message }) }

  // 8. Least privilege (what can be said without writing)
  const who = String(res.identity?.name || vals.PI_USER || '')
  const adminish = /(^|\\|\/)(piadmin|administrator|admin|piadmins)$/i.test(who)
  add({ id: 'least_privilege', title: 'Least privilege', status: adminish ? 'warn' : 'pass',
    detail: adminish ? `The account looks like an administrator (${who}).` : `Mosaic sends only GET requests to PI Web API, so it cannot change PI. ${who ? `The account (${who}) should` : 'The account should'} still be read-only in PI itself.`,
    fix: adminish ? 'Use a dedicated service account mapped to a read-only PI identity (e.g. PI Users / PIWorld with Read only) and with AF Read only. Never piadmin.' : 'Keep its PI mapping read-only (no Write on points or the Data Archive) and AF access Read only, so a leaked password could not change data.' })

  // 9. Response time: a one-day summary on a real point
  if (firstPoint) {
    try {
      const r = await get(t, `streams/${encodeURIComponent(firstPoint.WebId)}/summary`, { startTime: '*-1d', endTime: '*', summaryType: 'Average' }, 30000)
      add({ id: 'response_time', title: 'Response time', status: r.status !== 200 ? 'warn' : r.ms > 8000 ? 'warn' : 'pass', detail: r.status === 200 ? `A one-day summary of ${firstPoint.Name} took ${(r.ms / 1000).toFixed(1)} s.` : `A summary was refused (HTTP ${r.status}): ${errText(r.body)}`, ...(r.ms > 8000 ? { fix: 'PI is slow to answer; large questions will take longer. The connector waits up to 60 s per request and sends at most 4 at a time.' } : {}) })
    } catch (e) { add({ id: 'response_time', title: 'Response time', status: 'warn', detail: (e as Error).message }) }
  }

  res.ok = !res.steps.some(s => s.status === 'fail')
  return res
}

export function piReportMarkdown(r: PiCheckResult, meta: { site?: string; by?: string; mosaicVersion?: string; url?: string } = {}): string {
  const mark = { pass: 'Pass', warn: 'Check', fail: 'Fix', skip: 'Later' }
  const lines = [`# AVEVA PI connection: commissioning record`, '', `- Site: ${meta.site || '-'}`, `- PI Web API: ${meta.url || '-'}`, `- Checked: ${r.at} by ${meta.by || '-'}${meta.mosaicVersion ? ` (Mosaic ${meta.mosaicVersion})` : ''}`, `- Result: ${r.ok ? 'ready to connect' : 'not ready'}`, '']
  if (r.cert) lines.push(`Certificate: ${r.cert.subject}, issued by ${r.cert.issuer}, valid to ${r.cert.valid_to}, SHA-256 ${fmt(r.cert.sha256)}${r.cert.trusted ? ' (publicly trusted)' : ''}.`, '')
  lines.push('| Check | Result | Detail | What to do |', '|---|---|---|---|')
  for (const s of r.steps) lines.push(`| ${s.title} | ${mark[s.status]} | ${s.detail.replace(/\|/g, '\\|')} | ${(s.fix || '').replace(/\n/g, ' ').replace(/\|/g, '\\|')} |`)
  lines.push('', 'No credentials are included in this record. Mosaic only sent GET requests.')
  return lines.join('\n')
}
