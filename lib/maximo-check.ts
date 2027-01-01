// lib/maximo-check.ts — setup checks for an IBM Maximo connection (Settings → MCP servers → IBM Maximo).
// Run inside Mosaic with the values typed in the form, before anything is saved or started. Read-only:
// every request is a GET; the checks never create, change or delete anything in Maximo.
//
//   address            https, ends with /maximo, plain http only when explicitly allowed
//   certificate        publicly trusted, or pinned (SHA-256) — the API key is sent only after the pin matches;
//                      expiry within 30 days is flagged
//   api_key            /api/whoami answers for the key: user, default site, language, time zone
//   object_access      a count on each object the connector reads (work orders, assets, …): readable or not
//   least_privilege    whether the key's user can read user/security records or is in an administrator group
//   sites              each site in "Sites this connection may read" exists
//   response_time      how long Maximo takes to answer a count on work orders
import tls from 'node:tls'
import net from 'node:net'
import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import { readTlsCert, certExpiryFinding } from './mcp-kepware'

export interface MaximoStep { id: string; title: string; status: 'pass' | 'warn' | 'fail' | 'skip'; detail: string; fix?: string }
export interface MaximoCheckResult { ok: boolean; at: string; steps: MaximoStep[]; coverage?: Record<string, AreaAccess>; security_recipe?: SecurityRecipe; cert?: { sha256: string; subject: string; issuer: string; valid_to: string; trusted: boolean }; user?: Record<string, unknown>; counts?: Record<string, number | string> }
export type MaximoAuth = 'apikey' | 'maxauth' | 'basic'
export interface MaximoTarget { root: URL; apiPath: string; pin: string; caPem: string; apikey: string; allowHttp: boolean; auth?: MaximoAuth; user?: string; password?: string }
export type MaximoGet = (t: MaximoTarget, rel: string, params?: Record<string, string>, timeoutMs?: number) => Promise<{ status: number; body: string; ms: number }>

const OBJECTS: Array<[string, string]> = [['workorders', 'mxapiwodetail'], ['assets', 'mxapiasset'], ['locations', 'mxapioperloc'], ['pms', 'mxapipm'], ['srs', 'mxapisr'], ['inventory', 'mxapiinventory'], ['sites', 'mxapisite']]
const fmt = (h: string) => (h.match(/.{2}/g) || []).join(':')
const normPin = (v?: string) => String(v || '').replace(/[^0-9a-f]/gi, '').toUpperCase()
const pemFix = (t: string) => t.replace(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/g, (_m, kind, body) => `-----BEGIN ${kind}-----\n${(body.replace(/\s+/g, '').match(/.{1,64}/g) || []).join('\n')}\n-----END ${kind}-----\n`)

export function maximoTarget(v: Record<string, string>): MaximoTarget {
  const raw = String(v.MAXIMO_URL || '').trim().replace(/\/+$/, '')
  if (!raw) throw new Error('Enter the Maximo address (https://<manage-host>/maximo).')
  let root: URL
  try { root = new URL(raw) } catch { throw new Error(`Not a web address: ${raw}`) }
  if (root.protocol !== 'https:' && root.protocol !== 'http:') throw new Error('The Maximo address must start with https://')
  return { root, apiPath: '/' + String(v.MAXIMO_API_PATH || '/api').replace(/^\/+|\/+$/g, ''), pin: normPin(v.MAXIMO_CERT_SHA256), caPem: String(v.MAXIMO_CA_PEM || '').trim(), apikey: String(v.MAXIMO_APIKEY || '').trim(), allowHttp: String(v.MAXIMO_ALLOW_HTTP || '').trim() === '1',
    auth: authModeOf(v), user: String(v.MAXIMO_USER || '').trim(), password: v.MAXIMO_PASSWORD == null ? '' : String(v.MAXIMO_PASSWORD) }
}
export function authModeOf(v: Record<string, string>): MaximoAuth {
  const m = String(v.MAXIMO_AUTH || '').trim().toLowerCase()
  if (m === 'maxauth' || m === 'basic' || m === 'apikey') return m
  return String(v.MAXIMO_APIKEY || '').trim() ? 'apikey' : (String(v.MAXIMO_USER || '').trim() ? 'maxauth' : 'apikey')
}
// The credential header for a target, as the connector sends it (never in the URL).
export function authHeader(t: MaximoTarget): Record<string, string> {
  const cred = Buffer.from(`${t.user || ''}:${t.password || ''}`).toString('base64')
  return t.auth === 'maxauth' ? { maxauth: cred } : t.auth === 'basic' ? { Authorization: `Basic ${cred}` } : { apikey: t.apikey }
}

/** One GET to Maximo's REST API, with the same trust rules as the connector: pinned (TLS first, compare, then
 *  the request on that socket), or verified against the public CAs / the given CA PEM. */
export const maximoGet: MaximoGet = (t, rel, params = {}, timeoutMs = 20_000) => new Promise((resolve, reject) => {
  const u = new URL(`${t.root.pathname.replace(/\/+$/, '')}${t.apiPath}/${rel.replace(/^\/+/, '')}`, t.root.origin)
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  const t0 = Date.now()
  let done = false
  const finish = (fn: () => void) => { if (!done) { done = true; clearTimeout(timer); fn() } }
  const timer = setTimeout(() => finish(() => reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`))), timeoutMs)
  const headers = { ...authHeader(t), Accept: 'application/json', Host: t.root.host, Connection: 'close' }
  const onRes = (res: http.IncomingMessage) => {
    const chunks: Buffer[] = []
    res.on('data', c => chunks.push(c as Buffer))
    res.on('end', () => finish(() => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8'), ms: Date.now() - t0 })))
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

/** Is the certificate trusted by the public CAs (Node's bundle) for this host name? */
export function publiclyTrusted(host: string, port: number, timeoutMs = 8000): Promise<{ trusted: boolean; reason?: string }> {
  return new Promise(resolve => {
    const s = tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false, timeout: timeoutMs })
    s.once('secureConnect', () => { const ok = s.authorized; const why = s.authorizationError ? String(s.authorizationError) : undefined; s.destroy(); resolve({ trusted: ok, reason: why }) })
    s.once('error', e => resolve({ trusted: false, reason: e.message }))
    s.once('timeout', () => { s.destroy(); resolve({ trusted: false, reason: 'timeout' }) })
  })
}

const errText = (body: string) => { try { const j = JSON.parse(body); const e = j?.Error || j; return [e?.reasonCode, e?.message].filter(Boolean).join(' ').slice(0, 300) } catch { return body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) } }

export interface MaximoCheckDeps { get?: MaximoGet; cert?: typeof readTlsCert; trusted?: typeof publiclyTrusted; now?: () => number }

export async function runMaximoChecks(vals: Record<string, string>, deps: MaximoCheckDeps = {}): Promise<MaximoCheckResult> {
  const get = deps.get || maximoGet, certOf = deps.cert || readTlsCert, trustOf = deps.trusted || publiclyTrusted, now = deps.now || Date.now
  const res: MaximoCheckResult = { ok: false, at: new Date(now()).toISOString(), steps: [] }
  const add = (s: MaximoStep) => { res.steps.push(s); return s }
  let t: MaximoTarget
  try { t = maximoTarget(vals) } catch (e) { add({ id: 'address', title: 'Maximo address', status: 'fail', detail: (e as Error).message }); return res }

  // 1. Address
  const path = t.root.pathname.replace(/\/+$/, '')
  if (t.root.protocol === 'http:' && !t.allowHttp) { add({ id: 'address', title: 'Maximo address', status: 'fail', detail: 'The address uses plain http://, so the API key would cross the network unencrypted.', fix: 'Use the https:// address. Only on an isolated network, set "Allow plain HTTP" to 1.' }); return res }
  add({ id: 'address', title: 'Maximo address', status: /\/maximo$/i.test(path) ? 'pass' : 'warn', detail: `${t.root.origin}${path}${t.apiPath}`, ...(/\/maximo$/i.test(path) ? {} : { fix: 'The address normally ends with /maximo (the Manage application root). Open Manage in a browser and copy the address up to and including /maximo.' }) })

  // 2. Certificate
  if (t.root.protocol === 'https:') {
    const port = Number(t.root.port || 443)
    try {
      const [c, tr] = await Promise.all([certOf(t.root.hostname, port), trustOf(t.root.hostname, port)])
      res.cert = { sha256: c.sha256, subject: c.subject, issuer: c.issuer, valid_to: c.validTo, trusted: tr.trusted }
      if (t.pin && t.pin !== c.sha256) add({ id: 'certificate', title: 'Certificate', status: 'fail', detail: `Maximo presents SHA-256 ${fmt(c.sha256)} (${c.subject}), not the confirmed ${fmt(t.pin)}. The API key was not sent.`, fix: 'If the certificate was renewed on purpose, check the new fingerprint with whoever runs Maximo and confirm it here. Otherwise something else answers at this address.' })
      else if (t.pin) add({ id: 'certificate', title: 'Certificate', status: 'pass', detail: `Pinned: ${c.subject}, SHA-256 ${fmt(c.sha256)}${tr.trusted ? ', also publicly trusted' : ''}; valid to ${c.validTo}.` })
      else if (tr.trusted) add({ id: 'certificate', title: 'Certificate', status: 'pass', detail: `Publicly trusted: ${c.subject}, issued by ${c.issuer}; valid to ${c.validTo}. Pinning it is optional (it also blocks a swapped certificate).` })
      else add({ id: 'certificate', title: 'Certificate', status: 'fail', detail: `Not publicly trusted (${tr.reason || 'unknown issuer'}): ${c.subject}${c.selfSigned ? ' (self-signed)' : ''}, SHA-256 ${fmt(c.sha256)}.`, fix: 'Compare this fingerprint with Maximo\'s certificate (ask whoever runs Maximo, or view it in a browser on a trusted network), then press "Use this certificate" to pin it.' })
      const exp = certExpiryFinding(c.validTo, 'Maximo', now())
      if (exp) add({ id: 'cert_expiry', title: 'Certificate expiry', status: exp.severity === 'error' ? 'fail' : 'warn', detail: exp.message.replace('Kepware', 'Maximo'), fix: 'Plan the renewal with whoever runs Maximo; Mosaic stops until a renewed pinned certificate is confirmed.' })
    } catch (e) {
      add({ id: 'certificate', title: 'Maximo reachable', status: 'fail', detail: `No TLS answer from ${t.root.host}: ${(e as Error).message}.`, fix: 'Check the address, DNS, and that the firewall allows HTTPS from the Mosaic server to Maximo.' })
      return res
    }
    if (res.steps.some(s => s.id === 'certificate' && s.status === 'fail')) return res
  }

  // 3. Sign-in (API key, Maximo native user/password, or HTTP Basic)
  const mode = t.auth || 'apikey'
  const signTitle = mode === 'apikey' ? 'API key' : mode === 'maxauth' ? 'Sign-in (Maximo user)' : 'Sign-in (HTTP Basic)'
  if (mode === 'apikey' && !t.apikey) { add({ id: 'api_key', title: signTitle, status: 'fail', detail: 'No API key entered.', fix: 'Create an API key for the read-only Maximo user and paste it, or choose user and password sign-in (Maximo 7.6 without API keys).' }); return res }
  if (mode !== 'apikey' && (!t.user || !t.password)) { add({ id: 'api_key', title: signTitle, status: 'fail', detail: 'User or password not entered.', fix: 'Enter the read-only Maximo user and its password.' }); return res }
  if (mode !== 'apikey' && t.root.protocol === 'http:') add({ id: 'plain_http_password', title: 'Password over plain HTTP', status: 'warn', detail: 'The Maximo password crosses the network unencrypted on every request.', fix: 'Use https:// unless this network is isolated.' })
  let me: Record<string, unknown> = {}
  try {
    const r = await get(t, 'whoami')
    if (r.status === 200) {
      try { me = JSON.parse(r.body) } catch { add({ id: 'api_key', title: signTitle, status: 'fail', detail: 'Maximo answered with a page that is not JSON (a login page or a proxy in between).', fix: 'Use the Manage address itself (…/maximo), not a portal or SSO page, and make sure nothing between Mosaic and Maximo rewrites requests.' }); return res }
      // MAS 8/9 whoami: loginID is the sign-in name (often an email), loginUserName the Maximo user id, personId the person.
      res.user = { userid: me.loginUserName ?? me.userId ?? me.userid ?? me.loginID, login: me.loginID, personid: me.personId ?? me.personid, name: me.displayName ?? me.displayname, default_site: me.insertSite ?? me.defaultSite, default_org: me.insertOrg ?? me.defaultOrg, language: me.langcode, time_zone: me.timezone }
      add({ id: 'api_key', title: signTitle, status: 'pass', detail: `Accepted. Signed in as ${res.user.userid}${res.user.name ? ` (${res.user.name})` : ''}; default site ${res.user.default_site || 'none'}, language ${res.user.language || '?'}, time zone ${res.user.time_zone || '?'}. (${r.ms} ms)` })
    } else if (r.status === 401 || r.status === 403) { add({ id: 'api_key', title: signTitle, status: 'fail', detail: `Refused (HTTP ${r.status}): ${errText(r.body)}`, fix: mode === 'apikey' ? 'The key is wrong, revoked or expired. Create a new API key for the read-only user (Manage: user menu → Profile → API keys) and paste it.' : mode === 'maxauth' ? 'The user or password is wrong, the user is blocked or inactive, or this Maximo does not use native sign-in (with LDAP or application-server security choose HTTP Basic).' : 'The user or password is wrong, or this Maximo uses native sign-in (choose Maximo user sign-in) or SSO (API key sign-in).' }); return res }
    else if (r.status === 404) { add({ id: 'api_key', title: signTitle, status: 'fail', detail: `${t.apiPath}/whoami was not found (HTTP 404).`, fix: t.apiPath === '/api' ? 'Check the address ends with /maximo. Very old Maximo 7.6 systems need the API route /oslc instead of /api.' : 'Try the API route /api.' }); return res }
    else { add({ id: 'api_key', title: signTitle, status: 'fail', detail: `HTTP ${r.status}: ${errText(r.body)}` }); return res }
  } catch (e) {
    const m = (e as Error).message
    add({ id: 'api_key', title: signTitle, status: 'fail', detail: m.startsWith('CERT_CHANGED') ? `The certificate changed between checks; the ${mode === 'apikey' ? 'key' : 'password'} was not sent.` : `Request failed: ${m}` }); return res
  }

  // 4. Object access (counts only — no records read)
  res.counts = {}
  let readable = 0
  const forbidden: string[] = []
  let woMs = 0
  let noSite = false
  await Promise.all(OBJECTS.map(async ([name, os]) => {
    try {
      const r = await get(t, `os/${os}`, { lean: '1', count: '1' })
      if (r.status === 200) { const n = JSON.parse(r.body)?.totalCount; res.counts![name] = typeof n === 'number' ? n : '?'; readable++; if (name === 'workorders') woMs = r.ms }
      else { const nosite = /BMXAA9886E/.test(r.body); if (nosite) noSite = true; res.counts![name] = nosite ? 'no site access' : `HTTP ${r.status}`; if (r.status === 403) forbidden.push(name); else if (r.status !== 404) forbidden.push(`${name} (HTTP ${r.status})`) }
    } catch (e) { res.counts![name] = `error: ${(e as Error).message}` }
  }))
  const list = OBJECTS.map(([n]) => `${n} ${typeof res.counts![n] === 'number' ? (res.counts![n] as number).toLocaleString('en-GB') : res.counts![n]}`).join(', ')
  add({ id: 'object_access', title: 'What the key can read', status: readable === 0 ? 'fail' : forbidden.length || readable < OBJECTS.length ? 'warn' : 'pass', detail: list,
    ...(noSite ? { fix: 'Maximo says the key\'s user has no access to any site (BMXAA9886E), so work orders, assets, locations, PMs and inventory are hidden. In Security Groups, give the user\'s group the sites it should read (Sites tab, or "Authorize Group for All Sites"), then run the checks again.' } : readable === 0 ? { fix: 'The user cannot read any of these. Give its security group read access to Work Order Tracking, Assets, Locations, Preventive Maintenance, Service Requests and Inventory.' } : forbidden.length || readable < OBJECTS.length ? { fix: `Not readable: ${OBJECTS.filter(([n]) => typeof res.counts![n] !== 'number').map(([n]) => n).join(', ')}. Mosaic answers without them; to include them, give the user's security group read access to those applications (or enable the object structure for the REST API).` } : {}) })

  // 4b. Coverage by business area: what this Maximo offers (apimeta) and what this key may count or read there.
  try {
    const cov = await coverageByArea(t, get, vals.MAXIMO_ALLOW_PEOPLE !== '0')
    res.coverage = cov.areas
    add({ id: 'coverage', title: 'Coverage by area', status: cov.status, detail: cov.detail, ...(cov.fix ? { fix: cov.fix } : {}) })
    const recipe = securityRecipe(cov.raw, cov.apps, { sites: String(vals.MAXIMO_SITES || '').split(',').map(x => x.trim().toUpperCase()).filter(Boolean), writes: vals.MAXIMO_ALLOW_WRITE === '1', people: vals.MAXIMO_ALLOW_PEOPLE !== '0' })
    res.security_recipe = recipe
    add({ id: 'security_recipe', title: 'Maximo security group for this connection', status: recipe.needed ? 'warn' : 'pass', detail: recipe.needed ? 'To read every area, the Maximo administrator needs to grant the following (read only):' : 'The user can read every area Mosaic checked. Keep its group read-only:', fix: recipe.text })
  } catch (e) { add({ id: 'coverage', title: 'Coverage by area', status: 'skip', detail: `Not checked: ${(e as Error).message}` }) }

  // 5. Least privilege: reading user/security records is more than the connector needs.
  try {
    const uid = String(res.user?.userid || '')
    const r = await get(t, 'os/mxapiuser', { lean: '1', 'oslc.select': 'userid,groupuser{groupname}', 'oslc.where': `userid="${uid.replace(/"/g, '')}"` })
    // API key records: readable by the key's user is more than Mosaic needs (seen on a MAS 9 trial user).
    const ak = await get(t, 'os/mxapiapikey', { lean: '1', count: '1' }).catch(() => null)
    const akN = ak && ak.status === 200 ? (() => { try { return JSON.parse(ak.body)?.totalCount } catch { return null } })() : null
    if (r.status !== 200 && typeof akN === 'number') {
      add({ id: 'least_privilege', title: 'Least privilege', status: 'warn', detail: `The key's user can see ${akN} API key record(s) in Maximo, which the connector never needs (Mosaic does not read them).`, fix: 'Use a dedicated user whose security group has no access to the API Keys / user and security applications.' })
    } else if (r.status === 200) {
      let groups: string[] = []
      try { groups = (JSON.parse(r.body)?.member?.[0]?.groupuser || []).map((g: { groupname?: string }) => String(g.groupname || '')) } catch { /* */ }
      const admin = groups.filter(g => /ADMIN|MAXEVERYONE?ADMIN|^MAXADMIN$/i.test(g))
      add({ id: 'least_privilege', title: 'Least privilege', status: 'warn', detail: admin.length ? `The key's user is in administrator group(s) ${admin.join(', ')} and can read user and security records.` : `The key's user can read user records${groups.length ? ` (groups: ${groups.join(', ')})` : ''}, which the connector does not need.`,
        fix: 'Use a dedicated user in a group that can only read the maintenance applications (no Save, Delete, Change Status, and no user or security applications). Mosaic never writes to Maximo, but a narrower key limits what a leaked key could do.' })
    } else add({ id: 'least_privilege', title: 'Least privilege', status: 'pass', detail: `The key's user cannot read user, security or API key records (HTTP ${r.status}${/BMXAA4216E/.test(r.body) ? ': MXAPIUSER does not exist on this version' : ''}), as it should. Mosaic only sends GET requests; whether the user may save records in Maximo cannot be checked without trying, so keep its group read-only.` })
  } catch (e) { add({ id: 'least_privilege', title: 'Least privilege', status: 'skip', detail: `Not checked: ${(e as Error).message}` }) }

  // 6. Sites
  const sites = String(vals.MAXIMO_SITES || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
  if (sites.length) {
    try {
      const r = await get(t, 'os/mxapisite', { lean: '1', 'oslc.select': 'siteid', 'oslc.pageSize': '500' })
      const have = new Set<string>(r.status === 200 ? (JSON.parse(r.body)?.member || []).map((m: { siteid?: string }) => String(m.siteid || '').toUpperCase()) : [])
      const missing = sites.filter(s => !have.has(s))
      add({ id: 'sites', title: 'Sites', status: r.status !== 200 ? 'warn' : missing.length ? 'fail' : 'pass', detail: r.status !== 200 ? `Could not list sites (HTTP ${r.status}); the restriction ${sites.join(', ')} will still be applied to every query.` : missing.length ? `Not found in Maximo: ${missing.join(', ')}. Sites here: ${[...have].join(', ')}.` : `Restricted to ${sites.join(', ')}.`,
        ...(missing.length ? { fix: 'Correct the site IDs (as Maximo shows them, e.g. BEDFORD).' } : {}) })
    } catch (e) { add({ id: 'sites', title: 'Sites', status: 'warn', detail: `Could not list sites: ${(e as Error).message}` }) }
  }

  // 7. Response time
  if (woMs) add({ id: 'response_time', title: 'Response time', status: woMs > 8000 ? 'warn' : 'pass', detail: `Counting work orders took ${(woMs / 1000).toFixed(1)} s.`, ...(woMs > 8000 ? { fix: 'Maximo is slow to answer; big questions will take longer. The connector waits up to 60 s per request and paces its requests (4 at a time).' } : {}) })

  res.ok = !res.steps.some(s => s.status === 'fail')
  return res
}

export function maximoReportMarkdown(r: MaximoCheckResult, meta: { site?: string; by?: string; mosaicVersion?: string; url?: string; sites?: string } = {}): string {
  const mark = { pass: 'PASS', warn: 'CHECK', fail: 'FIX', skip: 'LATER' } as const
  const lines = [
    `# Maximo connection commissioning record${meta.site ? `: ${meta.site}` : ''}`, '',
    '| | |', '|---|---|',
    `| Checked | ${r.at} |`, `| By | ${meta.by || ''} |`, `| Mosaic | ${meta.mosaicVersion || ''} |`, `| Maximo | ${meta.url || ''} |`,
    ...(r.user ? [`| Maximo user | ${r.user.userid} (default site ${r.user.default_site || 'none'}, time zone ${r.user.time_zone || '?'}) |`] : []),
    `| Sites | ${meta.sites || 'all the user may read'} |`,
    ...(r.cert ? [`| Certificate | ${r.cert.subject}; SHA-256 ${fmt(r.cert.sha256)}; ${r.cert.trusted ? 'publicly trusted' : 'pinned'}; valid to ${r.cert.valid_to} |`] : []),
    ...(r.counts ? [`| Records | ${Object.entries(r.counts).map(([k, v]) => `${k} ${v}`).join(', ')} |`] : []),
    `| Overall | ${r.ok ? 'Ready to connect' : 'Not ready: items marked FIX'} |`, '',
    '## Checks', '', '| Result | Check | Detail | What to do |', '|---|---|---|---|',
    ...r.steps.map(s => `| ${mark[s.status]} | ${s.title} | ${s.detail.replace(/\|/g, '/').replace(/\n/g, ' ')} | ${(s.fix || '').replace(/\|/g, '/').replace(/\n/g, ' ')} |`),
    ...(r.coverage ? ['', '## Coverage by area', '', '| Area | Access | Object structures tried |', '|---|---|---|',
      ...Object.values(r.coverage).filter(a => a.access !== 'not_found').map(a => `| ${a.label} | ${a.access.replace('_', ' ')}${a.code ? ` (${a.code})` : ''} | ${Object.entries(a.objects).map(([k, v]) => `${k}: ${v}`).join('; ').replace(/\|/g, '/')} |`)] : []),
    ...(r.security_recipe ? ['', '## For the Maximo administrator: security group for this connection', '', ...r.security_recipe.text.split('\n').map(l => `- ${l}`)] : []),
    '', 'Mosaic reads Maximo with GET requests on its REST API (writes only if enabled, each approved by a person). Nothing in Maximo was changed by these checks. This record contains no credentials.',
  ]
  return lines.join('\n') + '\n'
}

// --- coverage by business area --------------------------------------------------------------------------
// @ts-ignore plain ES module shared with the connector
import { areaOf, readable as osReadable, AREA_LABEL } from '../tools/maximo-connector/maximo-catalog.mjs'

export type Access = 'read' | 'count' | 'no_site' | 'no_org' | 'not_authorised' | 'not_found' | 'error'
export interface AreaAccess { label: string; access: Access; objects: Record<string, string>; code?: string }

// The object structures tried per area, most important first (only those this Maximo offers are tried).
export const AREA_PROBES: Record<string, string[]> = {
  work: ['mxapiwodetail', 'mxapiworklog', 'mxapiassignment'], assets: ['mxapiasset', 'mxapioperloc', 'mxapiassetstatus'],
  plans: ['mxapipm', 'mxapijobplan', 'mxapiskdproject'], servicedesk: ['mxapisr', 'mxapiincident', 'mxapiproblem'],
  inventory: ['mxapiinventory', 'mxapiitem', 'mxapiinvissue'], purchasing: ['mxapipo', 'mxapipr', 'mxapireceipt', 'mxapiinvoice', 'mxapivendor', 'mxapicontract'],
  labour: ['mxapilabor', 'mxapicraft', 'mxapiperson'], safety: ['mxapihazard'], finance: ['mxapigltxn', 'mxapicoa'],
  condition: ['mxapimeter', 'mxapimeterdata', 'mxapiinspresult'], failure: ['mxapifailurelist', 'mxapifailurecode'],
  health: ['mxapiahhistory', 'mxapiaioassetscore', 'mxapiahassetapmval'], documents: ['mxapidocinfo'], kpi: ['mxapikpimain', 'mxapikpihistory'],
}

export function classifyAccess(status: number, body: string): { access: Access; code?: string } {
  const code = /BMXAA\d{4}[A-Z]/.exec(body || '')?.[0]
  if (status === 200) return { access: 'read' }
  if (/BMXAA9886E/.test(body)) return { access: 'no_site', code }
  if (/BMXAA9887E/.test(body)) return { access: 'no_org', code }
  if (/BMXAA0024E/.test(body)) return { access: 'count', code }
  if (status === 403 || /BMXAA9301E/.test(body)) return { access: 'not_authorised', code }
  if (status === 404) return { access: 'not_found', code }
  return { access: 'error', code: code || `HTTP ${status}` }
}

const RANK: Access[] = ['read', 'count', 'no_site', 'no_org', 'not_authorised', 'error', 'not_found']
const WORDS: Record<Access, string> = { read: 'readable', count: 'count only', no_site: 'refused: no site access', no_org: 'refused: no organisation access', not_authorised: 'refused: not authorised', not_found: 'not in this Maximo', error: 'error' }

export async function coverageByArea(t: MaximoTarget, get: MaximoGet, allowPeople = true): Promise<{ status: 'pass' | 'warn' | 'fail'; detail: string; fix?: string; areas: Record<string, AreaAccess>; apps: Record<string, string>; raw: Record<string, Record<string, { access: Access; code?: string; n?: number }>> }> {
  let offered: string[] | null = null
  const apps: Record<string, string> = {}
  try {
    const r = await get(t, 'apimeta', { lean: '1' })
    if (r.status === 200) { const j = JSON.parse(r.body); const list = Array.isArray(j) ? j : j?.member; if (Array.isArray(list)) { offered = list.map((x: { osName?: string }) => String(x?.osName || '').toLowerCase()).filter(Boolean); for (const x of list as Array<{ osName?: string; authApp?: string }>) if (x?.osName && x.authApp) apps[String(x.osName).toLowerCase()] = String(x.authApp).toUpperCase() } }
  } catch { /* older Maximo: probe the list as is */ }
  const jobs: Array<[string, string]> = []
  for (const [area, list] of Object.entries(AREA_PROBES)) for (const os of list) {
    if (offered && !offered.includes(os)) continue
    if (!osReadable(os, { allowPeople })) continue
    jobs.push([area, os])
  }
  const result: Record<string, Record<string, { access: Access; code?: string; n?: number }>> = {}
  let i = 0
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (i < jobs.length) {
      const [area, os] = jobs[i++]
      let out: { access: Access; code?: string; n?: number }
      try {
        const c = await get(t, `os/${os}`, { lean: '1', count: '1' })
        if (c.status !== 200) out = classifyAccess(c.status, c.body)
        else {
          const n = JSON.parse(c.body)?.totalCount
          const rd = await get(t, `os/${os}`, { lean: '1', 'oslc.select': '*', 'oslc.pageSize': '1' })
          out = rd.status === 200 ? { access: 'read', n } : { ...classifyAccess(rd.status, rd.body), n }
          if (out.access === 'error' && rd.status === 400 && !/BMXAA0024E/.test(rd.body)) out = { access: 'count', code: out.code, n }
        }
      } catch (e) { out = { access: 'error', code: (e as Error).message.slice(0, 80) } }
      ;(result[area] ||= {})[os] = out
    }
  }))
  const areas: Record<string, AreaAccess> = {}
  for (const area of Object.keys(AREA_PROBES)) {
    const objs = result[area]
    if (!objs) { areas[area] = { label: AREA_LABEL[area], access: offered ? 'not_found' : (allowPeople || area !== 'labour' ? 'not_found' : 'not_authorised'), objects: {} }; continue }
    const best = Object.values(objs).map(o => o.access).sort((a, b) => RANK.indexOf(a) - RANK.indexOf(b))[0]
    const code = Object.values(objs).find(o => o.access === best)?.code
    areas[area] = { label: AREA_LABEL[area], access: best, ...(code ? { code } : {}),
      objects: Object.fromEntries(Object.entries(objs).map(([os, o]) => [os, `${WORDS[o.access]}${typeof o.n === 'number' ? ` (${o.n.toLocaleString('en-GB')} records)` : ''}${o.code && o.access !== 'read' && o.access !== 'count' ? ` ${o.code}` : ''}`])) }
  }
  const tried = Object.values(areas).filter(a => a.access !== 'not_found')
  const readN = tried.filter(a => a.access === 'read').length
  const detail = `${offered ? `This Maximo offers ${offered.length} object structures. ` : ''}Readable in ${readN} of ${tried.length} areas. ` +
    Object.values(areas).map(a => `${a.label}: ${WORDS[a.access]}`).join(' · ')
  const fixes: string[] = []
  if (tried.some(a => a.access === 'no_site')) fixes.push('No site access (BMXAA9886E): in Security Groups, authorise the user\'s group for the sites it should read.')
  if (tried.some(a => a.access === 'no_org')) fixes.push('No organisation access (BMXAA9887E): authorise the group for the organisation (vendors, contracts, labour, crafts, hazards, failure codes and GL are organisation-level).')
  if (tried.some(a => a.access === 'count')) fixes.push('Count only (BMXAA0024E): the group may count but not read; give it read access to the application behind each object (Service Requests, Incidents, Job Plans …). Mosaic still answers counts and breakdowns.')
  if (tried.some(a => a.access === 'not_authorised')) fixes.push('Not authorised (BMXAA9301E): in Object Structures, set the authorisation application and grant the group read access.')
  return { status: readN === 0 ? 'fail' : readN < tried.length ? 'warn' : 'pass', detail, ...(fixes.length ? { fix: fixes.join(' ') } : {}), areas, apps, raw: result }
}

// --- least-privilege recipe ------------------------------------------------------------------------------
// What the Maximo administrator should grant the connection's security group, derived from what the coverage
// check saw refused and from Maximo's own list (each object structure's securing application, apimeta authApp).
// Read access only; never the user, security or API key applications.
export interface SecurityRecipe { needed: boolean; sites: string; organisation: boolean; read_applications: Array<{ application: string; for: string[] }>; object_structures: string[]; never: string[]; text: string }
export function securityRecipe(raw: Record<string, Record<string, { access: Access }>>, apps: Record<string, string>, opts: { sites?: string[]; writes?: boolean; people?: boolean } = {}): SecurityRecipe {
  const flat = Object.entries(raw).flatMap(([area, objs]) => Object.entries(objs).map(([os, o]) => ({ area, os, access: o.access })))
  const noSite = flat.some(x => x.access === 'no_site'), noOrg = flat.some(x => x.access === 'no_org')
  const appOf = (os: string) => apps[os] || os.toUpperCase()
  const readApps = new Map<string, Set<string>>()
  for (const x of flat) if (['no_site', 'no_org', 'count', 'not_authorised'].includes(x.access)) { const a = appOf(x.os); if (!readApps.has(a)) readApps.set(a, new Set()); readApps.get(a)!.add(AREA_LABEL[x.area] || x.area) }
  const osAuth = flat.filter(x => x.access === 'not_authorised').map(x => x.os.toUpperCase())
  const never = ['Users and Security Groups', 'API Keys', 'Object Structures / Integration administration', 'System properties and cron tasks', 'Database configuration']
  const sitesText = opts.sites?.length ? opts.sites.join(', ') : 'every site Mosaic should answer for'
  const lines: string[] = []
  if (noSite) lines.push(`Security Groups → the connection's group → Sites: authorise ${sitesText} (the user has no site access, so site-level records are hidden).`)
  if (noOrg) lines.push('Security Groups → the group → Sites/Organisations: authorise the organisation (vendors, contracts, labour, crafts, hazards, failure codes and GL accounts are organisation-level).')
  if (readApps.size) lines.push(`Security Groups → the group → Applications: grant Read on ${[...readApps.keys()].sort().join(', ')}.`)
  if (osAuth.length) lines.push(`Object Structures → ${osAuth.join(', ')}: these use their own authorisation; grant the group Read on the application named in "Authorization Application", or set one.`)
  if (opts.people === false) lines.push('People data is off on this connection: leave Person, Labor and Crafts out of the group.')
  lines.push(opts.writes ? 'Writes are on: add Insert and Save on Work Order Tracking and Service Requests only; no Delete anywhere.' : 'Writes are off: grant no Insert, Save, Delete or Change Status anywhere.')
  lines.push(`Never grant: ${never.join('; ')}.`)
  const needed = noSite || noOrg || readApps.size > 0 || osAuth.length > 0
  return { needed, sites: noSite ? sitesText : 'already authorised', organisation: noOrg, read_applications: [...readApps].map(([application, f]) => ({ application, for: [...f] })).sort((a, b) => a.application.localeCompare(b.application)), object_structures: osAuth, never, text: lines.join('\n') }
}

