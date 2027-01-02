// lib/cdf-check.ts — setup checks for a Cognite Data Fusion / Rockwell FactoryTalk DataMosaix connection (Settings →
// Data sources → Industrial connectors → DataMosaix or Cognite). Run inside Mosaic with the values typed in the form,
// before anything is saved or started. Read-only: the token request is a POST (OAuth); every API call reads.
//
//   address          https://<cluster>.cognitedata.com (or a custom base), a valid project name
//   certificate      Cognite clusters are publicly trusted; a TLS-inspecting proxy needs its CA (or a pin)
//   sign_in          a token from FactoryTalk Hub (DataMosaix, Auth0), Microsoft Entra, or another OIDC provider;
//                    the common refusals (wrong secret, client, tenant, audience) explained
//   project          the token is accepted by the cluster and grants access to this project
//   capabilities     what the client may read (assets, time series / data model instances, events, files …);
//                    required ones fail, optional ones warn with the capability to add
//   organisation     classic (asset-centric) or data model (Cognite Core Data Model), with counts
//   data             the newest data point of a real time series
//   least_privilege  write/owner capabilities flagged; write operations allowed in Mosaic listed
//   response_time    one day of hourly aggregates on that time series
import { readTlsCert, certExpiryFinding } from './mcp-kepware'
import { publiclyTrusted } from './maximo-check'
import { ihReq, type IhTarget } from './ih-check'

export interface CdfStep { id: string; title: string; status: 'pass' | 'warn' | 'fail' | 'skip'; detail: string; fix?: string }
export interface CdfCheckResult { ok: boolean; at: string; steps: CdfStep[]; cert?: { sha256: string; subject: string; issuer: string; valid_to: string; trusted: boolean }; identity?: Record<string, unknown>; counts?: Record<string, number | string | null>; recommend?: Record<string, string> }
export type CdfAuth = 'datamosaix' | 'entra' | 'oidc' | 'bearer'
export interface CdfTarget { base: URL; project: string; auth: CdfAuth; clientId: string; secret: string; tenant: string; tokenUrl: string; audience: string; scopes: string; token: string; pin: string; caPem: string; proxy: string; allowHttp: boolean; writeOps: string[] }
export type CdfReq = (t: CdfTarget, url: URL, opts?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }) => Promise<{ status: number; body: string; ms: number; headers: Record<string, string> }>

// Clusters listed by Rockwell for DataMosaix projects and by Cognite's spec; any other name is accepted and checked.
export const CDF_CLUSTERS: Record<string, string> = {
  'az-arn-001': 'Azure North Europe (DataMosaix)', 'aw-was-gp-001': 'AWS US (DataMosaix)', 'az-eastus-1': 'Azure East US', 'az-pnq-gp-001': 'Azure Central India (DataMosaix)',
  'westeurope-1': 'Azure West Europe', 'api': 'Cognite default (Open Industrial Data)', 'az-tyo-gp-001': 'Azure Japan East', 'asia-northeast1-1': 'Google Tokyo', 'gc-dsm-gp-001': 'Google US', 'az-power-no-northeurope': 'Azure Norway',
}
export const DATAMOSAIX_TOKEN_URL = 'https://datamosaix-prod.us.auth0.com/oauth/token'
const normPin = (v?: string) => String(v || '').replace(/[^0-9a-f]/gi, '').toUpperCase()
const fmt = (h: string) => (h.match(/.{2}/g) || []).join(':')

export function cdfTarget(v: Record<string, string>): CdfTarget {
  const cluster = String(v.CDF_CLUSTER || '').trim().toLowerCase()
  const rawBase = String(v.CDF_BASE_URL || '').trim().replace(/\/+$/, '')
  if (!cluster && !rawBase) throw new Error('Enter the cluster (e.g. westeurope-1, az-eastus-1, az-pnq-gp-001) — it is the first part of your CDF/DataMosaix address.')
  if (cluster && !/^[a-z0-9-]{2,40}$/.test(cluster)) throw new Error(`"${cluster}" does not look like a cluster name (e.g. westeurope-1).`)
  let base: URL
  try { base = new URL(rawBase || `https://${cluster}.cognitedata.com`) } catch { throw new Error(`Not a web address: ${rawBase}`) }
  const project = String(v.CDF_PROJECT || '').trim()
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/i.test(project)) throw new Error('Enter the project name (letters, digits and -), as shown in the CDF/DataMosaix address or the Management Console.')
  const m = String(v.CDF_AUTH || '').trim().toLowerCase()
  const auth: CdfAuth = m === 'entra' || m === 'oidc' || m === 'bearer' ? m : 'datamosaix'
  const tenant = String(v.CDF_TENANT_ID || '').trim()
  const tokenUrl = String(v.CDF_TOKEN_URL || '').trim() || (auth === 'datamosaix' ? DATAMOSAIX_TOKEN_URL : auth === 'entra' && tenant ? `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token` : '')
  return { base, project, auth, clientId: String(v.CDF_CLIENT_ID || '').trim(), secret: v.CDF_CLIENT_SECRET == null ? '' : String(v.CDF_CLIENT_SECRET), tenant, tokenUrl,
    audience: String(v.CDF_AUDIENCE || '').trim() || (auth === 'datamosaix' ? 'https://cognitedata.com' : ''), scopes: String(v.CDF_SCOPES || '').trim() || (auth === 'entra' ? `${base.origin}/.default` : ''),
    token: String(v.CDF_TOKEN || '').trim(), pin: normPin(v.CDF_CERT_SHA256), caPem: String(v.CDF_CA_PEM || '').trim(), proxy: String(v.CDF_HTTPS_PROXY || '').trim(), allowHttp: String(v.CDF_ALLOW_HTTP || '').trim() === '1',
    writeOps: String(v.CDF_WRITE_OPS || '').split(',').map(s => s.trim()).filter(Boolean) }
}
// the shared request helper (pinning, CA, proxy) takes the Insights Hub target shape
const asIh = (t: CdfTarget) => ({ base: t.base, pin: t.pin, caPem: t.caPem, proxy: t.proxy, allowHttp: t.allowHttp } as unknown as IhTarget)
export const cdfReq: CdfReq = (t, u, o) => ihReq(asIh(t), u, o)
const json = (b: string) => { try { return JSON.parse(b) } catch { return null } }
const errText = (b: string) => { const j = json(b); return String(j?.error?.message || j?.error_description || j?.message || j?.error || b.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 240) }
function idpHint(status: number, body: string, auth: CdfAuth): string {
  const t = errText(body)
  if (/AADSTS7000215/.test(t)) return 'The client secret is wrong (Entra AADSTS7000215). Copy the secret value, not its ID, and check it has not expired.'
  if (/AADSTS700016/.test(t)) return 'Entra does not know this client ID in that tenant (AADSTS700016). Check the application (client) ID and the tenant ID.'
  if (/AADSTS90002|AADSTS900023/.test(t)) return 'The tenant ID is wrong (Entra AADSTS90002).'
  if (/Service not found/i.test(t)) return `The audience is wrong for this identity provider: ${t}. DataMosaix uses https://cognitedata.com.`
  if (auth === 'datamosaix' && (status === 401 || status === 403)) return 'FactoryTalk Hub refused the client ID/secret. Create (or re-create) the credentials in the DataMosaix Management Console and copy the secret when it is shown.'
  return t
}

export interface CdfCheckDeps { req?: CdfReq; cert?: typeof readTlsCert; trusted?: typeof publiclyTrusted; now?: () => number }

export async function runCdfChecks(vals: Record<string, string>, deps: CdfCheckDeps = {}): Promise<CdfCheckResult> {
  const req0 = deps.req || cdfReq, certOf = deps.cert || readTlsCert, trustOf = deps.trusted || publiclyTrusted, now = deps.now || Date.now
  const res: CdfCheckResult = { ok: false, at: new Date(now()).toISOString(), steps: [], recommend: {}, counts: {} }
  const add = (s: CdfStep) => { res.steps.push(s); return s }
  let t: CdfTarget
  try { t = cdfTarget(vals) } catch (e) { add({ id: 'address', title: 'Cognite address', status: 'fail', detail: (e as Error).message }); return res }
  if (t.base.protocol === 'http:' && !t.allowHttp) { add({ id: 'address', title: 'Cognite address', status: 'fail', detail: 'The address is plain http://.', fix: 'Use https://<cluster>.cognitedata.com.' }); return res }
  const cl = t.base.hostname.replace(/\.cognitedata\.com$/, '')
  add({ id: 'address', title: 'Cognite address', status: 'pass', detail: `${t.base.origin}, project "${t.project}" (${CDF_CLUSTERS[cl] || (t.base.hostname.endsWith('.cognitedata.com') ? 'cluster not in Mosaic\'s list — checked below' : 'custom address')})${t.proxy ? `; through proxy ${new URL(t.proxy).host}` : ''}.` })

  if (t.base.protocol === 'https:' && !t.proxy) {
    try {
      const port = Number(t.base.port || 443)
      const [c, tr] = await Promise.all([certOf(t.base.hostname, port), trustOf(t.base.hostname, port)])
      res.cert = { sha256: c.sha256, subject: c.subject, issuer: c.issuer, valid_to: c.validTo, trusted: tr.trusted }
      if (t.pin && t.pin !== c.sha256) { add({ id: 'certificate', title: 'Certificate', status: 'fail', detail: `The server presents SHA-256 ${fmt(c.sha256)}, not the confirmed ${fmt(t.pin)}. Nothing was sent.`, fix: 'If a TLS-inspecting proxy renewed its certificate, confirm the new one; otherwise something else answers here.' }); return res }
      if (!t.pin && !tr.trusted && !t.caPem) { add({ id: 'certificate', title: 'Certificate', status: 'fail', detail: `Not trusted (${tr.reason || 'unknown issuer'}): ${c.subject}, issued by ${c.issuer}. Cognite's own certificates are publicly trusted, so a proxy or firewall is probably inspecting TLS.`, fix: 'Paste the proxy\'s CA certificate (from the network team) into "CA certificate", or pin the certificate after comparing its fingerprint.' }); return res }
      add({ id: 'certificate', title: 'Certificate', status: 'pass', detail: `${t.pin ? 'Pinned' : tr.trusted ? 'Publicly trusted' : 'Signed by the given CA'}: ${c.subject}, issued by ${c.issuer}; valid to ${c.validTo}.` })
      const exp = certExpiryFinding(c.validTo, 'Cognite', now()); if (exp && t.pin) add({ id: 'cert_expiry', title: 'Certificate expiry', status: exp.severity === 'error' ? 'fail' : 'warn', detail: exp.message.replace('Kepware', 'Cognite') })
    } catch (e) { add({ id: 'certificate', title: 'Cluster reachable', status: 'fail', detail: `No TLS answer from ${t.base.host}: ${(e as Error).message}.`, fix: 'Check the cluster name and that the Mosaic server can reach it on HTTPS (firewall / proxy). DataMosaix shows the cluster when the project is created in FactoryTalk Hub.' }); return res }
  }

  // sign-in
  const title = t.auth === 'datamosaix' ? 'Sign-in (FactoryTalk Hub / DataMosaix)' : t.auth === 'entra' ? 'Sign-in (Microsoft Entra)' : t.auth === 'oidc' ? 'Sign-in (OIDC)' : 'Sign-in (bearer token)'
  let token = t.token
  if (t.auth !== 'bearer') {
    if (!t.clientId || !t.secret) { add({ id: 'sign_in', title, status: 'fail', detail: 'Client ID or secret not entered.', fix: t.auth === 'datamosaix' ? 'DataMosaix Management Console → Extractor Info (or applications) → Add → "Save and Create Credentials"; copy the client ID and secret.' : 'Register an app in Entra ID, create a client secret, and add the app to a CDF group with read capabilities.' }); return res }
    if (!t.tokenUrl) { add({ id: 'sign_in', title, status: 'fail', detail: t.auth === 'entra' ? 'Tenant ID not entered.' : 'Token address not entered.' }); return res }
    try {
      const u = new URL(t.tokenUrl)
      const r = t.auth === 'datamosaix'
        ? await req0(t, u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', client_id: t.clientId, client_secret: t.secret, audience: t.audience }) })
        : await req0(t, u, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', client_id: t.clientId, client_secret: t.secret, ...(t.scopes ? { scope: t.scopes } : {}), ...(t.audience ? { audience: t.audience } : {}) }).toString() })
      const j = json(r.body)
      if (r.status !== 200 || !j?.access_token) { add({ id: 'sign_in', title, status: 'fail', detail: `Refused (HTTP ${r.status}) by ${u.host}.`, fix: idpHint(r.status, r.body, t.auth) }); return res }
      token = j.access_token
      add({ id: 'sign_in', title, status: 'pass', detail: `Token issued by ${u.host} (valid ${Math.round(Number(j.expires_in || 0) / 60)} min). (${r.ms} ms)` })
    } catch (e) { add({ id: 'sign_in', title, status: 'fail', detail: `Token request failed: ${(e as Error).message}`, fix: 'Check that the Mosaic server can reach the identity provider (firewall / proxy).' }); return res }
  } else {
    if (!token) { add({ id: 'sign_in', title, status: 'fail', detail: 'No token entered.' }); return res }
    add({ id: 'sign_in', title, status: 'pass', detail: 'Using the given token (tests only: it expires and is not renewed).' })
  }
  const H = { Authorization: `Bearer ${token}`, 'x-cdp-app': 'mosaic-setup-check' }
  const api = (method: string, path: string, body?: unknown, ms = 20000) => req0(t, new URL(`/api/v1/projects/${encodeURIComponent(t.project)}${path}`, t.base.origin), { method, headers: { ...H, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, timeoutMs: ms })

  // project access and capabilities
  let caps: Array<Record<string, { actions?: string[]; scope?: Record<string, unknown> }>> = []
  try {
    const r = await req0(t, new URL('/api/v1/token/inspect', t.base.origin), { headers: H })
    if (r.status === 401) { add({ id: 'project', title: 'Project access', status: 'fail', detail: 'The cluster does not accept the token (HTTP 401).', fix: t.auth === 'datamosaix' ? 'The project must be a DataMosaix project on this cluster; check the cluster name shown in FactoryTalk Hub.' : 'The project must trust this identity provider (Entra tenant); check the cluster and tenant.' }); return res }
    const j = json(r.body) || {}
    const projects: string[] = (j.projects || []).map((p: { projectUrlName: string }) => p.projectUrlName)
    caps = (j.capabilities || []).filter((c: { projectScope?: { projects?: string[]; allProjects?: unknown } }) => !c.projectScope || c.projectScope.allProjects || (c.projectScope.projects || []).includes(t.project))
    res.identity = { subject: j.subject, projects }
    if (r.status === 200 && projects.length && !projects.includes(t.project)) { add({ id: 'project', title: 'Project access', status: 'fail', detail: `This client has no access to project "${t.project}". It can reach: ${projects.slice(0, 10).join(', ')}.`, fix: 'Fix the project name, or add the client to a group in that project.' }); return res }
    add({ id: 'project', title: 'Project access', status: r.status === 200 ? 'pass' : 'warn', detail: r.status === 200 ? `Accepted; the client belongs to project "${t.project}"${projects.length > 1 ? ` (and ${projects.length - 1} other)` : ''}.` : `Token inspection answered HTTP ${r.status}; continuing with direct reads.` })
  } catch (e) { add({ id: 'project', title: 'Project access', status: 'fail', detail: (e as Error).message }); return res }
  const has = (acl: string, action = 'READ') => caps.some(c => (c[acl]?.actions || []).includes(action))
  const scopeOf = (acl: string) => { const c = caps.find(x => x[acl]); const s = c?.[acl]?.scope || {}; return s.all ? 'all' : Object.keys(s)[0] || 'none' }

  // organisation
  let md: 'classic' | 'datamodel' | 'none' = 'none'
  try {
    const cnt = async (path: string, body: unknown) => { const r = await api('POST', path, body); return r.status === 200 ? json(r.body)?.items?.[0]?.count ?? 0 : r.status === 403 ? 'not allowed' : null }
    res.counts = { assets: await cnt('/assets/aggregate', { aggregate: 'count' }), timeseries: await cnt('/timeseries/aggregate', { aggregate: 'count' }), events: await cnt('/events/aggregate', { aggregate: 'count' }), files: await cnt('/files/aggregate', {}) }
    const dm = await api('POST', '/models/instances/list', { instanceType: 'node', sources: [{ source: { type: 'view', space: 'cdf_cdm', externalId: 'CogniteAsset', version: 'v1' } }], limit: 1 })
    const dmAssets = dm.status === 200 ? (json(dm.body)?.items || []).length : 0
    md = typeof res.counts.assets === 'number' && res.counts.assets > 0 ? 'classic' : dmAssets ? 'datamodel' : typeof res.counts.timeseries === 'number' && res.counts.timeseries > 0 ? 'classic' : 'none'
    add({ id: 'organisation', title: 'How the project is organised', status: md === 'none' ? 'warn' : 'pass',
      detail: md === 'classic' ? `Classic (asset-centric): ${res.counts.assets} assets, ${res.counts.timeseries} time series, ${res.counts.events} events, ${res.counts.files} files.` : md === 'datamodel' ? `Data model (Cognite Core Data Model): assets and time series are data-model nodes${typeof res.counts.timeseries === 'number' ? `; ${res.counts.timeseries} time series` : ''}.` : 'The client sees no assets or time series.',
      ...(md === 'none' ? { fix: 'The client\'s group may be scoped to data sets without data, or the project is empty. Check its capabilities and scopes.' } : {}) })
  } catch (e) { add({ id: 'organisation', title: 'How the project is organised', status: 'warn', detail: (e as Error).message }) }

  // capabilities
  const need = md === 'datamodel' ? [['dataModelInstancesAcl', 'data model instances (assets and time series)'], ['dataModelsAcl', 'data models (the Core Data Model views)']] : [['assetsAcl', 'assets'], ['timeSeriesAcl', 'time series and data points']]
  const opt = [['eventsAcl', 'events (downtime, alarms)'], ['filesAcl', 'files'], ['relationshipsAcl', 'relationships'], ['datasetsAcl', 'data sets']]
  const missReq = caps.length ? need.filter(([a]) => !has(a)) : []
  const missOpt = caps.length ? opt.filter(([a]) => !has(a)) : []
  const scoped = [...need, ...opt].filter(([a]) => has(a) && scopeOf(a) !== 'all').map(([a]) => `${a} (${scopeOf(a)})`)
  add({ id: 'capabilities', title: 'What the client may read', status: !caps.length ? 'warn' : missReq.length ? 'fail' : missOpt.length || scoped.length ? 'warn' : 'pass',
    detail: !caps.length ? 'Capabilities could not be listed (token inspection needs projectsAcl:LIST and groupsAcl:LIST); reads below show what works.' : `${[...need, ...opt].filter(([a]) => has(a)).map(([, w]) => w).join(', ') || 'nothing'} readable.${missReq.length ? ` Missing (required): ${missReq.map(([a]) => `${a}:READ`).join(', ')}.` : ''}${missOpt.length ? ` Not readable: ${missOpt.map(([a, w]) => `${w} (${a}:READ)`).join(', ')}.` : ''}${scoped.length ? ` Limited to part of the project: ${scoped.join(', ')}.` : ''}`,
    ...(missReq.length || missOpt.length ? { fix: `${t.auth === 'datamosaix' ? 'In the DataMosaix Management Console' : 'In CDF → Access management'}, give the client's group READ on: ${[...missReq, ...missOpt].map(([a]) => a).join(', ')}.` } : scoped.length ? { fix: 'Mosaic only sees the data sets (or spaces) the group is scoped to; that may be intended.' } : {}) })
  if (missReq.length) return res

  // live data
  let sample: { id?: number; instanceId?: { space: string; externalId: string }; name: string } | null = null
  try {
    const r = await api('POST', '/timeseries/list', { limit: 25, filter: { isString: false } })
    const list: Array<{ id: number; name?: string; externalId?: string; instanceId?: { space: string; externalId: string } }> = json(r.body)?.items || []
    if (list.length) {
      const lr = await api('POST', '/timeseries/data/latest', { items: list.map(x => (x.instanceId ? { instanceId: x.instanceId } : { id: x.id })), ignoreUnknownIds: true })
      const li: Array<{ id: number; datapoints?: Array<{ timestamp: number }> }> = json(lr.body)?.items || []
      const withData = li.map((x, k) => ({ x: list[k], p: x.datapoints?.[0] })).filter(z => z.p).sort((a, b) => (b.p!.timestamp - a.p!.timestamp))
      if (withData.length) {
        const z = withData[0]; sample = { id: z.x.id, instanceId: z.x.instanceId, name: z.x.name || z.x.externalId || String(z.x.id) }
        const age = Math.round((now() - z.p!.timestamp) / 60000)
        add({ id: 'data', title: 'Live data', status: age > 24 * 60 ? 'warn' : 'pass', detail: `Newest point of ${withData.length} sampled time series: "${sample.name}" at ${new Date(z.p!.timestamp).toISOString()} (${age < 120 ? `${age} min` : `${Math.round(age / 60)} h`} ago).`, ...(age > 24 * 60 ? { fix: 'No recent data in the sampled series: check the extractors (DataMosaix / Cognite extraction pipelines).' } : {}) })
      } else add({ id: 'data', title: 'Live data', status: 'warn', detail: `${list.length} time series sampled, none has data points.`, fix: 'Check the extractors that feed this project.' })
    } else add({ id: 'data', title: 'Live data', status: 'warn', detail: 'No numeric time series visible to this client.' })
  } catch (e) { add({ id: 'data', title: 'Live data', status: 'warn', detail: (e as Error).message }) }

  // least privilege
  const strong = caps.flatMap(c => Object.entries(c).filter(([k]) => k !== 'projectScope').filter(([, v]) => (v.actions || []).some(a => /WRITE|OWNER|CREATE|DELETE|UPDATE|MEMBEROF/.test(a))).map(([k, v]) => `${k}:${(v.actions || []).filter(a => /WRITE|OWNER|CREATE|DELETE|UPDATE|MEMBEROF/.test(a)).join('/')}`))
  add({ id: 'least_privilege', title: 'Least privilege', status: strong.length || t.writeOps.length ? 'warn' : 'pass',
    detail: `${strong.length ? `The client can also change data: ${strong.slice(0, 8).join(', ')}. ` : 'The client\'s capabilities are read-only. '}${t.writeOps.length ? `Mosaic is set to allow: ${t.writeOps.join(', ')} (each also needs approval in Mosaic).` : 'Mosaic only reads; no write operation is allowed in this connection.'}`,
    ...(strong.length ? { fix: 'Use a client whose group has READ capabilities only; a leaked secret could then not change anything.' } : {}) })

  // response time
  if (sample) {
    try {
      const r = await api('POST', '/timeseries/data/list', { items: [{ ...(sample.instanceId ? { instanceId: sample.instanceId } : { id: sample.id }), start: now() - 86400e3, end: now(), granularity: '1h', aggregates: ['average'], limit: 100 }] }, 30000)
      add({ id: 'response_time', title: 'Response time', status: r.status !== 200 || r.ms > 8000 ? 'warn' : 'pass', detail: r.status === 200 ? `One day of hourly averages on "${sample.name}" took ${(r.ms / 1000).toFixed(1)} s.` : `Aggregates answered HTTP ${r.status}: ${errText(r.body)}` })
    } catch (e) { add({ id: 'response_time', title: 'Response time', status: 'warn', detail: (e as Error).message }) }
  }
  res.ok = !res.steps.some(s => s.status === 'fail')
  return res
}

export function cdfReportMarkdown(r: CdfCheckResult, meta: { site?: string; by?: string; mosaicVersion?: string; url?: string; product?: string } = {}): string {
  const mark = { pass: 'Pass', warn: 'Check', fail: 'Fix', skip: 'Later' }
  const lines = [`# ${meta.product || 'Cognite Data Fusion'} connection: commissioning record`, '', `- Site: ${meta.site || '-'}`, `- Cluster / project: ${meta.url || '-'}`, `- Checked: ${r.at} by ${meta.by || '-'}${meta.mosaicVersion ? ` (Mosaic ${meta.mosaicVersion})` : ''}`, `- Result: ${r.ok ? 'ready to connect' : 'not ready'}`, '']
  lines.push('| Check | Result | Detail | What to do |', '|---|---|---|---|')
  for (const s of r.steps) lines.push(`| ${s.title} | ${mark[s.status]} | ${s.detail.replace(/\|/g, '\\|')} | ${(s.fix || '').replace(/\|/g, '\\|')} |`)
  lines.push('', 'No credentials are included in this record. Apart from the token request, Mosaic only sent read requests.')
  return lines.join('\n')
}
