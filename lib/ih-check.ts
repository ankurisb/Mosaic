// lib/ih-check.ts — setup checks for a Siemens Insights Hub connection (Settings → Data sources → Industrial connectors
// → Siemens Insights Hub). Run inside Mosaic with the values typed in the form, before anything is saved or started.
// Read-only: only the token request is a POST (that is how OAuth works); every API call is a GET.
//
//   address          https API gateway and token address (plain http only when explicitly allowed); region named
//   certificate      publicly trusted, or pinned (SHA-256) / signed by the given CA (private clouds); expiry flagged
//   sign_in          a token for the technical user (or app credentials): tenant, client, roles, lifetime
//   api_paths        which address style answers (classic /api/<service>/v3 or new /<service>-<n>/v3); the other is
//                    tried and recommended when the chosen one does not answer
//   services         each service the connector uses: readable, role missing, or not offered (private cloud lag →
//                    aggregates v3); asset management and time series are required
//   model            assets, types, aspects; how well named the model is (generic names, missing units)
//   data             a current value from a real asset, and how many gateways are offline
//   least_privilege  admin roles flagged; write operations allowed in Mosaic listed
//   response_time    one day of hourly aggregates on a real asset
import tls from 'node:tls'
import net from 'node:net'
import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import { readTlsCert, certExpiryFinding } from './mcp-kepware'
import { publiclyTrusted } from './maximo-check'

export interface IhStep { id: string; title: string; status: 'pass' | 'warn' | 'fail' | 'skip'; detail: string; fix?: string }
export interface IhCheckResult { ok: boolean; at: string; steps: IhStep[]; cert?: { sha256: string; subject: string; issuer: string; valid_to: string; trusted: boolean }; identity?: Record<string, unknown>; counts?: Record<string, number | string>; recommend?: Record<string, string> }
export type IhAuth = 'technical_user' | 'app_credentials' | 'bearer'
export interface IhTarget { base: URL; style: 'classic' | 'xcelerator'; suffix: string; tokenUrl: string; auth: IhAuth; clientId: string; secret: string; token: string; app: { name: string; version: string; host: string; user: string }; pin: string; caPem: string; proxy: string; allowHttp: boolean; versions: Record<string, string>; writeOps: string[] }
export interface IhResponse { status: number; body: string; ms: number; headers: Record<string, string> }
export type IhReq = (t: IhTarget, url: URL, opts?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }) => Promise<IhResponse>

import { IH_REGIONS, ihResolve } from './ih-regions'
export { IH_REGIONS, ihResolve }

const fmt = (h: string) => (h.match(/.{2}/g) || []).join(':')
const normPin = (v?: string) => String(v || '').replace(/[^0-9a-f]/gi, '').toUpperCase()
const pemFix = (t: string) => t.replace(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/g, (_m, kind, body) => `-----BEGIN ${kind}-----\n${(body.replace(/\s+/g, '').match(/.{1,64}/g) || []).join('\n')}\n-----END ${kind}-----\n`)
const kv = (s: string) => Object.fromEntries(String(s || '').split(',').map(x => x.trim()).filter(Boolean).map(x => { const i = x.indexOf('='); return [x.slice(0, i).trim(), x.slice(i + 1).trim()] }).filter(([k, v]) => k && v))

export function ihTarget(v0: Record<string, string>): IhTarget {
  const v = ihResolve(v0)
  const raw = String(v.IH_API_BASE || '').trim().replace(/\/+$/, '')
  if (!raw) throw new Error(String(v.IH_REGION || '') === 'private' ? 'Enter your private cloud\'s API gateway address.' : 'Pick the region where your Insights Hub runs.')
  let base: URL
  try { base = new URL(raw) } catch { throw new Error(`Not a web address: ${raw}`) }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') throw new Error('The API address must start with https://')
  const style = String(v.IH_PATH_STYLE || '').trim().toLowerCase() === 'xcelerator' || (!v.IH_PATH_STYLE && /\.siemens\.app$/i.test(base.hostname)) ? 'xcelerator' : 'classic'
  const m = String(v.IH_AUTH || '').trim().toLowerCase()
  const auth: IhAuth = m === 'app_credentials' || m === 'bearer' ? m : 'technical_user'
  const suffix = String(v.IH_SERVICE_SUFFIX || '').trim() || '1000001700'
  const tokenUrl = String(v.IH_TOKEN_URL || '').trim() || (auth === 'app_credentials' ? `${base.origin}${style === 'xcelerator' ? `/technicaltokenmanager-${suffix}/v3` : '/api/technicaltokenmanager/v3'}/oauth/token` : '')
  return { base, style, suffix, tokenUrl, auth, clientId: String(v.IH_CLIENT_ID || '').trim(), secret: v.IH_CLIENT_SECRET == null ? '' : String(v.IH_CLIENT_SECRET), token: String(v.IH_TOKEN || '').trim(),
    app: { name: String(v.IH_APP_NAME || '').trim(), version: String(v.IH_APP_VERSION || '').trim(), host: String(v.IH_HOST_TENANT || '').trim(), user: String(v.IH_USER_TENANT || '').trim() },
    pin: normPin(v.IH_CERT_SHA256), caPem: String(v.IH_CA_PEM || '').trim(), proxy: String(v.IH_HTTPS_PROXY || '').trim(), allowHttp: String(v.IH_ALLOW_HTTP || '').trim() === '1',
    versions: kv(v.IH_VERSIONS), writeOps: String(v.IH_WRITE_OPS || '').split(',').map(s => s.trim()).filter(Boolean) }
}
export function ihPath(t: IhTarget, service: string, version: string, style = t.style) { return style === 'classic' ? `/api/${service}/${version}` : `/${service}-${t.suffix}/${version}` }

function tunnel(proxy: string, host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const p = new URL(proxy)
    const auth = p.username ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}` } : {}
    const r = http.request({ host: p.hostname, port: Number(p.port || 3128), method: 'CONNECT', path: `${host}:${port}`, headers: { Host: `${host}:${port}`, ...auth }, timeout: timeoutMs })
    r.on('connect', (res, sock) => res.statusCode === 200 ? resolve(sock) : (sock.destroy(), reject(new Error(`the proxy refused the tunnel (HTTP ${res.statusCode})`))))
    r.on('timeout', () => r.destroy(new Error('no answer from the proxy')))
    r.on('error', e => reject(new Error(`proxy: ${e.message}`)))
    r.end()
  })
}
/** One request with the connector's trust rules: pinned (TLS first, compare, then the request on that socket),
 *  or verified against the public CAs / the given CA; optionally through an HTTPS proxy (CONNECT). */
export const ihReq: IhReq = (t, u, o = {}) => new Promise((resolve, reject) => {
  const t0 = Date.now(); const timeoutMs = o.timeoutMs || 20_000
  let done = false
  const finish = (fn: () => void) => { if (!done) { done = true; clearTimeout(timer); fn() } }
  const timer = setTimeout(() => finish(() => reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`))), timeoutMs)
  const headers: Record<string, string> = { Accept: 'application/json', ...(o.headers || {}), Host: u.host, Connection: 'close', ...(o.body != null ? { 'Content-Length': String(Buffer.byteLength(o.body)) } : {}) }
  const onRes = (res: http.IncomingMessage) => {
    const chunks: Buffer[] = []
    res.on('data', c => chunks.push(c as Buffer))
    res.on('end', () => finish(() => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8'), ms: Date.now() - t0, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, String(v)])) })))
    res.on('error', e => finish(() => reject(e)))
  }
  const method = o.method || 'GET'
  if (u.protocol === 'http:') {
    if (!t.allowHttp) return finish(() => reject(new Error('plain http is not allowed')))
    const req = http.request(u, { method, headers }, onRes); req.on('error', e => finish(() => reject(e))); req.end(o.body); return
  }
  const host = u.hostname, port = Number(u.port || 443)
  const pinned = !!t.pin && host === t.base.hostname
  if (!pinned && !t.proxy) { const req = https.request(u, { method, headers, ...(t.caPem ? { ca: pemFix(t.caPem) } : {}) }, onRes); req.on('error', e => finish(() => reject(e))); req.end(o.body); return }
  const open = t.proxy ? tunnel(t.proxy, host, port, timeoutMs) : Promise.resolve(undefined)
  open.then(raw => {
    const sock = tls.connect({ socket: raw as net.Socket | undefined, host, port: raw ? undefined : port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: !pinned, ...(t.caPem ? { ca: pemFix(t.caPem) } : {}) })
    sock.once('error', e => finish(() => reject(e)))
    sock.once('secureConnect', () => {
      if (pinned) { const fp = crypto.createHash('sha256').update(sock.getPeerCertificate()?.raw || Buffer.alloc(0)).digest('hex').toUpperCase(); if (fp !== t.pin) { sock.destroy(); return finish(() => reject(new Error(`CERT_CHANGED:${fp}`))) } }
      const req = http.request({ method, host, port, path: u.pathname + u.search, headers, createConnection: () => sock as unknown as net.Socket }, onRes)
      req.on('error', e => finish(() => reject(e))); req.end(o.body)
    })
  }, e => finish(() => reject(e)))
})

const errText = (body: string) => { try { const j = JSON.parse(body); return ([] as string[]).concat(j?.errors?.map((e: { message?: string }) => e.message) || j?.message || j?.error_description || j?.error || []).join(' ').slice(0, 300) } catch { return body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) } }
const json = (r: IhResponse) => { try { return JSON.parse(r.body) } catch { return null } }
export function jwtClaims(tok: string): Record<string, unknown> { try { return JSON.parse(Buffer.from(String(tok).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) } catch { return {} } }

export interface IhCheckDeps { req?: IhReq; cert?: typeof readTlsCert; trusted?: typeof publiclyTrusted; now?: () => number }

const SERVICES: Array<{ svc: string; ver: string; path: string; what: string; required?: boolean }> = [
  { svc: 'assetmanagement', ver: 'v3', path: '/assets?size=1', what: 'assets and their model', required: true },
  { svc: 'iottimeseries', ver: 'v3', path: '', what: 'time series (values and history)', required: true },
  { svc: 'iottsaggregates', ver: 'v4', path: '', what: 'pre-computed aggregates (daily/hourly averages, totals)' },
  { svc: 'eventmanagement', ver: 'v3', path: '/events?size=1', what: 'events and alarms' },
  { svc: 'agentmanagement', ver: 'v3', path: '/agents?size=1', what: 'gateways (which machines are sending data)' },
  { svc: 'casemanagement', ver: 'v3', path: '/cases?size=1', what: 'maintenance cases' },
  { svc: 'iotfile', ver: 'v3', path: '', what: 'files attached to assets' },
]

export async function runIhChecks(vals: Record<string, string>, deps: IhCheckDeps = {}): Promise<IhCheckResult> {
  const req0 = deps.req || ihReq, certOf = deps.cert || readTlsCert, trustOf = deps.trusted || publiclyTrusted, now = deps.now || Date.now
  const res: IhCheckResult = { ok: false, at: new Date(now()).toISOString(), steps: [], recommend: {} }
  const add = (s: IhStep) => { res.steps.push(s); return s }
  let t: IhTarget
  try { t = ihTarget(vals) } catch (e) { add({ id: 'address', title: 'Insights Hub address', status: 'fail', detail: (e as Error).message }); return res }

  // 1. Addresses
  if (t.base.protocol === 'http:' && !t.allowHttp) { add({ id: 'address', title: 'Insights Hub address', status: 'fail', detail: 'The address uses plain http://, so tokens would cross the network unencrypted.', fix: 'Use the https:// gateway address.' }); return res }
  if (t.auth === 'technical_user' && !t.tokenUrl) { add({ id: 'address', title: 'Insights Hub address', status: 'fail', detail: 'No token address for the technical user.', fix: 'Pick the region and type the tenant name (the token address becomes https://<tenant>.piam.<region>.mindsphere.io/oauth/token), or paste the token address shown with the technical user in Insights Hub.' }); return res }
  const region = Object.entries(IH_REGIONS).find(([, r]) => t.base.origin === r.gateway || t.base.origin === r.api)
  add({ id: 'address', title: 'Insights Hub address', status: 'pass', detail: `${t.base.origin} (${region ? region[1].label : 'private cloud or custom address'}; ${t.style === 'classic' ? 'classic' : 'new'} API paths)${t.tokenUrl ? `; tokens from ${new URL(t.tokenUrl).host}` : ''}${t.proxy ? `; through proxy ${new URL(t.proxy).host}` : ''}.` })

  // 2. Certificate (API gateway)
  if (t.base.protocol === 'https:' && !t.proxy) {
    const port = Number(t.base.port || 443)
    try {
      const [c, tr] = await Promise.all([certOf(t.base.hostname, port), trustOf(t.base.hostname, port)])
      res.cert = { sha256: c.sha256, subject: c.subject, issuer: c.issuer, valid_to: c.validTo, trusted: tr.trusted }
      if (t.pin && t.pin !== c.sha256) add({ id: 'certificate', title: 'Certificate', status: 'fail', detail: `The gateway presents SHA-256 ${fmt(c.sha256)} (${c.subject}), not the confirmed ${fmt(t.pin)}. Nothing was sent.`, fix: 'If the certificate was renewed on purpose, confirm the new one here. Otherwise something else answers at this address.' })
      else if (t.pin) add({ id: 'certificate', title: 'Certificate', status: 'pass', detail: `Pinned: ${c.subject}, SHA-256 ${fmt(c.sha256)}; valid to ${c.validTo}.` })
      else if (tr.trusted) add({ id: 'certificate', title: 'Certificate', status: 'pass', detail: `Publicly trusted: ${c.subject}, issued by ${c.issuer}; valid to ${c.validTo}.` })
      else if (t.caPem) add({ id: 'certificate', title: 'Certificate', status: 'pass', detail: `Signed by the private CA given in the connection (checked on every request): ${c.subject}; valid to ${c.validTo}.` })
      else add({ id: 'certificate', title: 'Certificate', status: 'fail', detail: `Not publicly trusted (${tr.reason || 'unknown issuer'}): ${c.subject}, SHA-256 ${fmt(c.sha256)}. Usual for a private cloud with the company's own CA.`, fix: 'Paste the company CA certificate (PEM) into "CA certificate", or compare this fingerprint with the private cloud\'s operations team and press "Use this certificate" to pin it.' })
      const exp = certExpiryFinding(c.validTo, 'Insights Hub gateway', now())
      if (exp) add({ id: 'cert_expiry', title: 'Certificate expiry', status: exp.severity === 'error' ? 'fail' : 'warn', detail: exp.message.replace('Kepware', 'Insights Hub'), fix: 'For a pinned certificate, confirm the renewed one right after it changes.' })
    } catch (e) {
      add({ id: 'certificate', title: 'Gateway reachable', status: 'fail', detail: `No TLS answer from ${t.base.host}: ${(e as Error).message}.`, fix: 'Check the address and DNS, and that the firewall (or proxy) lets the Mosaic server reach it on HTTPS (port 443). A plant behind a proxy: fill in "HTTPS proxy".' })
      return res
    }
    if (res.steps.some(s => s.id === 'certificate' && s.status === 'fail')) return res
  }

  // 3. Sign-in
  const signTitle = t.auth === 'technical_user' ? 'Sign-in (technical user)' : t.auth === 'app_credentials' ? 'Sign-in (app credentials)' : 'Sign-in (bearer token)'
  let token = t.token
  if (t.auth !== 'bearer') {
    if (!t.clientId || !t.secret) { add({ id: 'sign_in', title: signTitle, status: 'fail', detail: 'Client ID or client secret not entered.', fix: 'In Insights Hub: Settings → Technical users (or Developer Cockpit → App credentials) create one and copy its client ID and secret.' }); return res }
    if (t.auth === 'app_credentials' && (!t.app.name || !t.app.version || !t.app.host || !t.app.user)) { add({ id: 'sign_in', title: signTitle, status: 'fail', detail: 'App name, version, host tenant or user tenant missing.' }); return res }
    try {
      const u = new URL(t.tokenUrl)
      const basic = Buffer.from(`${t.clientId}:${t.secret}`).toString('base64')
      const r = t.auth === 'technical_user'
        ? await req0(t, u, { method: 'POST', headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials' })
        : await req0(t, u, { method: 'POST', headers: { 'X-SPACE-AUTH-KEY': `Basic ${basic}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', appName: t.app.name, appVersion: t.app.version, hostTenant: t.app.host, userTenant: t.app.user }) })
      const j = json(r)
      if (r.status !== 200 || !j?.access_token) {
        add({ id: 'sign_in', title: signTitle, status: 'fail', detail: r.status === 401 || r.status === 400 ? `Refused (HTTP ${r.status}): ${errText(r.body) || 'bad client id or secret'}.` : r.status === 404 ? `No token service at ${u.host}${u.pathname} (HTTP 404).` : `Token service answered HTTP ${r.status}: ${errText(r.body)}`,
          fix: r.status === 404 ? 'Check the tenant name in the token address (https://<tenant>.piam.<region>.mindsphere.io/oauth/token) and the region.' : 'Check the client ID and secret (copy them again; the secret is shown only once when the technical user is created), and that the technical user belongs to this tenant.' })
        return res
      }
      token = j.access_token
      add({ id: 'sign_in', title: signTitle, status: 'pass', detail: `Token issued (valid ${Math.round(Number(j.expires_in || 0) / 60)} min). (${r.ms} ms)` })
    } catch (e) { add({ id: 'sign_in', title: signTitle, status: 'fail', detail: `Token request failed: ${(e as Error).message}`, fix: 'Check the token address and that the Mosaic server can reach it (firewall / proxy).' }); return res }
  } else {
    if (!token) { add({ id: 'sign_in', title: signTitle, status: 'fail', detail: 'No token entered.' }); return res }
    add({ id: 'sign_in', title: signTitle, status: 'pass', detail: 'Using the given token (tests only: it expires and is not renewed).' })
  }
  const c = jwtClaims(token)
  const scopes = ([] as string[]).concat((c.scope as string[]) || []).map(String)
  res.identity = { tenant: c.ten || c.tenant, client: c.client_id, roles: scopes.slice(0, 60), expires: c.exp ? new Date(Number(c.exp) * 1000).toISOString() : undefined }
  const get = (svc: string, ver: string, p: string, style = t.style, ms = 20_000) => req0(t, new URL(`${ihPath(t, svc, ver, style)}${p}`, t.base.origin), { headers: { Authorization: `Bearer ${token}` }, timeoutMs: ms })

  // 4. Address style
  let style = t.style
  try {
    let r = await get('assetmanagement', 'v3', '/assets/root')
    if (r.status === 404 && !/asset/i.test(r.body)) {
      const other = style === 'classic' ? 'xcelerator' : 'classic'
      const r2 = await get('assetmanagement', 'v3', '/assets/root', other)
      if (r2.status < 400 || r2.status === 403) {
        add({ id: 'api_paths', title: 'API address style', status: 'warn', detail: `The ${style === 'classic' ? 'classic' : 'new'} paths do not answer here; the ${other === 'classic' ? 'classic (/api/<service>/v3)' : 'new (/<service>-<n>/v3)'} paths do.`, fix: `Set "API path style" to ${other}. Mosaic used it for the remaining checks.` })
        res.recommend!.IH_PATH_STYLE = other; style = other as IhTarget['style']; r = r2
      } else { add({ id: 'api_paths', title: 'API address style', status: 'fail', detail: `Neither path style answers at ${t.base.origin} (HTTP ${r.status} / ${r2.status}).`, fix: 'Check the API address: it is the gateway of your tenant\'s region (for example https://gateway.eu1.mindsphere.io), or your private cloud\'s gateway.' }); return res }
    } else add({ id: 'api_paths', title: 'API address style', status: 'pass', detail: `${style === 'classic' ? 'Classic' : 'New'} API paths answer (${ihPath(t, 'assetmanagement', 'v3', style)}).` })
    if (r.status === 401) { add({ id: 'services', title: 'Services', status: 'fail', detail: 'The gateway does not accept the token (HTTP 401).', fix: 'The token address and the API address must belong to the same tenant and region.' }); return res }
  } catch (e) { add({ id: 'api_paths', title: 'API address style', status: 'fail', detail: (e as Error).message.startsWith('CERT_CHANGED') ? 'The certificate changed between checks; nothing was sent.' : (e as Error).message }); return res }

  // 5. Model first (the other services are probed on a real asset)
  res.counts = {}
  let sample: { assetId: string; name: string; aspect: string; vars: string[] } | null = null
  const svcStatus: Record<string, string> = {}
  try {
    const r = await get('assetmanagement', 'v3', '/assets?size=100&page=0', style)
    if (r.status === 403) { svcStatus.assetmanagement = 'role'; add({ id: 'services', title: 'Services', status: 'fail', detail: 'The technical user may not read assets (HTTP 403).', fix: 'Give the technical user the read roles for Asset Management (and IoT Time Series, Event Management, Agent Management, Case Management, IoT File) in Insights Hub → Settings → Roles.' }); return res }
    const j = json(r) || {}
    const list: Array<{ assetId: string; name: string; typeId: string }> = j?._embedded?.assets || []
    const total = Number(j?.page?.totalElements ?? list.length)
    res.counts.assets = total
    svcStatus.assetmanagement = 'ok'
    const generic = list.filter(a => /^(asset|new asset|test|unnamed)\s*\d*$/i.test(a.name.trim())).length
    for (const a of list) {
      const ar = await get('assetmanagement', 'v3', `/assets/${a.assetId}/aspects?size=50`, style)
      const asps: Array<{ name: string; category: string; variables: Array<{ name: string; unit?: string }> }> = json(ar)?._embedded?.aspects || []
      const dyn = asps.find(s => String(s.category).toLowerCase() === 'dynamic' && s.variables?.length)
      if (dyn) { sample = { assetId: a.assetId, name: a.name, aspect: dyn.name, vars: dyn.variables.map(v => v.name) }; const vs = dyn.variables; res.counts.variables_sampled = vs.length; res.counts.missing_units = vs.filter(v => !v.unit).length; res.counts.generic_variable_names = vs.filter(v => /^(var|variable|tag|dp|datapoint)_?\d+$/i.test(v.name)).length; break }
    }
    const types = json(await get('assetmanagement', 'v3', '/assettypes?size=1&includeShared=true', style))?.page?.totalElements
    if (types != null) res.counts.asset_types = types
    const issues: string[] = []
    if (generic) issues.push(`${generic} of the first ${list.length} assets have generic names (Asset 1, Test …)`)
    if (Number(res.counts.generic_variable_names)) issues.push(`variables named like var1/dp3 on ${sample?.name}`)
    if (Number(res.counts.missing_units)) issues.push(`${res.counts.missing_units} of ${res.counts.variables_sampled} variables on ${sample?.name} have no unit`)
    add({ id: 'model', title: 'Asset model', status: !total ? 'warn' : issues.length ? 'warn' : 'pass', detail: total ? `${total} assets${types != null ? `, ${types} asset types` : ''}.${sample ? ` Time series found on ${sample.name} (aspect ${sample.aspect}: ${sample.vars.slice(0, 6).join(', ')}).` : ' No asset in the first 100 has a time-series aspect.'}${issues.length ? ' ' + issues.join('; ') + '.' : ''}` : 'The technical user sees no assets.',
      ...(!total ? { fix: 'Assets may be shared only with certain users: check the technical user\'s asset access (Resource Access Management) or that assets exist in this tenant.' } : issues.length ? { fix: 'Mosaic answers from names and units. Clear asset names, variable names and units (in Asset Manager) make answers reliable; Mosaic still reads what is there.' } : {}) })
  } catch (e) { add({ id: 'model', title: 'Asset model', status: 'fail', detail: (e as Error).message }); return res }

  // 6. Services
  const rows: string[] = []
  for (const s of SERVICES) {
    if (s.svc === 'assetmanagement') { rows.push('asset management: readable'); continue }
    let ver = t.versions[s.svc] || s.ver
    let p = s.path
    if (s.svc === 'iottimeseries') p = sample ? `/timeseries/${sample.assetId}/${sample.aspect}` : ''
    if (s.svc === 'iottsaggregates') p = sample ? `/aggregates?assetId=${sample.assetId}&aspectName=${sample.aspect}&intervalUnit=day&intervalValue=1` : ''
    if (s.svc === 'iotfile') p = sample ? `/files/${sample.assetId}?limit=1` : ''
    if (!p) { rows.push(`${s.what}: not checked (no asset with time series)`); svcStatus[s.svc] = 'unchecked'; continue }
    try {
      let r = await get(s.svc, ver, p, style)
      if (r.status === 404 && s.svc === 'iottsaggregates' && ver === 'v4' && !/asset|aspect|entity/i.test(errText(r.body))) {
        const r3 = await get('iottsaggregates', 'v3', `/aggregates/${sample!.assetId}/${sample!.aspect}?from=${new Date(now() - 86400e3).toISOString()}&to=${new Date(now()).toISOString()}&intervalUnit=hour&intervalValue=1`, style)
        if (r3.status === 200) { ver = 'v3'; r = r3; res.recommend!.IH_VERSIONS = [vals.IH_VERSIONS, 'iottsaggregates=v3'].filter(Boolean).join(','); rows.push(`${s.what}: readable through v3 only (this Insights Hub has not got v4 yet, common in private clouds) — Mosaic will use v3`) ; svcStatus[s.svc] = 'ok'; continue }
      }
      if (r.status >= 200 && r.status < 300) { rows.push(`${s.what}: readable`); svcStatus[s.svc] = 'ok' }
      else if (r.status === 403) { rows.push(`${s.what}: NOT allowed (role missing)`); svcStatus[s.svc] = 'role' }
      else if (r.status === 404) { rows.push(`${s.what}: not offered at this address (HTTP 404)`); svcStatus[s.svc] = 'missing' }
      else { rows.push(`${s.what}: HTTP ${r.status} ${errText(r.body).slice(0, 80)}`); svcStatus[s.svc] = 'error' }
    } catch (e) { rows.push(`${s.what}: ${(e as Error).message.slice(0, 80)}`); svcStatus[s.svc] = 'error' }
  }
  const reqBad = SERVICES.filter(s => s.required && svcStatus[s.svc] && !['ok', 'unchecked'].includes(svcStatus[s.svc]))
  const optBad = SERVICES.filter(s => !s.required && svcStatus[s.svc] && !['ok', 'unchecked'].includes(svcStatus[s.svc]))
  add({ id: 'services', title: 'Services the connector uses', status: reqBad.length ? 'fail' : optBad.length ? 'warn' : 'pass', detail: rows.join('; ') + '.',
    ...(reqBad.length || optBad.length ? { fix: `Give the technical user read roles for: ${[...reqBad, ...optBad].filter(s => svcStatus[s.svc] === 'role').map(s => s.svc).join(', ') || '—'}${[...reqBad, ...optBad].some(s => svcStatus[s.svc] === 'missing') ? `. Not offered here: ${[...reqBad, ...optBad].filter(s => svcStatus[s.svc] === 'missing').map(s => s.svc).join(', ')} (that part of Mosaic stays unavailable; nothing else is affected)` : ''}.` } : {}) })
  if (reqBad.length) return res

  // 7. Data: a current value and gateways offline
  if (sample && svcStatus.iottimeseries === 'ok') {
    try {
      const r = await get('iottimeseries', 'v3', `/timeseries/${sample.assetId}/${sample.aspect}`, style)
      const rec = (json(r) || [])[0]
      let offline = 0, gws = 0
      if (svcStatus.agentmanagement === 'ok') {
        const a = json(await get('agentmanagement', 'v3', '/agents?size=100', style))
        const list: Array<{ id: string }> = a?.content || []
        gws = Number(a?.totalElements ?? list.length)
        for (const g of list.slice(0, 50)) { const s = json(await get('agentmanagement', 'v3', `/agents/${g.id}/status`, style)); if (s && String(s.status).toUpperCase() !== 'ONLINE') offline++ }
        res.counts.gateways = gws; res.counts.gateways_offline = offline
      }
      const age = rec?._time ? Math.round((now() - Date.parse(rec._time)) / 60000) : null
      add({ id: 'data', title: 'Live data', status: !rec ? 'warn' : (age != null && age > 60 * 24) || offline ? 'warn' : 'pass',
        detail: `${rec ? `Latest record on ${sample.name} (${sample.aspect}) at ${rec._time}${age != null ? ` — ${age < 120 ? `${age} min` : `${Math.round(age / 60)} h`} ago` : ''}` : `No time series stored yet on ${sample.name}`}.${gws ? ` ${gws} gateway(s), ${offline} offline.` : ''}`,
        ...((!rec || offline) ? { fix: offline ? 'Some MindConnect / Edge gateways are offline; their machines have no recent data (Mosaic will say so in answers). Check them in Insights Hub → Asset Manager → Connectivity.' : 'Connect a gateway (MindConnect / Industrial Edge) and map its data points to this asset.' } : {}) })
    } catch (e) { add({ id: 'data', title: 'Live data', status: 'warn', detail: (e as Error).message }) }
  }

  // 8. Least privilege
  const adminish = scopes.filter(s => /admin|tenantadmin|\.write|\.create|\.delete|fullaccess/i.test(s))
  add({ id: 'least_privilege', title: 'Least privilege', status: adminish.length || t.writeOps.length ? 'warn' : 'pass',
    detail: `${adminish.length ? `The technical user has roles that can change data or administer the tenant: ${adminish.slice(0, 6).join(', ')}. ` : 'The technical user\'s roles look read-only. '}${t.writeOps.length ? `Mosaic is set to allow these changing operations: ${t.writeOps.join(', ')} (each needs approval in Mosaic's tool settings).` : 'Mosaic only reads (GET); no write operation is allowed in this connection.'}`,
    ...(adminish.length ? { fix: 'Create a technical user with read roles only (asset management, time series, aggregates, events, agents, cases, files — read). A leaked secret could then not change anything.' } : {}) })

  // 9. Response time
  if (sample && svcStatus.iottsaggregates === 'ok') {
    const aggVer = res.recommend!.IH_VERSIONS?.includes('iottsaggregates=v3') || t.versions.iottsaggregates === 'v3' ? 'v3' : 'v4'
    const from = new Date(now() - 86400e3).toISOString(), to = new Date(now()).toISOString()
    try {
      const r = aggVer === 'v4' ? await get('iottsaggregates', 'v4', `/aggregates?assetId=${sample.assetId}&aspectName=${sample.aspect}&from=${from}&to=${to}&intervalUnit=hour&intervalValue=1`, style, 30000)
        : await get('iottsaggregates', 'v3', `/aggregates/${sample.assetId}/${sample.aspect}?from=${from}&to=${to}&intervalUnit=hour&intervalValue=1`, style, 30000)
      add({ id: 'response_time', title: 'Response time', status: r.status !== 200 || r.ms > 8000 ? 'warn' : 'pass', detail: r.status === 200 ? `One day of hourly aggregates on ${sample.name} took ${(r.ms / 1000).toFixed(1)} s.` : `Aggregates answered HTTP ${r.status}: ${errText(r.body)}`, ...(r.ms > 8000 ? { fix: 'Insights Hub is slow from here; long questions take longer. Check the network path (proxy) to the gateway.' } : {}) })
    } catch (e) { add({ id: 'response_time', title: 'Response time', status: 'warn', detail: (e as Error).message }) }
  }
  if (style !== t.style) res.recommend!.IH_PATH_STYLE = style
  res.ok = !res.steps.some(s => s.status === 'fail')
  return res
}

export function ihReportMarkdown(r: IhCheckResult, meta: { site?: string; by?: string; mosaicVersion?: string; url?: string } = {}): string {
  const mark = { pass: 'Pass', warn: 'Check', fail: 'Fix', skip: 'Later' }
  const lines = ['# Siemens Insights Hub connection: commissioning record', '', `- Site: ${meta.site || '-'}`, `- API gateway: ${meta.url || '-'}`, `- Tenant: ${r.identity?.tenant || '-'}`, `- Checked: ${r.at} by ${meta.by || '-'}${meta.mosaicVersion ? ` (Mosaic ${meta.mosaicVersion})` : ''}`, `- Result: ${r.ok ? 'ready to connect' : 'not ready'}`, '']
  if (r.cert) lines.push(`Certificate: ${r.cert.subject}, issued by ${r.cert.issuer}, valid to ${r.cert.valid_to}, SHA-256 ${fmt(r.cert.sha256)}${r.cert.trusted ? ' (publicly trusted)' : ''}.`, '')
  lines.push('| Check | Result | Detail | What to do |', '|---|---|---|---|')
  for (const s of r.steps) lines.push(`| ${s.title} | ${mark[s.status]} | ${s.detail.replace(/\|/g, '\\|')} | ${(s.fix || '').replace(/\n/g, ' ').replace(/\|/g, '\\|')} |`)
  if (r.recommend && Object.keys(r.recommend).length) lines.push('', `Recommended settings: ${Object.entries(r.recommend).map(([k, v]) => `${k}=${v}`).join(', ')}.`)
  lines.push('', 'No credentials are included in this record. Apart from the token request, Mosaic only sent GET requests.')
  return lines.join('\n')
}
