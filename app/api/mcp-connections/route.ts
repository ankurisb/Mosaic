import { ihResolve } from '@/lib/ih-regions'
import crypto from 'node:crypto'
import { getSession } from '@/lib/auth'
import { getDb } from '@/lib/db'
import { encrypt, decrypt } from '@/lib/encrypt'
import { setupDatabase } from '@/lib/setup'
import { testMcpEndpoint, getMcpTools } from '@/lib/tools'
import { catalogForClient, getCatalogEntry, fieldActive, sidecarEndpoint } from '@/lib/mcp-catalog'
import { managerConfigured, provisionSidecar, removeSidecar, sidecarStatus } from '@/lib/mcp-manager'
export const runtime = 'nodejs'

// A short, collision-resistant suffix for sidecar container names.
function shortId(): string {
  return Math.random().toString(36).slice(2, 8)
}
// Build the full sidecar env from the catalog descriptor's fixedEnv + the user's values,
// dropping blanks so the server sees only what was actually filled in.
// Litmus: SSRF-check the address (plant LAN allowed; loopback and cloud metadata never), then check the
// certificate and build the sidecar's trust file (lib/mcp-litmus). Returns the exact fix on failure.
async function litmusPrepare(vals: Record<string, string>): Promise<{ trust_pem: string; extra_hosts?: Array<{ name: string; ip: string }>; trust_dirs?: string[] } | { error: string }> {
  const { litmusSidecarExtras, parseLitmusUrl, LitmusSetupError } = await import('@/lib/mcp-litmus')
  try {
    const u = parseLitmusUrl(vals.LITMUS_URL || '')
    const { assertUrlSafe } = await import('@/lib/ssrf-guard')
    const safe = await assertUrlSafe(`https://${u.host.includes(':') ? `[${u.host}]` : u.host}:${u.port}/`, 'lan')
    if (!safe.ok) return { error: safe.reason || 'address not allowed' }
    return await litmusSidecarExtras(vals)
  } catch (e) {
    return { error: e instanceof LitmusSetupError || e instanceof Error ? e.message : String(e) }
  }
}

function buildSidecarEnv(entry: ReturnType<typeof getCatalogEntry>, values: Record<string, string>, sidecarName = ''): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(entry?.fixedEnv || {})) env[k] = v.replace(/\{\{SIDECAR_NAME\}\}/g, sidecarName)
  for (const f of entry?.fields || []) {
    if (f.sessionOnly) continue          // Mosaic keeps these (e.g. the OPC UA login); the sidecar never gets them
    const v = values[f.key]
    if (v != null && String(v).trim() !== '') env[f.key] = String(v)
    else if (f.default) env[f.key] = f.default
  }
  // Siemens Insights Hub: gateway and token address derived from region + tenant where left blank.
  if (entry?.id === 'ih') { const d = ihResolve(env); if (d.IH_API_BASE) env.IH_API_BASE = d.IH_API_BASE; if (d.IH_TOKEN_URL) env.IH_TOKEN_URL = d.IH_TOKEN_URL; if (env.IH_REGION === 'private') delete env.IH_REGION }
  return env
}

// OAuth client-credentials config from the form → validated object (secret kept only encrypted).
function oauthFrom(body: Record<string, unknown>): { cfg?: Record<string, string>; error?: string } {
  const o = body.oauth as Record<string, string> | undefined
  if (!o || !o.token_url) return {}
  if (!o.client_id) return { error: 'OAuth needs a client ID.' }
  try { new URL(o.token_url) } catch { return { error: 'OAuth token URL is not a valid URL.' } }
  const cfg: Record<string, string> = { token_url: o.token_url, client_id: o.client_id, client_secret: o.client_secret || '' }
  for (const k of ['scope', 'audience', 'resource']) if (o[k]) cfg[k] = o[k]
  return { cfg }
}

const actor = (s: { id: string; email: string; role: string }) => ({ userId: s.id, userEmail: s.email, userRole: s.role })

// MCP connections: first-class Model Context Protocol data sources.
// CRUD + a live "test" that lists the server's tools. Admin-only (Data
// sources is admin scoped). Secrets (bearer token) stored encrypted.

// -- GET -- list all MCP connections ----------------------------
export async function GET() {
  const session = await getSession()
  if (!session) return Response.json({ error: 'Not signed in' }, { status: 401 })
  await setupDatabase()  // ensures the mcp_connections table exists
  const sql = getDb()
  const rows = await sql`
    SELECT id, label, endpoint_url, transport, description, enabled,
           (token_enc IS NOT NULL) AS has_token,
           managed, catalog_id, sidecar_name, created_at, updated_at,
           policy_state, (drift_detail IS NOT NULL) AS drift_pending, protocol_version, (oauth_enc IS NOT NULL) AS has_oauth
    FROM mcp_connections ORDER BY created_at ASC`
  return Response.json({ mcp_connections: rows })
}

// -- POST -- create / update / delete / test --------------------
export async function POST(req: Request) {
  const session = await getSession()
  if (!session || session.role !== 'admin') return Response.json({ error: 'Admin only' }, { status: 403 })
  await setupDatabase()  // ensures the mcp_connections table exists
  const sql = getDb()
  const body = await req.json()
  const { action } = body

  // -- TEST (also usable before saving: endpoint/token in body) --
  if (action === 'test') {
    let endpoint: string | undefined = body.endpoint_url
    let token: string | undefined = body.token
    let transport: string | undefined = body.transport
    if (!endpoint && body.id) {
      const rows = await sql`SELECT endpoint_url, token_enc, transport FROM mcp_connections WHERE id=${body.id}`
      if (!rows.length) return Response.json({ error: 'Not found' }, { status: 404 })
      endpoint = (rows[0] as { endpoint_url: string }).endpoint_url
      const enc = (rows[0] as { token_enc: string | null }).token_enc
      token = enc ? decrypt(enc) : undefined
      transport = (rows[0] as { transport: string | null }).transport || 'http'
    }
    if (!endpoint) return Response.json({ error: 'endpoint_url required' }, { status: 400 })
    // OAuth: use the config from the form, or (for a saved connection with a blank secret) the stored one.
    let oauthCfg = oauthFrom(body).cfg
    if (body.id) {
      const rows = await sql`SELECT oauth_enc FROM mcp_connections WHERE id=${body.id}`
      const enc = (rows[0] as { oauth_enc?: string | null } | undefined)?.oauth_enc
      if (enc) { const stored = JSON.parse(decrypt(enc)); oauthCfg = oauthCfg ? { ...stored, ...oauthCfg, client_secret: oauthCfg.client_secret || stored.client_secret } : (body.endpoint_url ? oauthCfg : stored) }
    }
    if (oauthCfg) {
      try { const { fetchOAuthToken } = await import('@/lib/mcp-gateway'); token = (await fetchOAuthToken(oauthCfg as never)).token }
      catch (e) { return Response.json({ ok: false, error: e instanceof Error ? e.message : String(e) }) }
    }
    const result = await testMcpEndpoint(endpoint, token, (transport as 'http' | 'sse' | 'stdio') || 'http')
    return Response.json(result)
  }

  // -- LIST-TOOLS -- full tool inventory (name + description) for a saved connection --
  if (action === 'list-tools') {
    const { id } = body as { id?: string }
    if (!id) return Response.json({ error: 'id required' }, { status: 400 })
    const rows = await sql`SELECT endpoint_url FROM mcp_connections WHERE id=${id}`
    if (!rows.length) return Response.json({ error: 'Not found' }, { status: 404 })
    const endpoint = (rows[0] as { endpoint_url: string }).endpoint_url
    const tools = await getMcpTools(id, endpoint)   // loads token + transport from the row
    return Response.json({ ok: true, tools: tools.map(t => ({ name: t.name, description: t.description || '' })) })
  }

  // -- OPC UA CERTIFICATE -- read the certificate an OPC UA server presents, for the admin to confirm --
  // (GetEndpoints over an unsecured discovery channel; nothing is trusted or stored here.)
  if (action === 'opcua-cert') {
    const { endpoint, id: connId } = body as { endpoint?: string; id?: string }
    let ep = String(endpoint || '').trim()
    if (!ep && connId) {
      // Editing: re-read the certificate of the address already stored with the connection.
      const rows = await sql`SELECT env_enc FROM mcp_connections WHERE id=${connId} AND catalog_id IN ('opcua','kepware')`
      try { ep = String(JSON.parse(decrypt(String((rows[0] as { env_enc?: string })?.env_enc || ''))).OPCUA_ENDPOINT || '') } catch { /* none */ }
    }
    const m = /^opc\.tcp:\/\/(\[[^\]]+\]|[^:/]+)(?::(\d+))?/i.exec(ep)
    if (!m) return Response.json({ error: 'Enter an opc.tcp://host:port address.' }, { status: 400 })
    const { assertUrlSafe } = await import('@/lib/ssrf-guard')
    const safe = await assertUrlSafe(`http://${m[1]}:${m[2] || 4840}/`, 'lan')   // plant LAN allowed; loopback + metadata blocked
    if (!safe.ok) return Response.json({ error: safe.reason }, { status: 400 })
    try {
      const { getServerEndpoints, serverThumbprints } = await import('@/lib/opcua-endpoints')
      const info = await getServerEndpoints(ep, { timeoutMs: 10_000 })
      return Response.json({
        ok: true, application_uri: info.applicationUri, application_name: info.applicationName, product_uri: info.productUri,
        thumbprints: serverThumbprints(info),
        endpoints: info.endpoints.map(e => ({ security_mode: e.securityMode, security_policy: e.securityPolicyUri.split('#')[1] || e.securityPolicyUri, security_level: e.securityLevel, logins: [...new Set(e.userTokenTypes)], thumbprint: e.certificate?.thumbprintSha1 || null })),
      })
    } catch (e) { return Response.json({ error: `Could not read the server's certificate: ${e instanceof Error ? e.message : String(e)}` }, { status: 502 }) }
  }

  // -- TOOL REVIEW -- classified tools + current decisions, drift, limits (MCP gateway) --
  if (action === 'tools-review') {
    const { id } = body as { id?: string }
    if (!id) return Response.json({ error: 'id required' }, { status: 400 })
    try {
      const { toolReview } = await import('@/lib/mcp-gateway')
      return Response.json({ ok: true, ...(await toolReview(id, actor(session))) })
    } catch (e) { return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 }) }
  }

  // -- SET POLICY -- admin decisions per tool (allow | confirm | block); OT writes stay blocked --
  if (action === 'set-policy') {
    const { id, decisions, accept_drift } = body as { id?: string; decisions?: Record<string, 'allow' | 'confirm' | 'block'>; accept_drift?: boolean }
    if (!id || !decisions || typeof decisions !== 'object') return Response.json({ error: 'id and decisions required' }, { status: 400 })
    try {
      const { setToolPolicy } = await import('@/lib/mcp-gateway')
      const r = await setToolPolicy(id, decisions, actor(session), { acceptDrift: !!accept_drift })
      return Response.json({ ok: true, policy: r.policy })
    } catch (e) { return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 }) }
  }

  // -- ASSET MAPS -- which tags are counter/state/reason per machine, for compute_oee --
  if (action === 'get-asset-maps') {
    const { id } = body as { id?: string }
    if (!id) return Response.json({ error: 'id required' }, { status: 400 })
    const { getAssetMaps } = await import('@/lib/mcp-oee')
    return Response.json({ ok: true, maps: await getAssetMaps(id) })
  }
  if (action === 'set-asset-maps') {
    const { id, maps } = body as { id?: string; maps?: unknown[] }
    if (!id || !Array.isArray(maps)) return Response.json({ error: 'id and maps[] required' }, { status: 400 })
    const { saveAssetMaps } = await import('@/lib/mcp-oee')
    const r = await saveAssetMaps(id, maps, actor(session))
    return Response.json(r, { status: r.ok ? 200 : 400 })
  }

  // -- SET LIMITS -- per-connection calls/minute, concurrency, timeout --
  if (action === 'set-limits') {
    const { id, max_calls_per_min, max_concurrency, call_timeout_ms } = body
    if (!id) return Response.json({ error: 'id required' }, { status: 400 })
    const { setLimits } = await import('@/lib/mcp-gateway')
    await setLimits(id, { max_calls_per_min, max_concurrency, call_timeout_ms }, actor(session))
    return Response.json({ ok: true })
  }

  // -- CATALOG -- list the provisionable managed-server descriptors (redacted) --
  if (action === 'catalog') {
    return Response.json({ catalog: catalogForClient(), manager_ready: managerConfigured() })
  }

  // -- PROVISION -- create a managed sidecar from a catalog entry + user values --
  // The web app never touches Docker; it asks the mcp-manager to start the sidecar,
  // then registers an MCP connection pointed at it. User-entered values are encrypted
  // at rest (env_enc) so edits can re-provision without re-prompting for secrets.
  if (action === 'provision') {
    if (!managerConfigured()) return Response.json({ error: 'Managed MCP servers are not enabled on this install (the MCP manager is not configured).' }, { status: 400 })
    const { catalog_id, label, values } = body as { catalog_id?: string; label?: string; values?: Record<string, string> }
    const entry = catalog_id ? getCatalogEntry(catalog_id) : undefined
    if (!entry) return Response.json({ error: 'Unknown catalog entry' }, { status: 400 })
    const vals = trimCredentials((values && typeof values === 'object') ? { ...values } : {})
    // Required-field validation against the descriptor.
    const missing = entry.fields.filter(f => f.required && fieldActive(f, vals) && String(vals[f.key] || '').trim() === '').map(f => f.label)
    if (missing.length) return Response.json({ error: `Missing required field(s): ${missing.join(', ')}` }, { status: 400 })
    if (entry.id === 'kepware' && String(vals.KEPWARE_CONFIG_URL || '').trim() && !String(vals.KEPWARE_CONFIG_CERT_SHA256 || '').trim())
      return Response.json({ error: 'Confirm the Configuration API certificate (Read certificate) before saving, or leave the Configuration API address blank.' }, { status: 400 })
    if (entry.id === 'kepware' && ((String(vals.OPCUA_ENDPOINT_BACKUP || '').trim() && !String(vals.OPCUA_CERT_THUMBPRINT_BACKUP || '').trim()) || (String(vals.KEPWARE_CONFIG_URL_BACKUP || '').trim() && !String(vals.KEPWARE_CONFIG_CERT_SHA256_BACKUP || '').trim())))
      return Response.json({ error: 'Confirm the backup server\'s certificates (run the setup checks, compare them on the backup server and paste them) before saving, or leave the backup addresses blank.' }, { status: 400 })

    // Maximo: a certificate that is not publicly trusted must be pinned (or a CA given) before the bridge starts.
    if (entry.id === 'maximo') {
      const { maximoTarget, publiclyTrusted } = await import('@/lib/maximo-check')
      let t
      try { t = maximoTarget(vals) } catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }) }
      const { assertUrlSafe } = await import('@/lib/ssrf-guard')
      const safe = await assertUrlSafe(t.root.origin + '/', 'lan')
      if (!safe.ok) return Response.json({ error: safe.reason || 'address not allowed' }, { status: 400 })
      if (t.root.protocol === 'http:' && !t.allowHttp) return Response.json({ error: 'The Maximo address is http://. Use https://, or set "Allow plain HTTP" on an isolated network only.' }, { status: 400 })
      if (t.root.protocol === 'https:' && !t.pin && !t.caPem) {
        const tr = await publiclyTrusted(t.root.hostname, Number(t.root.port || 443))
        if (!tr.trusted) return Response.json({ error: `Maximo's certificate is not publicly trusted (${tr.reason || 'unknown issuer'}). Read the certificate, compare it, and pin it before saving.` }, { status: 400 })
      }
    }
    // AVEVA PI: same rule as Maximo (PI Web API installs with a self-signed certificate: it must be pinned or a CA given).
    if (entry.id === 'pi') {
      const { piTarget } = await import('@/lib/pi-check')
      const { publiclyTrusted } = await import('@/lib/maximo-check')
      let t
      try { t = piTarget(vals) } catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }) }
      const { assertUrlSafe } = await import('@/lib/ssrf-guard')
      const safe = await assertUrlSafe(t.root.origin + '/', 'lan')
      if (!safe.ok) return Response.json({ error: safe.reason || 'address not allowed' }, { status: 400 })
      if (t.root.protocol === 'http:' && !t.allowHttp) return Response.json({ error: 'The PI Web API address is http://. Use https://, or set "Allow plain HTTP" on an isolated network only.' }, { status: 400 })
      if (t.root.protocol === 'https:' && !t.pin && !t.caPem) {
        const tr = await publiclyTrusted(t.root.hostname, Number(t.root.port || 443))
        if (!tr.trusted) return Response.json({ error: `PI Web API's certificate is not publicly trusted (${tr.reason || 'unknown issuer'}). Read the certificate, compare it, and pin it before saving.` }, { status: 400 })
      }
    }
    // Siemens Insights Hub: addresses derived and checked; a private cloud's certificate must be trusted (CA or pin).
    if (entry.id === 'ih') {
      const { ihTarget } = await import('@/lib/ih-check')
      const { publiclyTrusted } = await import('@/lib/maximo-check')
      let t
      try { t = ihTarget(vals) } catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }) }
      if (t.auth === 'technical_user' && !t.tokenUrl) return Response.json({ error: 'Enter the tenant name (or the token address) for the technical user.' }, { status: 400 })
      const { assertUrlSafe } = await import('@/lib/ssrf-guard')
      const safe = await assertUrlSafe(t.base.origin + '/', 'lan')
      if (!safe.ok) return Response.json({ error: safe.reason || 'address not allowed' }, { status: 400 })
      if (t.base.protocol === 'http:' && !t.allowHttp) return Response.json({ error: 'The Insights Hub address is http://. Use https://.' }, { status: 400 })
      if (t.base.protocol === 'https:' && !t.pin && !t.caPem && !t.proxy) {
        const tr = await publiclyTrusted(t.base.hostname, Number(t.base.port || 443))
        if (!tr.trusted) return Response.json({ error: `The Insights Hub gateway's certificate is not publicly trusted (${tr.reason || 'unknown issuer'}). For a private cloud, paste the company CA certificate or read and pin the gateway certificate before saving.` }, { status: 400 })
      }
    }
    // DataMosaix / Cognite: address and project checked; an untrusted certificate (TLS-inspecting proxy) needs a CA or pin.
    if (entry.id === 'datamosaix' || entry.id === 'cognite') {
      const { cdfTarget } = await import('@/lib/cdf-check')
      let t
      try { t = cdfTarget({ ...entry.fixedEnv, ...vals }) } catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }) }
      const { assertUrlSafe } = await import('@/lib/ssrf-guard')
      const safe = await assertUrlSafe(t.base.origin + '/', 'lan')
      if (!safe.ok) return Response.json({ error: safe.reason || 'address not allowed' }, { status: 400 })
      if (t.base.protocol === 'http:' && !t.allowHttp) return Response.json({ error: 'The Cognite address is http://. Use https://.' }, { status: 400 })
    }
    // Litmus: the certificate is checked and the sidecar's trust file built BEFORE anything starts.
    let litmusExtras: { trust_pem?: string; extra_hosts?: Array<{ name: string; ip: string }>; trust_dirs?: string[] } = {}
    if (entry.certPin === 'litmus') {
      const r = await litmusPrepare(vals); if ('error' in r) return Response.json({ error: r.error }, { status: 400 }); litmusExtras = r
    }
    const sidecarName = `mcp-${entry.id}-${shortId()}`
    const env = buildSidecarEnv(entry, vals, sidecarName)
    // Servers that require a bearer token get a fresh random one: passed to the sidecar, stored
    // (encrypted) as the connection's token, never shown.
    const genToken = entry.generatedToken ? crypto.randomBytes(32).toString('hex') : null
    if (genToken && entry.generatedToken) env[entry.generatedToken.env] = genToken
    try {
      await provisionSidecar({ name: sidecarName, image: entry.image, env, port: entry.port, memory_mb: entry.memoryMb, read_only: !entry.writableRootfs, data_dir: entry.dataDir, cmd: entry.cmd, ...litmusExtras })
    } catch (e) {
      return Response.json({ error: `Could not start the server: ${e instanceof Error ? e.message : String(e)}` }, { status: 502 })
    }
    const endpoint = sidecarEndpoint(entry, sidecarName)
    const envEnc = encrypt(JSON.stringify(vals))
    const rows = await sql`
      INSERT INTO mcp_connections (label, endpoint_url, transport, description, managed, catalog_id, sidecar_name, env_enc, policy_state, token_enc)
      VALUES (${label || entry.name}, ${endpoint}, ${entry.transport}, ${entry.blurb}, 1, ${entry.id}, ${sidecarName}, ${envEnc}, 'pending', ${genToken ? encrypt(genToken) : null})
      RETURNING id`
    return Response.json({ ok: true, id: (rows[0] as { id: string })?.id, sidecar_name: sidecarName, endpoint_url: endpoint })
  }

  // -- LITMUS SETUP CHECKS -- the wizard: address, ports, certificate, API client (read-only), version, DataHub,
  // NATS and stored history, each pass/warn/fail with the fix, plus a commissioning report. Changes nothing.
  if (action === 'litmus-check') {
    const { values, id, site } = body as { values?: Record<string, string>; id?: string; site?: string }
    let vals: Record<string, string> = {}
    if (id) {   // editing: blank fields (secrets) keep the stored values
      const rows = await sql`SELECT env_enc, catalog_id FROM mcp_connections WHERE id=${id}`
      const row = rows[0] as { env_enc: string | null; catalog_id: string | null } | undefined
      if (!row || row.catalog_id !== 'litmus') return Response.json({ error: 'Not a Litmus connection' }, { status: 400 })
      try { vals = row.env_enc ? JSON.parse(decrypt(row.env_enc)) : {} } catch { /* corrupt */ }
    }
    for (const [k, v] of Object.entries(values || {})) if (v != null && String(v).trim() !== '') vals[k] = String(v)
    trimCredentials(vals)
    if (values && 'LITMUS_CERT_SHA256' in values && String(values.LITMUS_CERT_SHA256 || '').trim() === '' && !id) delete vals.LITMUS_CERT_SHA256
    try {
      const { parseLitmusUrl } = await import('@/lib/mcp-litmus')
      const u = parseLitmusUrl(vals.LITMUS_URL || '')
      const { assertUrlSafe } = await import('@/lib/ssrf-guard')
      const safe = await assertUrlSafe(`https://${u.host.includes(':') ? `[${u.host}]` : u.host}:${u.port}/`, 'lan')
      if (!safe.ok) return Response.json({ error: safe.reason || 'address not allowed' }, { status: 400 })
    } catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }) }
    const { runLitmusChecks, litmusReportMarkdown } = await import('@/lib/litmus-check')
    const result = await runLitmusChecks(vals)
    let mosaicVersion = ''
    try { mosaicVersion = (await import('@/package.json')).version } catch { /* */ }
    try { const { audit } = await import('@/lib/audit'); await audit(req, { id: session.id, email: session.email, role: session.role }, 'MCP_SETUP_CHECK', `mcp:${id || 'new-litmus'}`, result.ok ? 'success' : 'failure', { url: result.url, steps: result.steps.map(s => `${s.id}:${s.status}`) }) } catch { /* audit best-effort */ }
    return Response.json({ ok: true, result, report_md: litmusReportMarkdown(result, { site: site || undefined, by: session.email, mosaicVersion }) })
  }

  // -- KEPWARE -- read the Configuration API certificate, and run the setup checks. Changes nothing on Kepware.
  if (action === 'kepware-cert' || action === 'kepware-check') {
    const { values, id } = body as { values?: Record<string, string>; id?: string }
    let vals: Record<string, string> = {}
    if (id) {   // editing: blank fields (secrets) keep the stored values
      const rows = await sql`SELECT env_enc, catalog_id FROM mcp_connections WHERE id=${id}`
      const row = rows[0] as { env_enc: string | null; catalog_id: string | null } | undefined
      if (!row || row.catalog_id !== 'kepware') return Response.json({ error: 'Not a Kepware connection' }, { status: 400 })
      try { vals = row.env_enc ? JSON.parse(decrypt(row.env_enc)) : {} } catch { /* corrupt */ }
    }
    for (const [k, v] of Object.entries(values || {})) if (v != null && String(v).trim() !== '') vals[k] = String(v)
    const { assertUrlSafe } = await import('@/lib/ssrf-guard')
    const { parseKepwareUrl, readTlsCert, hasConfigApi } = await import('@/lib/mcp-kepware')
    let cfgUrl: { url: string; host: string; port: number } | null = null
    if (hasConfigApi(vals)) {
      try { cfgUrl = parseKepwareUrl(vals.KEPWARE_CONFIG_URL) } catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }) }
      const safe = await assertUrlSafe(`${cfgUrl.url}/`, 'lan')
      if (!safe.ok) return Response.json({ error: safe.reason || 'address not allowed' }, { status: 400 })
    }
    if (action === 'kepware-cert') {
      if (!cfgUrl) return Response.json({ error: 'Enter the Configuration API address (https://<kepware-host>:57512).' }, { status: 400 })
      try { const c = await readTlsCert(cfgUrl.host, cfgUrl.port); return Response.json({ ok: true, sha256: c.sha256, subject: c.subject, issuer: c.issuer, names: c.names, valid_to: c.validTo, self_signed: c.selfSigned }) }
      catch (e) { return Response.json({ error: `Could not read the certificate: ${(e as Error).message}` }, { status: 502 }) }
    }
    const m = /^opc\.tcp:\/\/(\[[^\]]+\]|[^:/]+)(?::(\d+))?/i.exec(String(vals.OPCUA_ENDPOINT || ''))
    if (!m) return Response.json({ error: 'Enter the Kepware OPC UA address (opc.tcp://<kepware-host>:49320).' }, { status: 400 })
    const safeUa = await assertUrlSafe(`http://${m[1]}:${m[2] || 49320}/`, 'lan')
    if (!safeUa.ok) return Response.json({ error: safeUa.reason || 'address not allowed' }, { status: 400 })
    // The backup server's addresses get the same guard as the primary's.
    const mb = /^opc\.tcp:\/\/(\[[^\]]+\]|[^:/]+)(?::(\d+))?/i.exec(String(vals.OPCUA_ENDPOINT_BACKUP || ''))
    if (String(vals.OPCUA_ENDPOINT_BACKUP || '').trim()) {
      if (!mb) return Response.json({ error: 'Enter the backup OPC UA address as opc.tcp://<kepware-host>:49320.' }, { status: 400 })
      const sb = await assertUrlSafe(`http://${mb[1]}:${mb[2] || 49320}/`, 'lan')
      if (!sb.ok) return Response.json({ error: sb.reason || 'backup address not allowed' }, { status: 400 })
    }
    if (String(vals.KEPWARE_CONFIG_URL_BACKUP || '').trim()) {
      let bu: { url: string }
      try { bu = parseKepwareUrl(vals.KEPWARE_CONFIG_URL_BACKUP) } catch (e) { return Response.json({ error: `Backup: ${(e as Error).message}` }, { status: 400 }) }
      const sb = await assertUrlSafe(`${bu.url}/`, 'lan')
      if (!sb.ok) return Response.json({ error: sb.reason || 'backup address not allowed' }, { status: 400 })
    }
    const { runKepwareChecks } = await import('@/lib/kepware-check')
    const result = await runKepwareChecks(vals)
    try { const { audit } = await import('@/lib/audit'); await audit(req, { id: session.id, email: session.email, role: session.role }, 'MCP_SETUP_CHECK', `mcp:${id || 'new-kepware'}`, result.ok ? 'success' : 'failure', { steps: result.steps.map(s => `${s.id}:${s.status}`) }) } catch { /* audit best-effort */ }
    const { kepwareReportMarkdown } = await import('@/lib/kepware-check')
    let mosaicVersion = ''
    try { mosaicVersion = (await import('@/package.json')).version } catch { /* */ }
    return Response.json({ ok: true, result, report_md: kepwareReportMarkdown(result, { site: (body as { site?: string }).site, by: session.email, mosaicVersion, opcEndpoint: vals.OPCUA_ENDPOINT, configUrl: cfgUrl?.url }) })
  }

  // -- MAXIMO -- read the certificate to pin, and the setup checks (lib/maximo-check). GET requests only.
  if (action === 'maximo-cert' || action === 'maximo-check') {
    const { values, id } = body as { values?: Record<string, string>; id?: string }
    let vals: Record<string, string> = {}
    if (id) {   // editing: blank fields (secrets) keep the stored values
      const rows = await sql`SELECT env_enc, catalog_id FROM mcp_connections WHERE id=${id}`
      const row = rows[0] as { env_enc: string | null; catalog_id: string | null } | undefined
      if (!row || row.catalog_id !== 'maximo') return Response.json({ error: 'Not a Maximo connection' }, { status: 400 })
      try { vals = row.env_enc ? JSON.parse(decrypt(row.env_enc)) : {} } catch { /* corrupt */ }
    }
    for (const [k, v] of Object.entries(trimCredentials(values || {}))) if (v != null && String(v).trim() !== '') vals[k] = String(v)
    const { maximoTarget, runMaximoChecks, maximoReportMarkdown, publiclyTrusted } = await import('@/lib/maximo-check')
    let target
    try { target = maximoTarget(vals) } catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }) }
    const { assertUrlSafe } = await import('@/lib/ssrf-guard')
    const safe = await assertUrlSafe(target.root.origin + '/', 'lan')
    if (!safe.ok) return Response.json({ error: safe.reason || 'address not allowed' }, { status: 400 })
    if (action === 'maximo-cert') {
      if (target.root.protocol !== 'https:') return Response.json({ error: 'Plain http has no certificate.' }, { status: 400 })
      const { readTlsCert } = await import('@/lib/mcp-kepware')
      try {
        const port = Number(target.root.port || 443)
        const [c, tr] = await Promise.all([readTlsCert(target.root.hostname, port), publiclyTrusted(target.root.hostname, port)])
        return Response.json({ ok: true, sha256: c.sha256, subject: c.subject, issuer: c.issuer, names: c.names, valid_to: c.validTo, self_signed: c.selfSigned, trusted: tr.trusted })
      } catch (e) { return Response.json({ error: `Could not read the certificate: ${(e as Error).message}` }, { status: 502 }) }
    }
    const result = await runMaximoChecks(vals)
    try { const { audit } = await import('@/lib/audit'); await audit(req, { id: session.id, email: session.email, role: session.role }, 'MCP_SETUP_CHECK', `mcp:${id || 'new-maximo'}`, result.ok ? 'success' : 'failure', { steps: result.steps.map(s => `${s.id}:${s.status}`) }) } catch { /* audit best-effort */ }
    let mosaicVersion = ''
    try { mosaicVersion = (await import('@/package.json')).version } catch { /* */ }
    return Response.json({ ok: true, result, report_md: maximoReportMarkdown(result, { site: (body as { site?: string }).site, by: session.email, mosaicVersion, url: `${target.root.origin}${target.root.pathname}`, sites: vals.MAXIMO_SITES }) })
  }

  // -- AVEVA PI -- read the certificate to pin, and the setup checks (lib/pi-check). GET requests only.
  if (action === 'pi-cert' || action === 'pi-check') {
    const { values, id } = body as { values?: Record<string, string>; id?: string }
    let vals: Record<string, string> = {}
    if (id) {   // editing: blank fields (secrets) keep the stored values
      const rows = await sql`SELECT env_enc, catalog_id FROM mcp_connections WHERE id=${id}`
      const row = rows[0] as { env_enc: string | null; catalog_id: string | null } | undefined
      if (!row || row.catalog_id !== 'pi') return Response.json({ error: 'Not an AVEVA PI connection' }, { status: 400 })
      try { vals = row.env_enc ? JSON.parse(decrypt(row.env_enc)) : {} } catch { /* corrupt */ }
    }
    for (const [k, v] of Object.entries(trimCredentials(values || {}))) if (v != null && String(v).trim() !== '') vals[k] = String(v)
    const { piTarget, runPiChecks, piReportMarkdown } = await import('@/lib/pi-check')
    let target
    try { target = piTarget(vals) } catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }) }
    const { assertUrlSafe } = await import('@/lib/ssrf-guard')
    const safe = await assertUrlSafe(target.root.origin + '/', 'lan')
    if (!safe.ok) return Response.json({ error: safe.reason || 'address not allowed' }, { status: 400 })
    if (action === 'pi-cert') {
      if (target.root.protocol !== 'https:') return Response.json({ error: 'Plain http has no certificate.' }, { status: 400 })
      const { readTlsCert } = await import('@/lib/mcp-kepware')
      const { publiclyTrusted } = await import('@/lib/maximo-check')
      try {
        const port = Number(target.root.port || 443)
        const [c, tr] = await Promise.all([readTlsCert(target.root.hostname, port), publiclyTrusted(target.root.hostname, port)])
        return Response.json({ ok: true, sha256: c.sha256, subject: c.subject, issuer: c.issuer, names: c.names, valid_to: c.validTo, self_signed: c.selfSigned, trusted: tr.trusted })
      } catch (e) { return Response.json({ error: `Could not read the certificate: ${(e as Error).message}` }, { status: 502 }) }
    }
    const result = await runPiChecks(vals)
    try { const { audit } = await import('@/lib/audit'); await audit(req, { id: session.id, email: session.email, role: session.role }, 'MCP_SETUP_CHECK', `mcp:${id || 'new-pi'}`, result.ok ? 'success' : 'failure', { steps: result.steps.map(s => `${s.id}:${s.status}`) }) } catch { /* audit best-effort */ }
    let mosaicVersion = ''
    try { mosaicVersion = (await import('@/package.json')).version } catch { /* */ }
    return Response.json({ ok: true, result, report_md: piReportMarkdown(result, { site: (body as { site?: string }).site, by: session.email, mosaicVersion, url: `${target.root.origin}${target.root.pathname}` }) })
  }

  // -- DATAMOSAIX / COGNITE -- read the cluster certificate (behind a TLS-inspecting proxy), and the setup checks.
  if (action === 'cdf-cert' || action === 'cdf-check') {
    const { values, id, catalog_id } = body as { values?: Record<string, string>; id?: string; catalog_id?: string }
    let vals: Record<string, string> = {}, cat = catalog_id === 'cognite' ? 'cognite' : 'datamosaix'
    if (id) {
      const rows = await sql`SELECT env_enc, catalog_id FROM mcp_connections WHERE id=${id}`
      const row = rows[0] as { env_enc: string | null; catalog_id: string | null } | undefined
      if (!row || (row.catalog_id !== 'datamosaix' && row.catalog_id !== 'cognite')) return Response.json({ error: 'Not a DataMosaix or Cognite connection' }, { status: 400 })
      cat = row.catalog_id
      try { vals = row.env_enc ? JSON.parse(decrypt(row.env_enc)) : {} } catch { /* corrupt */ }
    }
    for (const [k, v] of Object.entries(trimCredentials(values || {}))) if (v != null && String(v).trim() !== '') vals[k] = String(v)
    if (cat === 'datamosaix') vals.CDF_AUTH = 'datamosaix'
    const { cdfTarget, runCdfChecks, cdfReportMarkdown } = await import('@/lib/cdf-check')
    let target
    try { target = cdfTarget(vals) } catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }) }
    const { assertUrlSafe } = await import('@/lib/ssrf-guard')
    const safe = await assertUrlSafe(target.base.origin + '/', 'lan')
    if (!safe.ok) return Response.json({ error: safe.reason || 'address not allowed' }, { status: 400 })
    if (target.tokenUrl) { const s2 = await assertUrlSafe(new URL(target.tokenUrl).origin + '/', 'lan'); if (!s2.ok) return Response.json({ error: s2.reason || 'token address not allowed' }, { status: 400 }) }
    if (action === 'cdf-cert') {
      if (target.base.protocol !== 'https:') return Response.json({ error: 'Plain http has no certificate.' }, { status: 400 })
      const { readTlsCert } = await import('@/lib/mcp-kepware')
      const { publiclyTrusted } = await import('@/lib/maximo-check')
      try {
        const port = Number(target.base.port || 443)
        const [c, tr] = await Promise.all([readTlsCert(target.base.hostname, port), publiclyTrusted(target.base.hostname, port)])
        return Response.json({ ok: true, sha256: c.sha256, subject: c.subject, issuer: c.issuer, names: c.names, valid_to: c.validTo, self_signed: c.selfSigned, trusted: tr.trusted })
      } catch (e) { return Response.json({ error: `Could not read the certificate: ${(e as Error).message}` }, { status: 502 }) }
    }
    const result = await runCdfChecks(vals)
    try { const { audit } = await import('@/lib/audit'); await audit(req, { id: session.id, email: session.email, role: session.role }, 'MCP_SETUP_CHECK', `mcp:${id || 'new-' + cat}`, result.ok ? 'success' : 'failure', { steps: result.steps.map(s => `${s.id}:${s.status}`) }) } catch { /* audit best-effort */ }
    let mosaicVersion = ''
    try { mosaicVersion = (await import('@/package.json')).version } catch { /* */ }
    return Response.json({ ok: true, result, report_md: cdfReportMarkdown(result, { site: (body as { site?: string }).site, by: session.email, mosaicVersion, url: `${target.base.origin} / ${target.project}`, product: cat === 'datamosaix' ? 'Rockwell FactoryTalk DataMosaix' : 'Cognite Data Fusion' }) })
  }

  // -- SIEMENS INSIGHTS HUB -- read the gateway certificate to pin, and the setup checks (lib/ih-check).
  if (action === 'ih-cert' || action === 'ih-check') {
    const { values, id } = body as { values?: Record<string, string>; id?: string }
    let vals: Record<string, string> = {}
    if (id) {   // editing: blank fields (secrets) keep the stored values
      const rows = await sql`SELECT env_enc, catalog_id FROM mcp_connections WHERE id=${id}`
      const row = rows[0] as { env_enc: string | null; catalog_id: string | null } | undefined
      if (!row || row.catalog_id !== 'ih') return Response.json({ error: 'Not a Siemens Insights Hub connection' }, { status: 400 })
      try { vals = row.env_enc ? JSON.parse(decrypt(row.env_enc)) : {} } catch { /* corrupt */ }
    }
    for (const [k, v] of Object.entries(trimCredentials(values || {}))) if (v != null && String(v).trim() !== '') vals[k] = String(v)
    const { ihTarget, runIhChecks, ihReportMarkdown } = await import('@/lib/ih-check')
    let target
    try { target = ihTarget(vals) } catch (e) { return Response.json({ error: (e as Error).message }, { status: 400 }) }
    const { assertUrlSafe } = await import('@/lib/ssrf-guard')
    const safe = await assertUrlSafe(target.base.origin + '/', 'lan')
    if (!safe.ok) return Response.json({ error: safe.reason || 'address not allowed' }, { status: 400 })
    if (target.tokenUrl) { const s2 = await assertUrlSafe(new URL(target.tokenUrl).origin + '/', 'lan'); if (!s2.ok) return Response.json({ error: s2.reason || 'token address not allowed' }, { status: 400 }) }
    if (action === 'ih-cert') {
      if (target.base.protocol !== 'https:') return Response.json({ error: 'Plain http has no certificate.' }, { status: 400 })
      const { readTlsCert } = await import('@/lib/mcp-kepware')
      const { publiclyTrusted } = await import('@/lib/maximo-check')
      try {
        const port = Number(target.base.port || 443)
        const [c, tr] = await Promise.all([readTlsCert(target.base.hostname, port), publiclyTrusted(target.base.hostname, port)])
        return Response.json({ ok: true, sha256: c.sha256, subject: c.subject, issuer: c.issuer, names: c.names, valid_to: c.validTo, self_signed: c.selfSigned, trusted: tr.trusted })
      } catch (e) { return Response.json({ error: `Could not read the certificate: ${(e as Error).message}` }, { status: 502 }) }
    }
    const result = await runIhChecks(vals)
    try { const { audit } = await import('@/lib/audit'); await audit(req, { id: session.id, email: session.email, role: session.role }, 'MCP_SETUP_CHECK', `mcp:${id || 'new-ih'}`, result.ok ? 'success' : 'failure', { steps: result.steps.map(s => `${s.id}:${s.status}`) }) } catch { /* audit best-effort */ }
    let mosaicVersion = ''
    try { mosaicVersion = (await import('@/package.json')).version } catch { /* */ }
    return Response.json({ ok: true, result, report_md: ihReportMarkdown(result, { site: (body as { site?: string }).site, by: session.email, mosaicVersion, url: target.base.origin }) })
  }

  // -- MANAGED STATUS -- inspect a managed sidecar (running state + log tail) --
  // -- DETAILS -- everything about one connection an admin may see: what it connects to, the connector
  // Mosaic runs (its address, container, image), the settings (secret values never leave the server: only
  // whether they are set), the tools with their access decision, and recent calls from the audit trail.
  if (action === 'details') {
    const { id } = body as { id?: string }
    if (!id) return Response.json({ error: 'id required' }, { status: 400 })
    const rows = await sql`SELECT id, label, endpoint_url, transport, enabled, managed, catalog_id, sidecar_name, env_enc, created_at, updated_at,
      policy_state, (drift_detail IS NOT NULL) AS drift_pending, tools_snapshot, tool_policy, tools_checked_at, protocol_version, (token_enc IS NOT NULL) AS has_token
      FROM mcp_connections WHERE id=${id}`
    if (!rows.length) return Response.json({ error: 'Not found' }, { status: 404 })
    const r = rows[0] as Record<string, unknown>
    const j = <T,>(v: unknown, d: T): T => { if (v && typeof v === 'object') return v as T; try { return v ? JSON.parse(String(v)) as T : d } catch { return d } }
    const entry = r.catalog_id ? getCatalogEntry(String(r.catalog_id)) : undefined
    let stored: Record<string, string> = {}
    try { stored = r.env_enc ? JSON.parse(decrypt(String(r.env_enc))) : {} } catch { /* corrupt / absent */ }
    const settings = (entry?.fields || []).map(f => {
      const v = stored[f.key]
      const set = v != null && String(v).trim() !== ''
      const shown = f.secret || !set ? null : String(v)
      return { key: f.key, label: f.label, secret: !!f.secret, set, value: shown,
        value_label: shown != null && f.optionLabels?.[shown] ? f.optionLabels[shown] : null,
        default: !set && f.default ? (f.optionLabels?.[f.default] || f.default) : null }
    })
    // What the connector talks to: the first non-secret address-like field (gateway URL, Maximo address, OPC UA endpoint…).
    const targets = settings.filter(x => !x.secret && x.set && /^(https?|opc\.tcp|wss?):\/\//i.test(String(x.value))).map(x => ({ label: x.label, address: String(x.value) }))
    let status: Record<string, unknown> | null = null
    if (r.sidecar_name) { try { const st = await sidecarStatus(String(r.sidecar_name)); status = { exists: st.exists, running: st.running, status: st.status, started_at: st.startedAt } } catch (e) { status = { error: e instanceof Error ? e.message : String(e) } } }
    const snap = j<Record<string, { cls?: string; description?: string }>>(r.tools_snapshot, {})
    const policy = j<Record<string, string>>(r.tool_policy, {})
    const tools = Object.entries(snap).map(([name, t]) => ({ name, cls: t.cls || 'unknown', description: String(t.description || '').slice(0, 200), decision: policy[name] || 'block' }))
      .sort((a, b) => a.name.localeCompare(b.name))
    // Recent use from the audit trail: counted in the database (a busy trigger makes thousands of calls a week).
    let usage: Record<string, unknown> = {}
    try {
      const like = `mcp:${id}:%`
      const since = new Date(Date.now() - 7 * 864e5).toISOString()
      const tool = (res: string) => res.split(':').slice(2).join(':')
      const [tot] = await sql`SELECT COUNT(*) AS n, SUM(CASE WHEN outcome <> 'success' THEN 1 ELSE 0 END) AS f FROM audit_events WHERE action='MCP_CALL' AND resource LIKE ${like} AND timestamp >= ${since}` as Array<{ n: number | string; f: number | string | null }>
      const top = await sql`SELECT resource, COUNT(*) AS n FROM audit_events WHERE action='MCP_CALL' AND resource LIKE ${like} AND timestamp >= ${since} GROUP BY resource ORDER BY COUNT(*) DESC LIMIT 5` as Array<{ resource: string; n: number | string }>
      const [last] = await sql`SELECT timestamp, resource FROM audit_events WHERE action='MCP_CALL' AND resource LIKE ${like} ORDER BY timestamp DESC LIMIT 1` as Array<{ timestamp: string; resource: string }>
      const [fail] = await sql`SELECT timestamp, resource, detail FROM audit_events WHERE action='MCP_CALL' AND resource LIKE ${like} AND outcome <> 'success' ORDER BY timestamp DESC LIMIT 1` as Array<{ timestamp: string; resource: string; detail: unknown }>
      const fd = fail ? j<Record<string, unknown>>(fail.detail, {}) : {}
      usage = {
        last_call_at: last?.timestamp || null, last_tool: last ? tool(last.resource) : null,
        calls_7d: Number(tot?.n || 0), failures_7d: Number(tot?.f || 0),
        top_tools_7d: top.map(t => ({ tool: tool(t.resource), calls: Number(t.n) })),
        // The audit keeps the (redacted) arguments and the kind of failure, not the tool's reply text.
        last_failure: fail ? { at: fail.timestamp, tool: tool(fail.resource),
          error: String(fd.error || fd.reason || (fd.tool_error ? 'the tool answered with an error' : '') || fd.error_kind || fd.stage || fd.rule || '').slice(0, 240),
          args: fd.args && typeof fd.args === 'object' ? JSON.stringify(fd.args).slice(0, 200) : null } : null,
      }
    } catch { /* audit unavailable: leave usage empty */ }
    return Response.json({ ok: true,
      connection: { id: r.id, label: r.label, enabled: !!r.enabled, managed: !!r.managed, catalog_id: r.catalog_id, connector: entry?.name || null, created_at: r.created_at, updated_at: r.updated_at, policy_state: r.policy_state, drift_pending: !!r.drift_pending, protocol_version: r.protocol_version || null },
      targets,
      connector: { endpoint: r.endpoint_url, transport: r.transport, auth: r.has_token ? 'bearer token (generated by Mosaic, never shown)' : 'none', container: r.sidecar_name || null, image: entry?.image || null, port: entry?.port || null, memory_mb: entry?.memoryMb || null, read_only_fs: entry ? !entry.writableRootfs : null, guide: entry?.guide || null },
      status, settings, tools, tools_checked_at: r.tools_checked_at || null, usage })
  }

  if (action === 'managed-status') {
    const { id } = body as { id?: string }
    if (!id) return Response.json({ error: 'id required' }, { status: 400 })
    const rows = await sql`SELECT sidecar_name, managed FROM mcp_connections WHERE id=${id}`
    if (!rows.length) return Response.json({ error: 'Not found' }, { status: 404 })
    const name = (rows[0] as { sidecar_name: string | null }).sidecar_name
    if (!name) return Response.json({ error: 'Not a managed connection' }, { status: 400 })
    try {
      return Response.json({ ok: true, status: await sidecarStatus(name) })
    } catch (e) {
      return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 })
    }
  }

  // -- MANAGED UPDATE -- re-provision a managed sidecar with edited values --
  if (action === 'managed-update') {
    const { id, label, values } = body as { id?: string; label?: string; values?: Record<string, string> }
    if (!id) return Response.json({ error: 'id required' }, { status: 400 })
    const rows = await sql`SELECT catalog_id, sidecar_name, env_enc, managed, token_enc FROM mcp_connections WHERE id=${id}`
    if (!rows.length) return Response.json({ error: 'Not found' }, { status: 404 })
    const row = rows[0] as { catalog_id: string | null; sidecar_name: string | null; env_enc: string | null; managed: number; token_enc: string | null }
    if (!row.managed || !row.sidecar_name || !row.catalog_id) return Response.json({ error: 'Not a managed connection' }, { status: 400 })
    const entry = getCatalogEntry(row.catalog_id)
    if (!entry) return Response.json({ error: 'Unknown catalog entry' }, { status: 400 })
    if (!managerConfigured()) return Response.json({ error: 'Managed MCP servers are not enabled on this install.' }, { status: 400 })
    // Merge: start from stored values, overlay any newly supplied (a blank secret keeps the old one).
    let stored: Record<string, string> = {}
    try { stored = row.env_enc ? JSON.parse(decrypt(row.env_enc)) : {} } catch { /* corrupt/absent */ }
    const next = { ...stored }
    for (const f of entry.fields) {
      const v = (values || {})[f.key]
      if (v != null && String(v).trim() !== '') next[f.key] = String(v)
    }
    trimCredentials(next)
    if (entry.id === 'kepware' && String(next.KEPWARE_CONFIG_URL || '').trim() && !String(next.KEPWARE_CONFIG_CERT_SHA256 || '').trim())
      return Response.json({ error: 'Confirm the Configuration API certificate (Read certificate) before saving, or leave the Configuration API address blank.' }, { status: 400 })
    if (entry.id === 'kepware' && ((String(next.OPCUA_ENDPOINT_BACKUP || '').trim() && !String(next.OPCUA_CERT_THUMBPRINT_BACKUP || '').trim()) || (String(next.KEPWARE_CONFIG_URL_BACKUP || '').trim() && !String(next.KEPWARE_CONFIG_CERT_SHA256_BACKUP || '').trim())))
      return Response.json({ error: 'Confirm the backup server\'s certificates (run the setup checks, compare them on the backup server and paste them) before saving, or leave the backup addresses blank.' }, { status: 400 })
    let litmusExtras: { trust_pem?: string; extra_hosts?: Array<{ name: string; ip: string }>; trust_dirs?: string[] } = {}
    if (entry.certPin === 'litmus') {
      const r = await litmusPrepare(next); if ('error' in r) return Response.json({ error: r.error }, { status: 400 }); litmusExtras = r
    }
    const env = buildSidecarEnv(entry, next, row.sidecar_name)
    // Keep the generated bearer token across restarts (the stored connection token must still match).
    if (entry.generatedToken) {
      let tok = ''
      try { tok = row.token_enc ? decrypt(row.token_enc) : '' } catch { /* corrupt */ }
      if (!tok) { tok = crypto.randomBytes(32).toString('hex'); await sql`UPDATE mcp_connections SET token_enc=${encrypt(tok)} WHERE id=${id}` }
      env[entry.generatedToken.env] = tok
    }
    try {
      await provisionSidecar({ name: row.sidecar_name, image: entry.image, env, port: entry.port, memory_mb: entry.memoryMb, read_only: !entry.writableRootfs, data_dir: entry.dataDir, cmd: entry.cmd, ...litmusExtras })
    } catch (e) {
      return Response.json({ error: `Could not restart the server: ${e instanceof Error ? e.message : String(e)}` }, { status: 502 })
    }
    await sql`
      UPDATE mcp_connections SET
        label=COALESCE(NULLIF(${(label || '').trim()}, ''), label, ${entry.name}), env_enc=${encrypt(JSON.stringify(next))},
        updated_at=${new Date().toISOString()}
      WHERE id=${id}`
    // New login / certificate / server: drop Mosaic's MCP session and its record of the open OPC UA session.
    try { const { resetMcpSession } = await import('@/lib/mcp-gateway'); resetMcpSession(id) } catch { /* not loaded */ }
    try { const { forgetOpcSession } = await import('@/lib/mcp-opcua'); forgetOpcSession(id) } catch { /* not loaded */ }
    try { const { forgetKepware } = await import('@/lib/mcp-kepware'); forgetKepware(id) } catch { /* not loaded */ }
    try { const { forgetLitmusPin } = await import('@/lib/mcp-litmus'); forgetLitmusPin(id) } catch { /* not loaded */ }
    return Response.json({ ok: true })
  }

  // -- CREATE ----------------------------------------------------
  if (action === 'create') {
    const { label, endpoint_url, transport, token, description } = body
    if (!label) return Response.json({ error: 'Label is required' }, { status: 400 })
    if (!endpoint_url) return Response.json({ error: 'Endpoint URL is required' }, { status: 400 })
    // SSRF guard at registration for URL transports (defense-in-depth; call-time is also enforced).
    // stdio's endpoint_url is a launcher command, not a URL, so the URL check doesn't apply there.
    if ((transport || 'http') !== 'stdio') {
      const { assertUrlSafe } = await import('@/lib/ssrf-guard')
      const safe = await assertUrlSafe(String(endpoint_url), 'lan') // on-prem MCP sidecars live on the LAN; loopback + metadata stay blocked
      if (!safe.ok) return Response.json({ error: safe.reason }, { status: 400 })
    }
    const tokenEnc = token ? encrypt(token) : null
    const oa = oauthFrom(body)
    if (oa.error) return Response.json({ error: oa.error }, { status: 400 })
    if (oa.cfg && !oa.cfg.client_secret) return Response.json({ error: 'OAuth needs a client secret.' }, { status: 400 })
    const oauthEnc = oa.cfg ? encrypt(JSON.stringify(oa.cfg)) : null
    const rows = await sql`
      INSERT INTO mcp_connections (label, endpoint_url, transport, token_enc, description, policy_state, oauth_enc)
      VALUES (${label}, ${endpoint_url}, ${transport || 'http'}, ${tokenEnc}, ${description || null}, 'pending', ${oauthEnc})
      RETURNING id`
    return Response.json({ ok: true, id: (rows[0] as { id: string })?.id })
  }

  // -- UPDATE ----------------------------------------------------
  if (action === 'update') {
    const { id, label, endpoint_url, transport, token, description, enabled } = body
    if (!id) return Response.json({ error: 'id required' }, { status: 400 })
    const prevRows = await sql`SELECT endpoint_url FROM mcp_connections WHERE id=${id}`
    const prevEndpoint = (prevRows[0] as { endpoint_url?: string } | undefined)?.endpoint_url
    // OAuth: a new config replaces the old (a blank secret keeps the stored one); auth_type 'none'|'bearer' clears it.
    const oa = oauthFrom(body)
    if (oa.error) return Response.json({ error: oa.error }, { status: 400 })
    if (oa.cfg) {
      const cur = await sql`SELECT oauth_enc FROM mcp_connections WHERE id=${id}`
      const enc = (cur[0] as { oauth_enc?: string | null } | undefined)?.oauth_enc
      const prev = enc ? JSON.parse(decrypt(enc)) : {}
      const merged = { ...oa.cfg, client_secret: oa.cfg.client_secret || prev.client_secret || '' }
      if (!merged.client_secret) return Response.json({ error: 'OAuth needs a client secret.' }, { status: 400 })
      await sql`UPDATE mcp_connections SET oauth_enc=${encrypt(JSON.stringify(merged))} WHERE id=${id}`
    } else if (body.auth_type === 'none' || body.auth_type === 'bearer') {
      await sql`UPDATE mcp_connections SET oauth_enc=NULL WHERE id=${id}`
      if (body.auth_type === 'none') await sql`UPDATE mcp_connections SET token_enc=NULL WHERE id=${id}`
    }
    // Only re-encrypt the token if a new one was supplied (empty = leave as-is).
    if (token) {
      await sql`UPDATE mcp_connections SET token_enc=${encrypt(token)} WHERE id=${id}`
    }
    // Fields not sent keep their current value: a partial update (e.g. a new label only) must neither
    // fail on NOT NULL columns nor silently disable the connection.
    const curRows = await sql`SELECT label, endpoint_url, transport, description, enabled FROM mcp_connections WHERE id=${id}`
    const cur = curRows[0] as { label: string; endpoint_url: string; transport: string; description: string | null; enabled: number } | undefined
    if (!cur) return Response.json({ error: 'Not found' }, { status: 404 })
    const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k)
    await sql`
      UPDATE mcp_connections SET
        label=${has('label') ? label : cur.label}, endpoint_url=${has('endpoint_url') && endpoint_url ? endpoint_url : cur.endpoint_url},
        transport=${has('transport') ? (transport || 'http') : cur.transport},
        description=${has('description') ? (description || null) : cur.description},
        enabled=${has('enabled') ? (enabled ? 1 : 0) : cur.enabled},
        updated_at=${new Date().toISOString()}
      WHERE id=${id}`
    // Endpoint/token changes must not reuse an old session; a new endpoint is a new server, so its
    // tool list is re-baselined as 'pending' (nothing callable until an admin reviews it).
    const { resetMcpSession } = await import('@/lib/mcp-gateway'); resetMcpSession(id)
    if (endpoint_url && prevEndpoint && endpoint_url !== prevEndpoint) {
      await sql`UPDATE mcp_connections SET tools_fingerprint=NULL, tools_snapshot=NULL, tool_policy=NULL, drift_detail=NULL, policy_state='pending' WHERE id=${id}`
    }
    return Response.json({ ok: true })
  }

  // -- DELETE ----------------------------------------------------
  if (action === 'delete') {
    const { id } = body
    if (!id) return Response.json({ error: 'id required' }, { status: 400 })
    // Managed connections own a sidecar container — tear it down first (best-effort:
    // a manager that's down or a container already gone shouldn't block removing the row).
    const rows = await sql`SELECT sidecar_name, managed FROM mcp_connections WHERE id=${id}`
    const row = rows[0] as { sidecar_name: string | null; managed: number } | undefined
    if (row?.managed && row.sidecar_name) {
      try { await removeSidecar(row.sidecar_name, { purge: true }) } catch { /* best-effort cleanup */ }
    }
    await sql`DELETE FROM mcp_connections WHERE id=${id}`
    const { resetMcpSession } = await import('@/lib/mcp-gateway'); resetMcpSession(id)
    return Response.json({ ok: true })
  }

  return Response.json({ error: 'Unknown action' }, { status: 400 })
}

/** Usernames and passwords pasted from a terminal or a document often carry a trailing newline or spaces.
 *  Surrounding whitespace is removed from login fields (never characters inside the value). */
function trimCredentials(v: Record<string, string>): Record<string, string> {
  for (const k of Object.keys(v)) if (/(PASSWORD|USERNAME|_USER|SECRET|APIKEY|_KEY|_URL)$/.test(k) && typeof v[k] === 'string') v[k] = v[k].replace(/^\s+|\s+$/g, '')
  return v
}
