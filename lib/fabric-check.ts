// lib/fabric-check.ts — setup checks for a Microsoft Fabric (or Azure SQL / Synapse) connection signed in with a
// Microsoft Entra service principal. Run from the database form before saving (or on a saved connection).
// Read-only: one token request, read-only SQL (metadata and permission views) and one Fabric REST list call.
//
//   address        the host is a Fabric SQL endpoint (*.datawarehouse.fabric.microsoft.com), Azure SQL or Synapse
//   network        DNS resolves and TCP 1433 answers (outbound firewall / proxy)
//   sign_in        Entra issues a token for the client ID + secret in the tenant (AADSTS codes turned into causes)
//   database       Fabric accepts the token for the lakehouse / warehouse named (workspace access, tenant setting,
//                  capacity paused, wrong item name)
//   tables         tables and views visible through the SQL endpoint (0 → wrong item or metadata not synced yet)
//   read_only      the principal's database permissions (Viewer reads only; Contributor or above can write)
//   workspaces     which Fabric workspaces the principal can see (least privilege)
//   response_time  a COUNT on the largest table
import dns from 'node:dns/promises'
import net from 'node:net'

export interface FabricStep { id: string; title: string; status: 'pass' | 'warn' | 'fail' | 'skip'; detail: string; fix?: string }
export interface FabricCheckResult { ok: boolean; at: string; kind: FabricKind; steps: FabricStep[]; tables?: string[]; workspaces?: string[] }
export type FabricKind = 'fabric' | 'azure_sql' | 'synapse' | 'other'
export interface FabricInput { host: string; port?: number; database: string; tenantId: string; clientId: string; clientSecret: string }
type Row = Record<string, unknown>
export interface FabricDeps {
  resolve: (host: string) => Promise<string[]>
  tcp: (host: string, port: number, ms: number) => Promise<number>          // resolves with ms, rejects on failure
  token: (tenantId: string, clientId: string, secret: string, scope: string) => Promise<{ ok: true; token: string } | { ok: false; status: number; body: string }>
  sql: (input: FabricInput, query: string) => Promise<Row[]>                  // throws the driver error
  rest?: (token: string, path: string) => Promise<{ status: number; body: string }>
  now?: () => number
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function fabricKind(host: string): FabricKind {
  const h = host.toLowerCase().trim()
  if (/\.datawarehouse\.fabric\.microsoft\.com$/.test(h) || /\.pbidedicated\.windows\.net$/.test(h)) return 'fabric'
  if (/\.sql\.azuresynapse\.net$/.test(h)) return 'synapse'
  if (/\.database\.windows\.net$/.test(h)) return 'azure_sql'
  return 'other'
}

/** Entra token-endpoint errors (AADSTS codes) → what is wrong and how to fix it. */
export function explainAadsts(body: string): { cause: string; fix: string } {
  const code = (body.match(/AADSTS(\d+)/) || [])[1] || ''
  const map: Record<string, [string, string]> = {
    '7000215': ['The client secret is wrong.', 'Paste the secret Value (not the Secret ID) from Entra → App registrations → the app → Certificates & secrets, or create a new one.'],
    '7000222': ['The client secret has expired.', 'Create a new client secret for the app in Entra and paste its Value here.'],
    '700016': ['No app with this client ID exists in this tenant.', 'Check the Application (client) ID, and that the Tenant ID is the directory the app was registered in.'],
    '700038': ['The client ID is not a valid application ID.', 'Copy the Application (client) ID from the app\'s Overview page in Entra.'],
    '90002': ['The tenant was not found.', 'Check the Directory (tenant) ID on the app\'s Overview page in Entra.'],
    '900023': ['The tenant ID is not valid.', 'Use the Directory (tenant) ID (a GUID) from the app\'s Overview page.'],
    '7000112': ['The app is disabled in this tenant.', 'Re-enable the app\'s enterprise application in Entra (Properties → Enabled for users to sign in).'],
    '53003': ['A Conditional Access policy blocked the sign-in.', 'Ask your Entra admin to exclude this service principal from the policy or allow Mosaic\'s outbound address.'],
    '700024': ['The client assertion is not valid (clock or certificate).', 'Check the Mosaic server clock (NTP) and the app credential.'],
  }
  const hit = map[code]
  if (hit) return { cause: `${hit[0]} (AADSTS${code})`, fix: hit[1] }
  const desc = (body.match(/"error_description"\s*:\s*"([^"]{0,240})/) || [])[1]
  return { cause: code ? `Entra refused the sign-in (AADSTS${code})${desc ? `: ${desc}` : ''}` : `Entra refused the sign-in${desc ? `: ${desc}` : ''}`, fix: 'Check the client ID, client secret and tenant ID against the app registration in Entra.' }
}

/** SQL / driver errors from a Fabric SQL endpoint → cause and fix. */
export function explainSqlError(e: unknown, input: Pick<FabricInput, 'database'>, kind: FabricKind): { cause: string; fix: string } {
  const err = e as { code?: string; number?: number; message?: string; originalError?: { message?: string } }
  const msg = [err?.message, err?.originalError?.message].filter(Boolean).join(' ').slice(0, 600)
  const m = msg.toLowerCase()
  const item = kind === 'fabric' ? 'lakehouse or warehouse' : 'database'
  if (/aadsts\d+/i.test(msg)) return explainAadsts(msg)
  // Fabric's gateway answers for ANY <tenant>-<workspace> host name and drops the connection when the
  // workspace part is unknown, so a mistyped connection string is the usual cause, not TLS inspection.
  if (/socket hang up|econnreset/.test(m)) return { cause: 'The SQL endpoint closed the connection before sign-in finished.', fix: kind === 'fabric' ? 'Most often the SQL connection string is wrong (the workspace part after the dash): copy it again from the item → Settings → SQL analytics endpoint. If it is right, check that nothing between Mosaic and Azure inspects or rewrites TLS on port 1433.' : 'Check that nothing between Mosaic and Azure inspects or rewrites TLS on port 1433 (proxy or firewall TLS inspection).' }
  if (/etimeout|timeout|failed to connect/.test(m) && !/login/.test(m)) return { cause: 'No answer from the SQL endpoint in time.', fix: 'Allow outbound TCP 1433 from the Mosaic server to *.datawarehouse.fabric.microsoft.com (and *.database.windows.net), or raise the connect timeout.' }
  if (/capacity/.test(m) && /(paused|suspend|not active|inactive|deactivat|expired)/.test(m)) return { cause: 'The Fabric capacity behind this workspace is paused, suspended or its trial has ended.', fix: 'Resume the capacity (Azure portal → Fabric capacity → Resume) or assign the workspace to an active capacity.' }
  if (/(too many requests|throttl|capacity limit|\b430\b|exceeded the .*limit)/.test(m)) return { cause: 'Fabric is throttling this capacity (too many requests or capacity limits reached).', fix: 'Try again shortly; reduce parallel queries, or move to a larger capacity. Trial capacities throttle early.' }
  if (/cannot open database|database .* (does not exist|not found)|invalid object name/.test(m)) return { cause: `The ${item} "${input.database}" was not found on this endpoint.`, fix: `Check the ${item} name as shown in the workspace (spelling; case does not matter), and that the SQL connection string belongs to the same workspace.` }
  if (/login failed|token-identified principal|not authorized|permission/.test(m)) return {
    cause: kind === 'fabric'
      ? 'Fabric accepted the sign-in but refused access for this app.'
      : 'The server refused the login for this app.',
    fix: kind === 'fabric'
      ? 'Add the app to the workspace (Manage access → Viewer), and check the tenant setting "Service principals can call Fabric public APIs" is enabled for it (Fabric admin portal → Tenant settings → Developer settings).'
      : 'Create a contained user for the app in the database (CREATE USER [app name] FROM EXTERNAL PROVIDER) and grant db_datareader.',
  }
  return { cause: msg ? msg.slice(0, 300) : 'Unknown error from the SQL endpoint.', fix: 'Check the host, database name and the app\'s access to the workspace.' }
}

const WRITE_PERMS = /^(INSERT|UPDATE|DELETE|ALTER|CREATE TABLE|CREATE VIEW|CREATE SCHEMA|CONTROL|ALTER ANY SCHEMA|EXECUTE)$/i

export async function runFabricChecks(input: FabricInput, deps: FabricDeps): Promise<FabricCheckResult> {
  const steps: FabricStep[] = []
  const now = deps.now || Date.now
  const host = String(input.host || '').trim().replace(/^tcp:/i, '').replace(/,\d+$/, '')
  const port = Number(input.port) || 1433
  const kind = fabricKind(host)
  const out: FabricCheckResult = { ok: false, at: new Date(now()).toISOString(), kind, steps }
  const add = (s: FabricStep) => { steps.push(s); return s }
  const finish = () => { out.ok = !steps.some(s => s.status === 'fail'); return out }

  // address
  if (!host) { add({ id: 'address', title: 'Address', status: 'fail', detail: 'No host entered.', fix: 'Paste the SQL connection string from the lakehouse or warehouse settings (SQL analytics endpoint).' }); return finish() }
  // The Fabric web portal (app.fabric.microsoft.com, or a browser link to the item) is the most common
  // wrong paste: it is not a SQL endpoint and only times out on 1433, which reads like a firewall problem.
  if (/(^|\.)(app\.)?(fabric|powerbi)\.(microsoft\.com|com)$/i.test(host) && !/\.datawarehouse\./i.test(host) || /^https?:\/\//i.test(String(input.host || '').trim())) {
    add({ id: 'address', title: 'Address', status: 'fail', detail: `${host} is the Fabric web address, not the SQL endpoint.`, fix: 'Open the lakehouse or warehouse → Settings → SQL analytics endpoint → copy the SQL connection string (it ends in .datawarehouse.fabric.microsoft.com).' })
    return finish()
  }
  if (!input.database) add({ id: 'address', title: 'Address', status: 'fail', detail: 'No lakehouse or warehouse name entered.', fix: 'Enter the item name exactly as shown in the workspace (e.g. lh_gold).' })
  else add({ id: 'address', title: 'Address', status: kind === 'other' ? 'warn' : 'pass',
    detail: kind === 'fabric' ? `Fabric SQL endpoint ${host}, item "${input.database}".` : kind === 'other' ? `${host} is not a Fabric, Azure SQL or Synapse address; continuing as SQL Server with Entra sign-in.` : `${kind === 'synapse' ? 'Azure Synapse' : 'Azure SQL'} ${host}, database "${input.database}".`,
    fix: kind === 'other' ? 'Fabric hosts end in .datawarehouse.fabric.microsoft.com (copy the SQL connection string from the item settings).' : undefined })
  if (!GUID.test(input.tenantId || '') || !GUID.test(input.clientId || '')) add({ id: 'ids', title: 'Tenant and client ID', status: 'fail', detail: `${!GUID.test(input.tenantId || '') ? 'Tenant ID' : 'Client ID'} is not a GUID.`, fix: 'Copy both from the app registration\'s Overview page in Entra.' })
  if (!input.clientSecret) add({ id: 'secret', title: 'Client secret', status: 'fail', detail: 'No client secret entered.', fix: 'Paste the secret Value from the app\'s Certificates & secrets page.' })
  if (steps.some(s => s.status === 'fail')) return finish()

  // network
  try {
    const addrs = await deps.resolve(host)
    const ms = await deps.tcp(host, port, 10000)
    add({ id: 'network', title: 'Network', status: 'pass', detail: `${host} → ${addrs.slice(0, 2).join(', ')}; port ${port} answered in ${ms} ms.` })
  } catch (e) {
    const code = (e as { code?: string })?.code || ''
    add({ id: 'network', title: 'Network', status: 'fail', detail: code === 'ENOTFOUND' ? `${host} does not resolve.` : `No TCP answer on port ${port} (${code || (e as Error)?.message || 'error'}).`,
      fix: code === 'ENOTFOUND' ? 'Check the host (copy the SQL connection string again) and the Mosaic server\'s DNS.' : `Allow outbound TCP ${port} from the Mosaic server to *.datawarehouse.fabric.microsoft.com.` })
    return finish()
  }

  // sign_in (token for the SQL endpoint)
  const tok = await deps.token(input.tenantId, input.clientId, input.clientSecret, 'https://database.windows.net/.default').catch(e => ({ ok: false as const, status: 0, body: String((e as Error)?.message || e) }))
  if (tok.ok === false) { const x = explainAadsts(tok.body); add({ id: 'sign_in', title: 'Sign-in (Entra)', status: 'fail', detail: tok.status ? x.cause : `Could not reach login.microsoftonline.com: ${x.cause}`, fix: tok.status ? x.fix : 'Allow outbound HTTPS to login.microsoftonline.com from the Mosaic server.' }); return finish() }
  add({ id: 'sign_in', title: 'Sign-in (Entra)', status: 'pass', detail: `Token issued for app ${input.clientId} in tenant ${input.tenantId}.` })

  // database
  let who: Row = {}
  const t0 = now()
  try { who = (await deps.sql(input, 'SELECT DB_NAME() AS db, SUSER_SNAME() AS principal, CAST(SERVERPROPERTY(\'Edition\') AS nvarchar(128)) AS edition, @@VERSION AS version'))[0] || {} }
  catch (e) { const x = explainSqlError(e, input, kind); add({ id: 'database', title: kind === 'fabric' ? 'Lakehouse / warehouse access' : 'Database access', status: 'fail', detail: x.cause, fix: x.fix }); return finish() }
  const firstMs = now() - t0
  add({ id: 'database', title: kind === 'fabric' ? 'Lakehouse / warehouse access' : 'Database access', status: 'pass', detail: `Connected to "${who.db}" as ${who.principal || 'the app'} (${String(who.edition || who.version || '').split('\n')[0].slice(0, 80)}) in ${firstMs} ms.` })

  // tables
  let tables: Row[] = []
  try { tables = await deps.sql(input, "SELECT TABLE_SCHEMA AS s, TABLE_NAME AS t, TABLE_TYPE AS k FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA NOT IN ('sys','INFORMATION_SCHEMA','queryinsights') ORDER BY TABLE_SCHEMA, TABLE_NAME") }
  catch (e) { const x = explainSqlError(e, input, kind); add({ id: 'tables', title: 'Tables', status: 'fail', detail: x.cause, fix: x.fix }) }
  out.tables = tables.map(r => `${r.s}.${r.t}`)
  if (!steps.some(s => s.id === 'tables')) {
    const schemas = [...new Set(tables.map(r => String(r.s)))]
    add({ id: 'tables', title: 'Tables', status: tables.length ? 'pass' : 'warn',
      detail: tables.length ? `${tables.length} tables/views in ${schemas.length} schema${schemas.length === 1 ? '' : 's'} (${schemas.slice(0, 5).join(', ')}); e.g. ${out.tables.slice(0, 4).join(', ')}.` : 'Connected, but no tables are visible.',
      fix: tables.length ? undefined : 'If this lakehouse has Delta tables, the SQL analytics endpoint may not have synced yet (open the SQL analytics endpoint in Fabric to trigger a refresh), or the name points to an empty item.' })
  }

  // read_only (effective database permissions)
  try {
    const perms = (await deps.sql(input, 'SELECT permission_name AS p FROM fn_my_permissions(NULL, \'DATABASE\')')).map(r => String(r.p))
    const writes = perms.filter(p => WRITE_PERMS.test(p))
    add({ id: 'read_only', title: 'Read-only access', status: writes.length ? 'warn' : 'pass',
      detail: writes.length ? `The app can also change data: ${writes.slice(0, 6).join(', ')}. Mosaic only reads, but the app does not need these.` : `The app can read (${perms.filter(p => /SELECT|CONNECT/i.test(p)).join(', ') || 'SELECT'}) and has no write permissions.`,
      fix: writes.length ? 'Give the app the Viewer role on the workspace instead of Contributor, Member or Admin.' : undefined })
  } catch { add({ id: 'read_only', title: 'Read-only access', status: 'skip', detail: 'Could not read the app\'s permissions on this endpoint.' }) }

  // workspaces (Fabric REST, least privilege)
  if (kind === 'fabric' && deps.rest) {
    const t2 = await deps.token(input.tenantId, input.clientId, input.clientSecret, 'https://api.fabric.microsoft.com/.default').catch(() => null)
    if (t2 && t2.ok) {
      const r = await deps.rest(t2.token, '/v1/workspaces').catch(e => ({ status: 0, body: String((e as Error)?.message || e) }))
      if (r.status === 200) {
        let names: string[] = []
        try { names = ((JSON.parse(r.body).value || []) as Array<{ displayName?: string }>).map(w => String(w.displayName || '')).filter(Boolean) } catch { /* ignore */ }
        out.workspaces = names
        add({ id: 'workspaces', title: 'Workspaces the app can see', status: names.length > 5 ? 'warn' : 'pass',
          detail: `${names.length}: ${names.slice(0, 8).join(', ')}${names.length > 8 ? ', …' : ''}.`,
          fix: names.length > 5 ? 'Give the app access only to the workspaces Mosaic should read.' : undefined })
      } else add({ id: 'workspaces', title: 'Workspaces the app can see', status: 'skip', detail: r.status === 401 || r.status === 403 ? 'Fabric REST refused the listing (the tenant setting may limit service principals to SQL only); SQL access is unaffected.' : `Fabric REST answered ${r.status || 'nothing'}.` })
    } else add({ id: 'workspaces', title: 'Workspaces the app can see', status: 'skip', detail: 'No token for the Fabric REST API; SQL access is unaffected.' })
  }

  // response_time: count on the first table (cheap on Fabric: metadata-backed)
  if (tables.length) {
    const first = tables.find(r => String(r.k).toUpperCase().includes('TABLE')) || tables[0]
    const q = `SELECT COUNT_BIG(*) AS n FROM [${String(first.s).replace(/]/g, ']]')}].[${String(first.t).replace(/]/g, ']]')}]`
    const t3 = now()
    try { const n = (await deps.sql(input, q))[0]?.n; const ms = now() - t3
      add({ id: 'response_time', title: 'Response time', status: ms > 15000 ? 'warn' : 'pass', detail: `Counted ${String(n)} rows in ${first.s}.${first.t} in ${(ms / 1000).toFixed(1)} s.`, fix: ms > 15000 ? 'The capacity is slow or throttled; answers will take longer. Check the capacity\'s utilisation in the Fabric Capacity Metrics app.' : undefined })
    } catch (e) { const x = explainSqlError(e, input, kind); add({ id: 'response_time', title: 'Response time', status: 'warn', detail: x.cause, fix: x.fix }) }
  }
  return finish()
}

/** Default dependencies: real DNS, TCP, Entra token endpoint, mssql and Fabric REST. */
export async function defaultFabricDeps(): Promise<FabricDeps> {
  const { buildMssqlConfig } = await import('./mssql-config')
  const { encrypt } = await import('./encrypt')
  const sqlMod = (await import('mssql')).default
  return {
    resolve: async h => (await dns.lookup(h, { all: true })).map(a => a.address),
    tcp: (h, p, ms) => new Promise((res, rej) => { const t = Date.now(); const s = net.connect(p, h); s.setTimeout(ms); s.on('connect', () => { s.destroy(); res(Date.now() - t) }); s.on('timeout', () => { s.destroy(); rej(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })) }); s.on('error', rej) }),
    token: async (tenant, client, secret, scope) => {
      const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', client_id: client, client_secret: secret, scope }), signal: AbortSignal.timeout(15000) })
      const body = await r.text()
      if (r.ok) { try { return { ok: true as const, token: String(JSON.parse(body).access_token) } } catch { /* fall through */ } }
      return { ok: false as const, status: r.status, body }
    },
    sql: async (inp, query) => {
      const cfg = buildMssqlConfig({ host: inp.host, port: inp.port || 1433, database_name: inp.database, username: inp.clientId, password_enc: encrypt(inp.clientSecret), auth_mode: 'entra_sp', tenant_id: inp.tenantId, connect_timeout_ms: 15000, query_timeout_ms: 60000 })
      const pool = await new sqlMod.ConnectionPool(cfg as never).connect()
      try { return (await pool.request().query(query)).recordset as Row[] } finally { await pool.close().catch(() => {}) }
    },
    rest: async (token, path) => { const r = await fetch(`https://api.fabric.microsoft.com${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) }); return { status: r.status, body: await r.text() } },
  }
}

export function fabricReportMarkdown(r: FabricCheckResult, label: string): string {
  const icon = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' } as const
  return [`# Fabric connection check: ${label}`, '', `Checked ${r.at} · result **${r.ok ? 'ready' : 'not ready'}**`, '', '| Check | Result | Detail | Fix |', '|---|---|---|---|',
    ...r.steps.map(s => `| ${s.title} | ${icon[s.status]} | ${s.detail.replace(/\|/g, '/')} | ${(s.fix || '').replace(/\|/g, '/')} |`), '', '_No credentials are included in this record._'].join('\n')
}
