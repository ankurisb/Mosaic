import { getSession } from '@/lib/auth'
import { log, newRequestId } from '@/lib/logger'
import { audit, AUDIT } from '@/lib/audit'
import { getDb } from '@/lib/db'
import { encrypt, decrypt } from '@/lib/encrypt'
import { syncToSuperset } from '@/lib/superset-sync'
import { Pool } from 'pg'
import { invalidateSchema, refreshSchemaInBackground } from '@/lib/tools'
import { syncDatasourceMap } from '@/lib/cube-sync'
import { buildMssqlConfig } from '@/lib/mssql-config'
export const runtime = 'nodejs'

export async function GET() {
  const session = await getSession()
  if (!session) return Response.json({ error: 'Not signed in' }, { status: 401 })
  const sql = getDb()
  const rows = await sql`SELECT id,label,dialect,environment,host,port,database_name,username,schema_name,ssl_mode,pool_min,pool_max,connect_timeout_ms,query_timeout_ms,read_only,mcp_endpoint,managed,full_text_search,fts_airbyte_conn_id,description,auth_mode,tenant_id,warehouse,role,http_path,limits_json,created_at FROM db_connections ORDER BY created_at ASC`
  return Response.json({ connections: rows })
}

export async function POST(req: Request) {
  const requestId = req.headers.get('x-request-id') || newRequestId()
  const reqLog = log.child({ requestId, service: 'connections' })
  const session = await getSession()
  if (!session || session.role !== 'admin') return Response.json({ error: 'Admin only' }, { status: 403 })
  const sql = getDb()
  const body = await req.json()
  const { action } = body

  // -- FABRIC / AZURE SQL (Entra service principal) setup checks (lib/fabric-check). Read-only: a token request,
  // metadata/permission queries and one Fabric REST list. Works on form values before saving, or on a saved
  // connection (blank fields keep the stored values; the secret never leaves the server).
  if (action === 'fabric-check') {
    const { id, values } = body as { id?: string; values?: Record<string, unknown> }
    const v: Record<string, string> = {}
    if (id) {
      const rows = await sql`SELECT host, port, database_name, username, password_enc, tenant_id, auth_mode, label FROM db_connections WHERE id=${id}`
      const row = rows[0] as Record<string, unknown> | undefined
      if (!row) return Response.json({ error: 'Connection not found' }, { status: 404 })
      if (row.auth_mode !== 'entra_sp') return Response.json({ error: 'Not an Entra service-principal connection' }, { status: 400 })
      Object.assign(v, { host: String(row.host || ''), port: String(row.port || ''), database_name: String(row.database_name || ''), username: String(row.username || ''), tenant_id: String(row.tenant_id || ''), label: String(row.label || '') })
      try { v.password = row.password_enc ? decrypt(String(row.password_enc)) : '' } catch { v.password = '' }
    }
    for (const k of ['host', 'port', 'database_name', 'username', 'password', 'tenant_id', 'label']) {
      const x = values?.[k]; if (x != null && String(x).trim() !== '') v[k] = String(x).trim()
    }
    const host = (v.host || '').replace(/^tcp:/i, '').replace(/,\d+$/, '')
    if (host) {
      const { assertUrlSafe } = await import('@/lib/ssrf-guard')
      const safe = await assertUrlSafe(`https://${host}/`, 'lan')
      if (!safe.ok) return Response.json({ error: safe.reason || 'address not allowed' }, { status: 400 })
    }
    const { runFabricChecks, defaultFabricDeps, fabricReportMarkdown } = await import('@/lib/fabric-check')
    const result = await runFabricChecks({ host, port: Number(v.port) || 1433, database: v.database_name || '', tenantId: v.tenant_id || '', clientId: v.username || '', clientSecret: v.password || '' }, await defaultFabricDeps())
    audit(req, { id: session.id, email: session.email, role: session.role }, 'DB_SETUP_CHECK', `connection:${id || 'new-fabric'}`, result.ok ? 'success' : 'failure', { kind: result.kind, steps: result.steps.map(s => `${s.id}:${s.status}`) })
    return Response.json({ ok: true, result, report_md: fabricReportMarkdown(result, v.label || host) })
  }

  if (action === 'create' || action === 'update') {
    const { id, label, dialect, environment, host, port, database_name, username, password, connection_string, schema_name, ssl_mode, ssl_ca, pool_min, pool_max, connect_timeout_ms, query_timeout_ms, read_only, mcp_endpoint, mcp_token, auth_mode, tenant_id, warehouse, role, http_path, key_passphrase } = body
    // Per-connection limit overrides (lib/source-limits): only known keys, clamped; undefined = leave as is.
    const { cleanConnLimits } = await import('@/lib/source-limits')
    const limitsJson = body.limits === undefined ? undefined : (() => { const c = cleanConnLimits(body.limits); return c ? JSON.stringify(c) : null })()
    const passwordEnc = password ? encrypt(password) : null
    const connStrEnc = connection_string ? encrypt(connection_string) : null
    const mcpTokenEnc = mcp_token ? encrypt(mcp_token) : null
    const keyPassEnc = key_passphrase ? encrypt(key_passphrase) : null
    if (action === 'create') {
      const rows = await sql`
        INSERT INTO db_connections(label,dialect,environment,host,port,database_name,username,password_enc,connection_string,schema_name,ssl_mode,ssl_ca,pool_min,pool_max,connect_timeout_ms,query_timeout_ms,read_only,mcp_endpoint,mcp_token,auth_mode,tenant_id,warehouse,role,http_path,key_passphrase_enc)
        VALUES(${label},${dialect||'postgres'},${environment||'development'},${host||null},${port||5432},${database_name||null},${username||null},${passwordEnc},${connStrEnc},${schema_name||'public'},${ssl_mode||'prefer'},${ssl_ca||null},${pool_min||1},${pool_max||5},${connect_timeout_ms||5000},${query_timeout_ms||30000},${read_only||false},${mcp_endpoint||null},${mcpTokenEnc},${auth_mode||'sql'},${tenant_id||null},${warehouse||null},${role||null},${http_path||null},${keyPassEnc})
        RETURNING id`
      syncToSuperset({
        id: (rows[0] as { id: string }).id,
        label,
        dialect: dialect || 'postgres',
        host: host || undefined,
        port: port ? Number(port) : undefined,
        database_name: database_name || undefined,
        username: username || undefined,
        password: password || undefined,
        connection_string: connection_string || undefined,
        ssl_mode: ssl_mode || undefined,
        schema_name: schema_name || undefined,
      }).then(r => {
        if (!r.ok) log.warn({ service: 'connections', connId: (rows[0] as { id: string }).id }, `[connections] Superset sync did not complete: ${r.reason}`)
      }).catch(() => {})
      refreshSchemaInBackground((rows[0] as { id: string }).id)
      syncDatasourceMap().catch(() => {})   // Phase 6: keep Cube's datasource map current
      const newId = (rows[0] as { id: string }).id
      if (limitsJson !== undefined) await sql`UPDATE db_connections SET limits_json = ${limitsJson} WHERE id = ${newId}`
      audit(req, { id: session.id, email: session.email, role: session.role }, AUDIT.CONNECTION_CREATE, `connection:${newId}`, 'success', { label, dialect, environment, host, database_name })
      return Response.json({ id: newId })
    } else {
      await sql`
        UPDATE db_connections SET
          label              = ${label},
          dialect            = ${dialect},
          environment        = ${environment},
          host               = ${host || null},
          port               = ${port || 5432},
          database_name      = ${database_name || null},
          username           = ${username || null},
          password_enc       = COALESCE(${passwordEnc},  password_enc),
          connection_string  = COALESCE(${connStrEnc},   connection_string),
          mcp_token          = COALESCE(${mcpTokenEnc},  mcp_token),
          schema_name        = ${schema_name || 'public'},
          ssl_mode           = ${ssl_mode || 'prefer'},
          ssl_ca             = ${ssl_ca || null},
          pool_min           = ${pool_min || 1},
          pool_max           = ${pool_max || 5},
          connect_timeout_ms = ${connect_timeout_ms || 5000},
          query_timeout_ms   = ${query_timeout_ms || 30000},
          read_only          = ${read_only || false},
          mcp_endpoint       = ${mcp_endpoint || null},
          auth_mode          = ${auth_mode || 'sql'},
          tenant_id          = COALESCE(${tenant_id || null}, tenant_id),
          warehouse          = COALESCE(${warehouse || null}, warehouse),
          role               = COALESCE(${role || null}, role),
          http_path          = COALESCE(${http_path || null}, http_path),
          key_passphrase_enc = COALESCE(${keyPassEnc}, key_passphrase_enc)
        WHERE id = ${id}`
      if (limitsJson !== undefined) await sql`UPDATE db_connections SET limits_json = ${limitsJson} WHERE id = ${id}`
      invalidateSchema(id)
      refreshSchemaInBackground(id)
      syncDatasourceMap().catch(() => {})   // Phase 6: keep Cube's datasource map current
      audit(req, { id: session.id, email: session.email, role: session.role }, AUDIT.CONNECTION_UPDATE, `connection:${id}`, 'success', { label, dialect, ...(limitsJson !== undefined ? { limits: limitsJson } : {}) })
      return Response.json({ ok: true })
    }
  }

  if (action === 'delete') {
    const { id: delId, label: delLabel } = body
    await sql`DELETE FROM db_connections WHERE id=${delId}`
    await invalidateSchema(delId)
    syncDatasourceMap().catch(() => {})   // Phase 6: drop the deleted source from Cube's map
    audit(req, { id: session.id, email: session.email, role: session.role }, AUDIT.CONNECTION_DELETE, `connection:${delId}`, 'success', { label: delLabel })
    return Response.json({ ok: true })
  }

  if (action === 'refresh_schema') {
    if (!body.id) return Response.json({ error: 'id required' }, { status: 400 })
    await invalidateSchema(body.id)
    refreshSchemaInBackground(body.id)
    return Response.json({ ok: true })
  }

  if (action === 'test') {
    const rows = await sql`SELECT * FROM db_connections WHERE id=${body.id}`
    if (!rows.length) return Response.json({ ok: false, message: 'Connection not found' })
    const conn = rows[0] as Record<string, unknown>
    const dialect = (conn.dialect as string) || 'postgres'
    const start = Date.now()

    try {
      if (dialect === 'postgres' || dialect === 'redshift') {
        const connStr = conn.connection_string
          ? decrypt(conn.connection_string as string)
          : `postgresql://${conn.username}:${decrypt((conn.password_enc as string)||'')}@${conn.host}:${conn.port}/${conn.database_name}`
        const ssl = (conn.ssl_mode as string) === 'disable' ? false
          : (conn.ssl_mode as string) === 'verify-full' ? { rejectUnauthorized: true, ca: (conn.ssl_ca as string)||undefined }
          : { rejectUnauthorized: false }
        const pool = new Pool({ connectionString: connStr, max: 1, connectionTimeoutMillis: 5000, ssl })
        const client = await pool.connect()
        const result = await client.query('SELECT version()')
        client.release(); await pool.end()
        return Response.json({ ok: true, latencyMs: Date.now()-start, detail: (result.rows[0].version as string).split(' ').slice(0,2).join(' ') })
      }

      if (dialect === 'mysql') {
        const mysql = await import('mysql2/promise')
        const connStr = conn.connection_string
          ? decrypt(conn.connection_string as string)
          : `mysql://${conn.username}:${decrypt((conn.password_enc as string)||'')}@${conn.host}:${conn.port}/${conn.database_name}`
        const connection = await mysql.createConnection(connStr)
        const [rows2] = await connection.execute('SELECT VERSION() as v')
        await connection.end()
        const ver = (rows2 as Array<{v:string}>)[0]?.v || 'MySQL'
        return Response.json({ ok: true, latencyMs: Date.now()-start, detail: `MySQL ${ver}` })
      }

      if (dialect === 'mssql') {
        const mssql = await import('mssql')
        // Own pool per test (mssql.connect() hands back the shared global pool, whatever config is passed).
        const pool = await new mssql.ConnectionPool(conn.connection_string ? decrypt(conn.connection_string as string) : buildMssqlConfig(conn) as any).connect()
        let result
        try { result = await pool.request().query('SELECT @@VERSION as v') } finally { await pool.close().catch(() => {}) }
        const ver = ((result.recordset[0] as {v:string})?.v || 'SQL Server').split('\n')[0].slice(0,40)
        return Response.json({ ok: true, latencyMs: Date.now()-start, detail: ver })
      }

      if (dialect === 'sqlite') {
        const Database = (await import('better-sqlite3')).default
        const dbPath = (conn.connection_string ? decrypt(conn.connection_string as string) : conn.database_name) as string
        if (dbPath === '__sandbox__') {
          const db2 = new Database(':memory:')
          const row = db2.prepare('SELECT sqlite_version() as v').get() as {v:string}
          db2.close()
          return Response.json({ ok: true, latencyMs: Date.now()-start, detail: 'SQLite ' + row.v + ' (sandbox)' })
        }
        const db2 = new Database(dbPath, { readonly: true })
        const row = db2.prepare('SELECT sqlite_version() as v').get() as {v:string}
        db2.close()
        return Response.json({ ok: true, latencyMs: Date.now()-start, detail: 'SQLite ' + row.v })
      }

      if (dialect === 'mongodb') {
        const { MongoClient } = await import('mongodb')
        const connStr = conn.connection_string
          ? decrypt(conn.connection_string as string)
          : `mongodb://${conn.username}:${decrypt((conn.password_enc as string)||'')}@${conn.host}:${conn.port}/${conn.database_name}`
        const client = new MongoClient(connStr, { serverSelectionTimeoutMS: 5000 })
        await client.connect()
        const info = await client.db('admin').command({ serverStatus: 1, repl: 0, metrics: 0, locks: 0 }).catch(() =>
          client.db('admin').command({ buildInfo: 1 })
        )
        await client.close()
        return Response.json({ ok: true, latencyMs: Date.now()-start, detail: `MongoDB ${info.version || ''}` })
      }

      if (dialect === 'clickhouse') {
        const protocol = (conn.ssl_mode as string) === 'disable' ? 'http' : 'https'
        const base = conn.connection_string ? decrypt(conn.connection_string as string) : `${protocol}://${conn.host}:${conn.port || 8123}`
        const url = new URL('/', base)
        url.searchParams.set('query', 'SELECT version() as version')
        url.searchParams.set('default_format', 'JSONEachRow')
        const headers: Record<string,string> = {}
        if (conn.username) headers['Authorization'] = 'Basic ' + Buffer.from(`${conn.username}:${decrypt(conn.password_enc as string||'')}`).toString('base64')
        const res = await fetch(url.toString(), { headers, signal: AbortSignal.timeout(5000) })
        if (!res.ok) throw new Error(`ClickHouse HTTP ${res.status}: ${(await res.text()).slice(0,100)}`)
        const text = await res.text()
        const row = JSON.parse(text.trim().split('\n')[0] || '{}')
        return Response.json({ ok: true, latencyMs: Date.now()-start, detail: `ClickHouse ${row.version || ''}` })
      }

      if (dialect === 'influxdb') {
        const protocol = (conn.ssl_mode as string) === 'disable' ? 'http' : 'https'
        const base = conn.connection_string ? decrypt(conn.connection_string as string) : `${protocol}://${conn.host}:${conn.port || 8086}`
        const token = decrypt(conn.password_enc as string || '')
        const pingUrl = new URL('/ping', base)
        const res = await fetch(pingUrl.toString(), {
          headers: token ? { 'Authorization': `Token ${token}` } : {},
          signal: AbortSignal.timeout(5000),
        })
        const version = res.headers.get('x-influxdb-version') || res.headers.get('X-Influxdb-Version') || 'unknown'
        if (res.status === 204 || res.ok) return Response.json({ ok: true, latencyMs: Date.now()-start, detail: `InfluxDB ${version}` })
        throw new Error(`InfluxDB ping returned ${res.status}`)
      }

      if (dialect === 'elasticsearch') {
        const protocol = (conn.ssl_mode as string) === 'disable' ? 'http' : 'https'
        const base = conn.connection_string ? decrypt(conn.connection_string as string) : `${protocol}://${conn.host}:${conn.port || 9200}`
        const headers: Record<string,string> = { 'Accept': 'application/json' }
        if (conn.username === '__apikey__') {
          headers['Authorization'] = `ApiKey ${decrypt((conn.password_enc as string) || '')}`
        } else if (conn.username) {
          headers['Authorization'] = 'Basic ' + Buffer.from(`${conn.username}:${decrypt((conn.password_enc as string) || '')}`).toString('base64')
        }
        const res = await fetch(`${base}/`, { headers, signal: AbortSignal.timeout(5000) })
        if (!res.ok) throw new Error(`Elasticsearch HTTP ${res.status}: ${(await res.text()).slice(0,100)}`)
        const info = await res.json()
        const version = info.version?.number || 'unknown'
        const cluster = info.cluster_name || ''
        return Response.json({ ok: true, latencyMs: Date.now()-start, detail: `Elasticsearch ${version} — cluster: ${cluster}` })
      }

      if (dialect === 'bigquery') {
        const { bigQueryQuery } = await import('@/lib/bigquery')
        await bigQueryQuery(conn, 'SELECT 1 AS ok', 1)
        const proj = String(conn.database_name || '')
        return Response.json({ ok: true, latencyMs: Date.now()-start, detail: `BigQuery${proj ? ` — project ${proj}` : ''}` })
      }

      if (dialect === 'snowflake') {
        const { snowflakeQuery } = await import('@/lib/snowflake')
        const { rows } = await snowflakeQuery(conn, 'SELECT CURRENT_VERSION() AS v', 1)
        const v = (rows[0] as Record<string, unknown>)?.V ?? (rows[0] as Record<string, unknown>)?.v ?? ''
        return Response.json({ ok: true, latencyMs: Date.now()-start, detail: `Snowflake ${v}` })
      }

      if (dialect === 'databricks') {
        const { databricksQuery } = await import('@/lib/databricks')
        await databricksQuery(conn, 'SELECT current_version() AS v', 1)
        return Response.json({ ok: true, latencyMs: Date.now()-start, detail: 'Databricks SQL' })
      }

      return Response.json({ ok: false, message: `Unknown dialect: ${dialect}` })
    } catch (e) {
      return Response.json({ ok: false, message: (e instanceof Error ? e.message : 'Connection failed') })
    }
  }

  return Response.json({ error: 'Unknown action' }, { status: 400 })
}
