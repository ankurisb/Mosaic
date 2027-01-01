import { getDb, isPostgres } from './db'
import bcrypt from 'bcryptjs'
import { log } from './logger'
import { encrypt } from './encrypt'

let done = false

export async function setupDatabase() {
  if (done) return

  // Call getDb() first — this sets _driver correctly based on DATABASE_URL
  const sql = getDb()

  // On Postgres/Neon (Vercel staging), use the dedicated Postgres schema setup
  if (isPostgres()) {
    const { setupDatabasePostgres } = await import('./setup-pg')
    await setupDatabasePostgres()
    done = true
    return
  }

  const pg = isPostgres()

  // -- Core auth tables ------------------------------------------
  await sql`CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    email         TEXT UNIQUE NOT NULL,
    name          TEXT NOT NULL DEFAULT '',
    password_hash TEXT,
    role          TEXT NOT NULL DEFAULT 'user',
    banned        INTEGER DEFAULT 0,
    sso_provider  TEXT,
    sso_sub       TEXT,
    created_at    TEXT DEFAULT (datetime('now'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS sso_config (
    id          TEXT PRIMARY KEY DEFAULT 'default',
    provider    TEXT NOT NULL,
    client_id   TEXT NOT NULL,
    client_secret TEXT NOT NULL,
    tenant_id   TEXT,
    enabled     INTEGER DEFAULT 1,
    created_at  TEXT DEFAULT (datetime('now'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS smtp_config (
    id           TEXT PRIMARY KEY DEFAULT 'default',
    host         TEXT NOT NULL,
    port         INTEGER NOT NULL DEFAULT 587,
    username     TEXT,
    password_enc TEXT,
    from_address TEXT NOT NULL,
    from_name    TEXT NOT NULL DEFAULT 'Mosaic',
    enabled      INTEGER DEFAULT 1,
    created_at   TEXT DEFAULT (datetime('now'))
  )`

  // Migrations: add SSO columns to existing users table
  // SQLite doesn't support IF NOT EXISTS on ALTER TABLE — use .catch() to ignore "duplicate column" errors
  await sql`ALTER TABLE users ADD COLUMN sso_provider TEXT`.catch((e: unknown) => {
    if (!String(e).includes('duplicate column')) throw e
  })
  await sql`ALTER TABLE users ADD COLUMN sso_sub TEXT`.catch((e: unknown) => {
    if (!String(e).includes('duplicate column')) throw e
  })
  await sql`ALTER TABLE users ADD COLUMN invite_sent_at TEXT`.catch((e: unknown) => {
    if (!String(e).includes('duplicate column')) throw e
  })
  await sql`ALTER TABLE users ADD COLUMN last_login_at TEXT`.catch((e: unknown) => {
    if (!String(e).includes('duplicate column')) throw e
  })


  await sql`CREATE TABLE IF NOT EXISTS conversations (
    id         TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title      TEXT NOT NULL DEFAULT 'New conversation',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS messages (
    id              TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role            TEXT NOT NULL,
    content         TEXT NOT NULL DEFAULT '',
    tool_calls      TEXT,
    rca_block       TEXT,
    created_at      TEXT DEFAULT (datetime('now'))
  )`
  await sql`ALTER TABLE messages ADD COLUMN tool_calls TEXT`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })
  await sql`ALTER TABLE messages ADD COLUMN rca_block  TEXT`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })

  // Chat folders — per-user grouping of conversations in the sidebar.
  await sql`CREATE TABLE IF NOT EXISTS chat_folders (
    id         TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL DEFAULT 'New folder',
    position   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  )`
  await sql`ALTER TABLE conversations ADD COLUMN folder_id TEXT`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })

  // -- Database connections --------------------------------------
  await sql`CREATE TABLE IF NOT EXISTS db_connections (
    id                  TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    label               TEXT NOT NULL,
    dialect             TEXT NOT NULL DEFAULT 'postgres',
    environment         TEXT NOT NULL DEFAULT 'development',
    host                TEXT,
    port                INTEGER DEFAULT 5432,
    database_name       TEXT,
    username            TEXT,
    password_enc        TEXT,
    connection_string   TEXT,
    schema_name         TEXT DEFAULT 'public',
    ssl_mode            TEXT DEFAULT 'prefer',
    ssl_ca              TEXT,
    pool_min            INTEGER DEFAULT 1,
    pool_max            INTEGER DEFAULT 5,
    connect_timeout_ms  INTEGER DEFAULT 5000,
    query_timeout_ms    INTEGER DEFAULT 30000,
    read_only           INTEGER DEFAULT 0,
    mcp_endpoint        TEXT,
    mcp_token           TEXT,
    created_at          TEXT DEFAULT (datetime('now'))
  )`
  await sql`ALTER TABLE db_connections ADD COLUMN mcp_endpoint TEXT`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })
  await sql`ALTER TABLE db_connections ADD COLUMN mcp_token           TEXT`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })
  await sql`ALTER TABLE db_connections ADD COLUMN full_text_search    INTEGER DEFAULT 0`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })
  await sql`ALTER TABLE db_connections ADD COLUMN fts_airbyte_conn_id TEXT`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })
  await sql`ALTER TABLE db_connections ADD COLUMN description         TEXT`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })

  // -- Auto-register internal Elasticsearch (Mosaic Search Index) --------
  // If ELASTICSEARCH_INTERNAL_URL is set (Docker Compose deployment),
  // upsert a db_connections row for it. Idempotent — safe on every boot.
  // The connection is marked with label 'Mosaic Search Index' and is
  // never shown in the admin delete flow (managed = 1).
  await sql`ALTER TABLE db_connections ADD COLUMN managed INTEGER DEFAULT 0`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })
  // auth_mode + tenant_id (Entra ID service-principal auth for the SQL Server
  // family) are added by migrations/030_mssql_entra_auth.sql so existing installs
  // get them too — the authoritative mechanism for schema changes on live DBs.
  const esUrl = process.env.ELASTICSEARCH_INTERNAL_URL
  if (esUrl) {
    const existing = await sql`SELECT id FROM db_connections WHERE managed = 1 AND dialect = 'elasticsearch' LIMIT 1`
    if (!existing.length) {
      await sql`
        INSERT INTO db_connections
          (label, dialect, environment, host, port, database_name, ssl_mode, read_only, managed, description)
        VALUES
          ('Mosaic Search Index', 'elasticsearch', 'production',
           'elasticsearch', 9200, '_all', 'disable', 1, 1,
           'Internal full-text search index. Fed by Airbyte syncs from connected data sources. Use for searching technician notes, fault descriptions, and shift narratives.')
      `
    } else {
      // Update host/port in case the URL changed
      await sql`
        UPDATE db_connections
        SET host = 'elasticsearch', port = 9200, description = 'Internal full-text search index. Fed by Airbyte syncs from connected data sources. Use for searching technician notes, fault descriptions, and shift narratives.'
        WHERE managed = 1 AND dialect = 'elasticsearch'
      `
    }
  }

  // -- API services + connections --------------------------------
  await sql`CREATE TABLE IF NOT EXISTS api_services (
    id                  TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    label               TEXT NOT NULL,
    base_url            TEXT NOT NULL,
    environment         TEXT NOT NULL DEFAULT 'production',
    auth_type           TEXT NOT NULL DEFAULT 'bearer',
    auth_config         TEXT NOT NULL DEFAULT '{}',
    default_headers     TEXT DEFAULT '{}',
    api_version         TEXT,
    version_header      TEXT,
    rate_limit_rpm      INT,
    connect_timeout_ms  INTEGER DEFAULT 5000,
    request_timeout_ms  INTEGER DEFAULT 30000,
    retry_count         INTEGER DEFAULT 3,
    created_at          TEXT DEFAULT (datetime('now'))
  )`
  await sql`ALTER TABLE api_services ADD COLUMN auth_status     TEXT DEFAULT 'unknown'`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })
  await sql`ALTER TABLE api_services ADD COLUMN last_auth_error TEXT`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })
  await sql`ALTER TABLE api_services ADD COLUMN last_auth_check INTEGER`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })
  // Lifecycle: 'published' (live, usable by chat) or 'draft' (saved mid-build, hidden from chat).
  // Existing rows default to 'published' so nothing changes on upgrade.
  await sql`ALTER TABLE api_services ADD COLUMN status TEXT DEFAULT 'published'`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })
  // Cached operation discovery for list_operations (B-lazy write-through). JSON:
  // { source, at, collections:[{path,label}] }. Populated the first time
  // list_operations discovers a service's real endpoints, and on build; read
  // back so later sessions get the endpoint list without re-fetching the spec.
  await sql`ALTER TABLE api_services ADD COLUMN operations_json TEXT`.catch((e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e })

  await sql`CREATE TABLE IF NOT EXISTS api_connections (
    id                      TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    service_id              TEXT NOT NULL REFERENCES api_services(id) ON DELETE CASCADE,
    label                   TEXT NOT NULL,
    description             TEXT,
    base_path               TEXT,
    pagination_style        TEXT DEFAULT 'none',
    pagination_limit_param  TEXT DEFAULT 'limit',
    pagination_cursor_param TEXT DEFAULT 'cursor',
    pagination_data_path    TEXT,
    auth_override           INTEGER DEFAULT 0,
    auth_config             TEXT,
    created_at              TEXT DEFAULT (datetime('now'))
  )`

  // -- Usage events ----------------------------------------------
  await sql`CREATE TABLE IF NOT EXISTS usage_events (
    id              TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    user_id         TEXT NOT NULL,
    user_email      TEXT,
    type            TEXT NOT NULL,
    model           TEXT,
    input_tokens    INTEGER DEFAULT 0,
    output_tokens   INTEGER DEFAULT 0,
    cache_read_tokens  INTEGER DEFAULT 0,
    cache_write_tokens INTEGER DEFAULT 0,
    cost_usd        NUMERIC(10,6) DEFAULT 0,
    latency_ms      INT,
    conversation_id TEXT,
    tool_calls_count INTEGER DEFAULT 0,
    tool_types      TEXT,
    source_types    TEXT,
    created_at      TEXT DEFAULT (datetime('now'))
  )`

  // Backfill new columns on existing databases (safe — all nullable)
  await sql`ALTER TABLE usage_events ADD COLUMN conversation_id  TEXT`.catch((e: unknown) => { if (!String(e).includes('duplicate column')) throw e })
  await sql`ALTER TABLE usage_events ADD COLUMN tool_calls_count INTEGER DEFAULT 0`.catch((e: unknown) => { if (!String(e).includes('duplicate column')) throw e })
  await sql`ALTER TABLE usage_events ADD COLUMN tool_types       TEXT`.catch((e: unknown) => { if (!String(e).includes('duplicate column')) throw e })
  await sql`ALTER TABLE usage_events ADD COLUMN source_types     TEXT`.catch((e: unknown) => { if (!String(e).includes('duplicate column')) throw e })
  await sql`ALTER TABLE usage_events ADD COLUMN latency_ms       INT`.catch((e: unknown) => { if (!String(e).includes('duplicate column')) throw e })
  await sql`ALTER TABLE usage_events ADD COLUMN cache_read_tokens  INTEGER DEFAULT 0`.catch((e: unknown) => { if (!String(e).includes('duplicate column')) throw e })
  await sql`ALTER TABLE usage_events ADD COLUMN cache_write_tokens INTEGER DEFAULT 0`.catch((e: unknown) => { if (!String(e).includes('duplicate column')) throw e })

  // -- File server connections -----------------------------------
  await sql`CREATE TABLE IF NOT EXISTS file_servers (
    id                    TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    label                 TEXT NOT NULL,
    transport             TEXT NOT NULL DEFAULT 'smb',
    environment           TEXT NOT NULL DEFAULT 'production',
    host                  TEXT,
    port                  INT,
    share_path            TEXT,
    sub_path              TEXT,
    username              TEXT,
    password_enc          TEXT,
    ssh_key_enc           TEXT,
    bucket                TEXT,
    endpoint_url          TEXT,
    access_key_id         TEXT,
    secret_key_enc        TEXT,
    tenant_id             TEXT,
    client_id             TEXT,
    file_types            TEXT NOT NULL DEFAULT 'csv,xlsx,xls,pdf,txt,md,xml,json,docx,pptx',
    poll_interval_sec     INTEGER NOT NULL DEFAULT 60,
    max_files             INTEGER NOT NULL DEFAULT 20,
    max_rows              INTEGER NOT NULL DEFAULT 100000,
    filename_date_pattern TEXT,
    ts_strategy           TEXT NOT NULL DEFAULT 'auto',
    created_at            TEXT DEFAULT (datetime('now'))
  )`

  // Migration: add SharePoint columns to file_servers
  await sql`ALTER TABLE file_servers ADD COLUMN tenant_id TEXT`.catch(() => {})
  await sql`ALTER TABLE file_servers ADD COLUMN client_id TEXT`.catch(() => {})

  // -- MCP connections -------------------------------------------
  // First-class Model Context Protocol data sources. Each points at an MCP
  // server (JSON-RPC over HTTP/SSE) that can expose arbitrary tools — used for
  // bespoke/custom integrations that don't fit the native DB/API/file types.
  await sql`CREATE TABLE IF NOT EXISTS mcp_connections (
    id            TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    label         TEXT NOT NULL,
    endpoint_url  TEXT NOT NULL,
    transport     TEXT NOT NULL DEFAULT 'http',
    token_enc     TEXT,
    description   TEXT,
    enabled       INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT DEFAULT (datetime('now')),
    updated_at    TEXT DEFAULT (datetime('now'))
  )`
  // Managed MCP connections: Mosaic provisions the sidecar container (via the mcp-manager) from a
  // catalog descriptor, so it also owns the backend credentials (encrypted) needed to (re)create it.
  const mcpCol = (e: unknown) => { if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e }
  await sql`ALTER TABLE mcp_connections ADD COLUMN managed      INTEGER DEFAULT 0`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN catalog_id   TEXT`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN sidecar_name TEXT`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN env_enc      TEXT`.catch(mcpCol)
  // MCP gateway (v1.6.138): per-tool policy, tool-list snapshot/fingerprint, drift, limits.
  await sql`ALTER TABLE mcp_connections ADD COLUMN tool_policy       TEXT`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN tools_snapshot    TEXT`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN tools_fingerprint TEXT`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN tools_checked_at  TEXT`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN policy_state      TEXT`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN drift_detail      TEXT`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN protocol_version  TEXT`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN max_calls_per_min INTEGER`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN max_concurrency   INTEGER`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN call_timeout_ms   INTEGER`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN asset_map         TEXT`.catch(mcpCol)
  await sql`ALTER TABLE mcp_connections ADD COLUMN oauth_enc         TEXT`.catch(mcpCol)

  // -- Analytics dashboards --------------------------------------
  await sql`CREATE TABLE IF NOT EXISTS dashboards (
    id          TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    owner_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    is_public   INTEGER NOT NULL DEFAULT 0,
    refresh_sec INTEGER NOT NULL DEFAULT 300,
    created_at  TEXT DEFAULT (datetime('now')),
    updated_at  TEXT DEFAULT (datetime('now'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS dashboard_panels (
    id           TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
    title        TEXT NOT NULL,
    subtitle     TEXT NOT NULL DEFAULT '',
    source_type  TEXT NOT NULL DEFAULT 'database',
    source_id    TEXT NOT NULL,
    query        TEXT NOT NULL DEFAULT '',
    chart_type   TEXT NOT NULL DEFAULT 'bar',
    chart_config TEXT NOT NULL DEFAULT '{}',
    refresh_sec  INT,
    col          INTEGER NOT NULL DEFAULT 0,
    row          INTEGER NOT NULL DEFAULT 0,
    w            INTEGER NOT NULL DEFAULT 2,
    h            INTEGER NOT NULL DEFAULT 1,
    sort_order   INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT DEFAULT (datetime('now'))
  )`

  await sql`CREATE INDEX IF NOT EXISTS idx_dashboards_owner ON dashboards(owner_id, updated_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_panels_dashboard ON dashboard_panels(dashboard_id, sort_order)`.catch(() => {})
  await sql`ALTER TABLE dashboards ADD COLUMN superset_embed_uuid TEXT`.catch(() => {})

  // Persist what Mosaic knows about a dashboard it BUILT in Superset from a query
  // (the query is authored here but otherwise only lives in Superset's virtual
  // dataset). Lets Mosaic show "dashboards I created" with their SQL, and re-open
  // / re-run them without spelunking Superset. Nullable — only set for the
  // build-in-Superset flow; embed-only and native dashboards leave them empty.
  await sql`ALTER TABLE dashboards ADD COLUMN source_kind TEXT`.catch(() => {})          // 'superset_query' | null
  await sql`ALTER TABLE dashboards ADD COLUMN source_sql TEXT`.catch(() => {})           // the authored SQL
  await sql`ALTER TABLE dashboards ADD COLUMN source_connection TEXT`.catch(() => {})    // connection label the SQL ran against
  await sql`ALTER TABLE dashboards ADD COLUMN source_chart_spec TEXT`.catch(() => {})    // JSON chart spec (vizType, dimension, metric…)
  await sql`ALTER TABLE dashboards ADD COLUMN superset_dashboard_id INTEGER`.catch(() => {})
  await sql`ALTER TABLE dashboards ADD COLUMN superset_chart_id INTEGER`.catch(() => {})
  await sql`ALTER TABLE dashboards ADD COLUMN superset_dataset_id INTEGER`.catch(() => {})

  // Per-chart records for dashboards Mosaic built in Superset. A dashboard can hold
  // MANY charts, each from its own query — this is the one-row-per-(dashboard,chart)
  // store. The dashboards.* superset_* columns above hold the FIRST chart for back-
  // compat; new charts (including the first, going forward) also land here.
  await sql`CREATE TABLE IF NOT EXISTS dashboard_charts (
    id                    TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    dashboard_id          TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
    chart_name            TEXT NOT NULL DEFAULT '',
    source_sql            TEXT NOT NULL DEFAULT '',
    source_connection     TEXT NOT NULL DEFAULT '',
    source_chart_spec     TEXT NOT NULL DEFAULT '{}',
    superset_chart_id     INTEGER,
    superset_dataset_id   INTEGER,
    created_at            TEXT DEFAULT (datetime('now'))
  )`

  // Single source of truth for user-authored queries (Query Builder). Dashboards
  // and rules/alerts reference a saved query by id instead of carrying their own SQL.
  await sql`CREATE TABLE IF NOT EXISTS saved_queries (
    id                TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    owner_id          TEXT REFERENCES users(id) ON DELETE CASCADE,
    name              TEXT NOT NULL,
    description       TEXT NOT NULL DEFAULT '',
    connection_id     TEXT,
    connection_label  TEXT NOT NULL DEFAULT '',
    connection_type   TEXT NOT NULL DEFAULT 'db',
    query             TEXT NOT NULL DEFAULT '',
    created_at        TEXT DEFAULT (datetime('now')),
    updated_at        TEXT DEFAULT (datetime('now'))
  )`

  // -- Notification recipient groups ----------------------------
  await sql`CREATE TABLE IF NOT EXISTS notification_groups (
    id          TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    members     TEXT NOT NULL DEFAULT '[]',
    created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at  TEXT DEFAULT (datetime('now'))
  )`

  // -- Rule groups -----------------------------------------------
  await sql`CREATE TABLE IF NOT EXISTS rule_groups (
    id               TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    name             TEXT NOT NULL,
    description      TEXT NOT NULL DEFAULT '',
    active           INTEGER NOT NULL DEFAULT true,
    logic            TEXT NOT NULL DEFAULT 'OR',
    trigger          TEXT NOT NULL DEFAULT '{}',
    conditions       TEXT NOT NULL DEFAULT '[]',
    controls         TEXT NOT NULL DEFAULT '{}',
    actions          TEXT NOT NULL DEFAULT '[]',
    recipients       TEXT NOT NULL DEFAULT '[]',
    message_template TEXT NOT NULL DEFAULT '',
    last_fired_at    TEXT,
    fire_count_today INTEGER NOT NULL DEFAULT 0,
    created_by       TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at       TEXT DEFAULT (datetime('now')),
    updated_at       TEXT DEFAULT (datetime('now'))
  )`

  await sql`CREATE INDEX IF NOT EXISTS idx_rule_groups_active ON rule_groups(active, updated_at DESC)`.catch(() => {})
  await sql`ALTER TABLE rule_groups ADD COLUMN email_channel_id TEXT`.catch(() => {})
  await sql`ALTER TABLE rule_groups ADD COLUMN sms_channel_id   TEXT`.catch(() => {})

  // -- Integration channels --------------------------------------
  await sql`CREATE TABLE IF NOT EXISTS integration_channels (
    id         TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    name       TEXT NOT NULL,
    type       TEXT NOT NULL,   -- 'slack' | 'teams' | 'email' | 'webhook'
    config     TEXT NOT NULL DEFAULT '{}',
    active     INTEGER NOT NULL DEFAULT true,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT DEFAULT (datetime('now'))
  )`

  // -- Integration rules -----------------------------------------
  await sql`CREATE TABLE IF NOT EXISTS integration_rules (
    id               TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    name             TEXT NOT NULL,
    active           INTEGER NOT NULL DEFAULT true,
    trigger_type     TEXT NOT NULL,   -- 'threshold' | 'schedule' | 'rca_complete'
    source_type      TEXT NOT NULL,   -- 'dashboard_panel' | 'query' | 'rca'
    source_id        TEXT,
    query            TEXT,
    condition        TEXT NOT NULL DEFAULT '{}',
    channel_id       TEXT NOT NULL REFERENCES integration_channels(id) ON DELETE CASCADE,
    message_template TEXT NOT NULL DEFAULT '',
    last_run_at      TEXT,
    next_run_at      TEXT,
    created_by       TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at       TEXT DEFAULT (datetime('now'))
  )`

  // -- Integration run log ---------------------------------------
  await sql`CREATE TABLE IF NOT EXISTS integration_runs (
    id              TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    rule_id         TEXT NOT NULL,
    triggered_at    TEXT DEFAULT (datetime('now')),
    status          TEXT NOT NULL,   -- 'sent' | 'skipped' | 'error'
    value_snapshot  TEXT,
    message_sent    TEXT,
    error           TEXT,
    latency_ms      INT
  )`

  await sql`CREATE INDEX IF NOT EXISTS idx_rules_next_run   ON integration_rules(next_run_at) WHERE active = 1`.catch(() => {})
  // Step 3a: an alert may reference a saved query (settings-first over inline SQL).
  await sql`ALTER TABLE integration_rules ADD COLUMN saved_query_id TEXT`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_runs_rule        ON integration_runs(rule_id, triggered_at DESC)`.catch(() => {})

  // Migration: drop FK on integration_runs.rule_id so rule_groups can also log runs
  // SQLite requires table recreation to change constraints -- done via better-sqlite3 sync API
  {
    const { getDbDriver } = await import('./db')
    if (getDbDriver() === 'sqlite') {
      try {
        const Database = require('better-sqlite3') as typeof import('better-sqlite3')
        const dbUrl = (process.env.DATABASE_URL || '').replace(/^sqlite:\/\//, '').replace(/^sqlite:/, '')
        if (dbUrl) {
          const rawDb = new Database(dbUrl)
          const hasFk = rawDb.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='integration_runs'").get() as { sql: string } | undefined
          if (hasFk?.sql?.includes('REFERENCES integration_rules')) {
            rawDb.pragma('foreign_keys = OFF')
            rawDb.exec('ALTER TABLE integration_runs RENAME TO _integration_runs_old')
            rawDb.exec('CREATE TABLE integration_runs (id TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))), rule_id TEXT NOT NULL, triggered_at TEXT DEFAULT (datetime(\'now\')), status TEXT NOT NULL, value_snapshot TEXT, message_sent TEXT, error TEXT, latency_ms INT)')
            rawDb.exec('INSERT INTO integration_runs SELECT * FROM _integration_runs_old')
            rawDb.exec('DROP TABLE _integration_runs_old')
            rawDb.pragma('foreign_keys = ON')
            rawDb.close()
            log.info({ service: 'setup' }, 'integration_runs FK migration complete')
          } else { rawDb.close() }
        }
      } catch (e) { log.warn({ service: 'setup', err: (e as Error).message }, 'integration_runs migration skipped') }
    }
  }

  // -- RCA workflow templates ------------------------------------
  await sql`CREATE TABLE IF NOT EXISTS rca_workflows (
    id            TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    name          TEXT NOT NULL,
    description   TEXT NOT NULL DEFAULT '',
    problem_type  TEXT NOT NULL DEFAULT 'quality_defect',
    active        INTEGER NOT NULL DEFAULT true,
    color         TEXT NOT NULL DEFAULT '#2563eb',
    keywords      TEXT NOT NULL DEFAULT '[]',
    data_steps    TEXT NOT NULL DEFAULT '[]',
    renderers     TEXT NOT NULL DEFAULT '[]',
    output_config TEXT NOT NULL DEFAULT '{}',
    sort_order    INTEGER NOT NULL DEFAULT 0,
    created_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at    TEXT DEFAULT (datetime('now')),
    updated_at    TEXT DEFAULT (datetime('now'))
  )`

  // Seed 4 default templates on first deploy
  const wfCount = await sql`SELECT COUNT(*) as cnt FROM rca_workflows`
  if (Number((wfCount[0] as { cnt: string })?.cnt || 0) === 0) {
    const defaults = [
      {
        name: 'Quality Defect RCA',
        description: 'Dimensional, visual, or functional rejection -- traces causes through 6M categories.',
        problem_type: 'quality_defect', active: 1, color: '#c0392b', sort_order: 1,
        keywords: ['defect','rejection','out of tolerance','scrap','rework','quality issue','dimensional','fail'],
        data_steps: [
          { n:1, source_type:'database',    source_label:'ClickHouse (defect_log)',     query_hint:"SELECT 6m_category, sub_cause, count(*) FROM defect_log WHERE batch=? GROUP BY 1,2", required:true,  fallback:'skip' },
          { n:2, source_type:'api',         source_label:'SAP QM . inspection_lots',   query_hint:"$filter=Batch eq '{batch}' and Plant eq '{plant}'&$format=json",                     required:true,  fallback:'skip' },
          { n:3, source_type:'api',         source_label:'SAP PM . maintenance_notifs',query_hint:"$filter=Equipment eq '{gauge_id}'&$format=json",                                     required:false, fallback:'skip' },
          { n:4, source_type:'file_server', source_label:'Shift log CSV',              query_hint:'Latest shift report matching date of event',                                         required:false, fallback:'skip' },
          { n:5, source_type:'database',    source_label:"InfluxDB . spindle_temp",    query_hint:"SELECT mean(temp) FROM spindle WHERE time > '{event_time}'-4h",                     required:false, fallback:'skip' },
        ],
        renderers: [
          { type:'pareto',    label:' Pareto',    required:true,  order:1 },
          { type:'fishbone',  label:' Fishbone',  required:true,  order:2 },
          { type:'subcause',  label:' Sub-cause', required:false, order:3 },
          { type:'five_whys', label:' 5 Whys',    required:true,  order:4 },
          { type:'spc',       label:' SPC',       required:false, order:5 },
          { type:'cap',       label:' CAP',       required:true,  order:6 },
        ],
        output_config: { title:'RCA . Quality Defect . {machine} . {date}', export:'word', save_db:true },
      },
      {
        name: 'Machine Downtime RCA',
        description: 'Unplanned stop or breakdown -- reconstructs the event sequence and traces maintenance history.',
        problem_type: 'machine_downtime', active: 1, color: '#c45c1a', sort_order: 2,
        keywords: ['downtime','breakdown','machine stopped','unplanned stop','failure','fault','alarm'],
        data_steps: [
          { n:1, source_type:'database', source_label:'InfluxDB . machine_events',      query_hint:"SELECT * FROM machine_events WHERE machine='{machine}' AND time > '{event_time}'-2h", required:true,  fallback:'warn' },
          { n:2, source_type:'api',      source_label:'SAP PM . maintenance_notifs',    query_hint:"$filter=Equipment eq '{machine_id}' and NotifType eq 'M1'&$top=10&$format=json",    required:true,  fallback:'skip' },
          { n:3, source_type:'api',      source_label:'SAP Equipment . history',        query_hint:"$filter=Equipment eq '{machine_id}'&$orderby=MaintenanceDate desc&$top=5",          required:false, fallback:'skip' },
          { n:4, source_type:'file_server', source_label:'Shift log CSV',              query_hint:'Operator shift log for date of event',                                               required:false, fallback:'skip' },
        ],
        renderers: [
          { type:'timeline',   label:' Timeline',   required:true,  order:1 },
          { type:'fault_tree', label:' Fault tree', required:false, order:2 },
          { type:'five_whys',  label:' 5 Whys',     required:true,  order:3 },
          { type:'cap',        label:' CAP',        required:true,  order:4 },
        ],
        output_config: { title:'RCA . Downtime . {machine} . {date}', export:'word', save_db:true },
      },
      {
        name: 'OEE Drop Analysis',
        description: 'Availability, performance, or quality degradation -- identifies which pillar is driving the loss.',
        problem_type: 'oee_drop', active: 1, color: '#1d4e89', sort_order: 3,
        keywords: ['oee','oee drop','availability','performance loss','throughput','cycle time','overall equipment'],
        data_steps: [
          { n:1, source_type:'database', source_label:'ClickHouse . oee_weekly',      query_hint:'SELECT week, avg(oee_pct), avg(availability), avg(performance), avg(quality) FROM oee_weekly WHERE machine=? ORDER BY week DESC LIMIT 8', required:true,  fallback:'warn' },
          { n:2, source_type:'database', source_label:'ClickHouse . downtime_log',    query_hint:'SELECT reason, sum(duration_min) FROM downtime_log WHERE machine=? AND date >= ? GROUP BY 1 ORDER BY 2 DESC',                             required:true,  fallback:'skip' },
          { n:3, source_type:'api',      source_label:'SAP Production Orders',        query_hint:"$filter=Plant eq '{plant}' and MfgOrderScheduledStartDate ge '{date}'&$format=json",                                                     required:false, fallback:'skip' },
          { n:4, source_type:'database', source_label:'InfluxDB . OEE_hourly',        query_hint:"SELECT mean(oee_pct) FROM oee_hourly WHERE machine='{machine}' AND time > datetime('now')-7d GROUP BY time(1h)",                                    required:false, fallback:'skip' },
        ],
        renderers: [
          { type:'trend',      label:' Trend',      required:true,  order:1 },
          { type:'pareto',     label:' Pareto',     required:true,  order:2 },
          { type:'comparison', label:' Comparison', required:false, order:3 },
          { type:'cap',        label:' CAP',        required:true,  order:4 },
        ],
        output_config: { title:'OEE Analysis . {machine} . {period}', export:'word', save_db:true },
      },
      {
        name: 'Safety Incident RCA',
        description: 'Near-miss, injury, or unsafe condition -- 8D structured investigation with timeline reconstruction.',
        problem_type: 'safety_incident', active: 0, color: '#2d6a4f', sort_order: 4,
        keywords: ['safety','near miss','injury','incident','unsafe','hazard','accident'],
        data_steps: [
          { n:1, source_type:'file_server', source_label:'Incident report PDF/Excel', query_hint:'Latest incident report for the date and area',                                        required:true,  fallback:'warn' },
          { n:2, source_type:'file_server', source_label:'Shift log CSV',             query_hint:'Operator shift log covering the incident window',                                    required:true,  fallback:'skip' },
          { n:3, source_type:'api',         source_label:'SAP PM . notifications',   query_hint:"$filter=MaintenancePlant eq '{plant}' and NotifType eq 'S1'&$format=json",            required:false, fallback:'skip' },
          { n:4, source_type:'database',    source_label:'InfluxDB . machine_events', query_hint:'Machine alarms in the 2 hours before the incident',                                 required:false, fallback:'skip' },
        ],
        renderers: [
          { type:'timeline',  label:' Timeline', required:true,  order:1 },
          { type:'five_whys', label:' 5 Whys',   required:true,  order:2 },
          { type:'8d',        label:' 8D',        required:true,  order:3 },
          { type:'cap',       label:' CAP',       required:true,  order:4 },
        ],
        output_config: { title:'Safety RCA . {location} . {date}', export:'word', save_db:true },
      },
    ]
    for (const wf of defaults) {
      await sql`
        INSERT INTO rca_workflows
          (name, description, problem_type, active, color, keywords,
           data_steps, renderers, output_config, sort_order)
        VALUES
          (${wf.name}, ${wf.description}, ${wf.problem_type}, ${wf.active},
           ${wf.color}, ${JSON.stringify(wf.keywords)}, ${JSON.stringify(wf.data_steps)},
           ${JSON.stringify(wf.renderers)}, ${JSON.stringify(wf.output_config)}, ${wf.sort_order})`
    }
    log.info({ service: 'setup' }, 'RCA workflow templates seeded — 4 defaults')
  }

  // -- Airbyte integration --------------------------------------
  // -- Reports -----------------------------------------------
  await sql`CREATE TABLE IF NOT EXISTS rca_sessions (
    id              TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    workflow_id     TEXT REFERENCES rca_workflows(id) ON DELETE SET NULL,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
    problem         TEXT NOT NULL DEFAULT '',
    renderers_used  TEXT NOT NULL DEFAULT '[]',
    rca_block       TEXT NOT NULL DEFAULT '{}',
    created_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at      TEXT DEFAULT (datetime('now'))
  )`

  await sql`CREATE INDEX IF NOT EXISTS idx_rca_sessions_conv ON rca_sessions(conversation_id, created_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_rca_sessions_wf   ON rca_sessions(workflow_id, created_at DESC)`.catch(() => {})

  // Migration: add last_scheduled_run to report_templates
  await sql`ALTER TABLE report_templates ADD COLUMN last_scheduled_run TEXT`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS report_templates (
    id              TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    name            TEXT NOT NULL,
    description     TEXT DEFAULT '',
    type            TEXT NOT NULL DEFAULT 'operational',
    sections        TEXT NOT NULL DEFAULT '[]',
    schedule        TEXT,
    recipients      TEXT NOT NULL DEFAULT '[]',
    active          INTEGER DEFAULT 1,
    created_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at      TEXT DEFAULT (datetime('now')),
    updated_at      TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS report_instances (
    id              TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    template_id     TEXT REFERENCES report_templates(id) ON DELETE SET NULL,
    name            TEXT NOT NULL,
    type            TEXT NOT NULL DEFAULT 'operational',
    trigger         TEXT NOT NULL DEFAULT 'manual',
    triggered_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
    status          TEXT NOT NULL DEFAULT 'pending',
    pdf_path        TEXT,
    pdf_size        INTEGER,
    page_count      INTEGER,
    error           TEXT,
    generated_at    TEXT DEFAULT (datetime('now')),
    created_at      TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS report_deliveries (
    id              TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    report_id       TEXT NOT NULL REFERENCES report_instances(id) ON DELETE CASCADE,
    recipient       TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'pending',
    sent_at         TEXT,
    error           TEXT,
    created_at      TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})

  // -- Agents: a saved goal + scoped tools + trigger + guardrails, run headless by
  //    lib/agent-runner against the live data layer. See also agent_runs below.
  await sql`CREATE TABLE IF NOT EXISTS agents (
    id              TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    name            TEXT NOT NULL,
    goal            TEXT NOT NULL DEFAULT '',
    tools           TEXT NOT NULL DEFAULT '[]',
    trigger_type    TEXT NOT NULL DEFAULT 'manual',
    schedule        TEXT,
    event_condition TEXT,
    outputs         TEXT NOT NULL DEFAULT '[]',
    guardrails      TEXT NOT NULL DEFAULT '{}',
    status          TEXT NOT NULL DEFAULT 'active',
    sources         TEXT NOT NULL DEFAULT '[]',
    execution       TEXT NOT NULL DEFAULT 'single',
    max_subagents   INTEGER NOT NULL DEFAULT 4,
    last_event_state INTEGER NOT NULL DEFAULT 0,
    last_event_at   TEXT,
    last_scheduled_run TEXT,
    created_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at      TEXT DEFAULT (datetime('now')),
    updated_at      TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})
  // Pin/scope: optional list of data-source ids this agent is limited to. Empty = auto
  // (discover + use any source). ALTER for DBs created before this column existed.
  await sql`ALTER TABLE agents ADD COLUMN sources TEXT NOT NULL DEFAULT '[]'`.catch(() => {})
  // Knowledge evolution: accumulated, human-approved learnings injected into the agent's
  // system prompt each run (known-good queries, resolved mappings, recurring findings).
  await sql`ALTER TABLE agents ADD COLUMN learnings TEXT NOT NULL DEFAULT ''`.catch(() => {})
  // Execution mode: 'single' (one tool loop) or 'orchestrated' (lead → parallel read-only
  // sub-agents → synthesis, sharing the agent's guardrails as the fleet budget).
  await sql`ALTER TABLE agents ADD COLUMN execution TEXT NOT NULL DEFAULT 'single'`.catch(() => {})
  await sql`ALTER TABLE agents ADD COLUMN max_subagents INTEGER NOT NULL DEFAULT 4`.catch(() => {})
  // Event-trigger edge state (Phase C): fire once on false→true, re-arm on false.
  await sql`ALTER TABLE agents ADD COLUMN last_event_state INTEGER NOT NULL DEFAULT 0`.catch(() => {})
  await sql`ALTER TABLE agents ADD COLUMN last_event_at TEXT`.catch(() => {})
  await sql`ALTER TABLE agents ADD COLUMN last_event_seen TEXT`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS agent_runs (
    id              TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    agent_id        TEXT REFERENCES agents(id) ON DELETE CASCADE,
    status          TEXT NOT NULL DEFAULT 'queued',
    trigger_source  TEXT NOT NULL DEFAULT 'manual',
    steps           TEXT NOT NULL DEFAULT '[]',
    input_tokens    INTEGER DEFAULT 0,
    output_tokens   INTEGER DEFAULT 0,
    cost_usd        REAL DEFAULT 0,
    stop_reason     TEXT DEFAULT '',
    result          TEXT DEFAULT '',
    rating          INTEGER DEFAULT 0,
    feedback        TEXT DEFAULT '',
    started_at      TEXT DEFAULT (datetime('now')),
    ended_at        TEXT
  )`.catch(() => {})
  await sql`ALTER TABLE agent_runs ADD COLUMN rating INTEGER DEFAULT 0`.catch(() => {})
  await sql`ALTER TABLE agent_runs ADD COLUMN feedback TEXT DEFAULT ''`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_agent_runs_agent ON agent_runs(agent_id, started_at)`.catch(() => {})

  // -- Agent versions: append-only snapshots of an agent's definition, for audit +
  //    rollback + the human-approved evolution loop. See lib/agent-versions.ts.
  await sql`CREATE TABLE IF NOT EXISTS agent_versions (
    id              TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    agent_id        TEXT REFERENCES agents(id) ON DELETE CASCADE,
    version         INTEGER NOT NULL,
    goal            TEXT NOT NULL DEFAULT '',
    tools           TEXT NOT NULL DEFAULT '[]',
    trigger_type    TEXT NOT NULL DEFAULT 'manual',
    schedule        TEXT,
    event_condition TEXT,
    outputs         TEXT NOT NULL DEFAULT '[]',
    guardrails      TEXT NOT NULL DEFAULT '{}',
    status          TEXT NOT NULL DEFAULT 'active',
    sources         TEXT NOT NULL DEFAULT '[]',
    learnings       TEXT NOT NULL DEFAULT '',
    execution       TEXT NOT NULL DEFAULT 'single',
    max_subagents   INTEGER NOT NULL DEFAULT 4,
    source          TEXT NOT NULL DEFAULT 'human',
    note            TEXT DEFAULT '',
    created_by      TEXT,
    created_at      TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})
  await sql`ALTER TABLE agent_versions ADD COLUMN sources TEXT NOT NULL DEFAULT '[]'`.catch(() => {})
  await sql`ALTER TABLE agent_versions ADD COLUMN learnings TEXT NOT NULL DEFAULT ''`.catch(() => {})
  await sql`ALTER TABLE agent_versions ADD COLUMN execution TEXT NOT NULL DEFAULT 'single'`.catch(() => {})
  await sql`ALTER TABLE agent_versions ADD COLUMN max_subagents INTEGER NOT NULL DEFAULT 4`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_agent_versions ON agent_versions(agent_id, version)`.catch(() => {})

  // -- Agent evals: saved, checkable expectations on a run (Phase D). Scored deterministically
  //    so an agent change / AI-proposed evolution is measured, not accepted on vibes.
  await sql`CREATE TABLE IF NOT EXISTS agent_evals (
    id                TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    agent_id          TEXT REFERENCES agents(id) ON DELETE CASCADE,
    name              TEXT NOT NULL DEFAULT '',
    input             TEXT,
    expected_contains TEXT NOT NULL DEFAULT '[]',
    expect_status     TEXT NOT NULL DEFAULT 'succeeded',
    last_passed       INTEGER,
    last_run_at       TEXT,
    created_by        TEXT,
    created_at        TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_agent_evals_agent ON agent_evals(agent_id)`.catch(() => {})

  // -- Custom tools: admin-authored HTTP tools agents can be given (Phase E). Read-only by
  //    default; every call SSRF-checked at run time (lib/custom-tools).
  await sql`CREATE TABLE IF NOT EXISTS custom_tools (
    id             TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    name           TEXT NOT NULL,
    description    TEXT NOT NULL DEFAULT '',
    method         TEXT NOT NULL DEFAULT 'GET',
    url_template   TEXT NOT NULL DEFAULT '',
    headers        TEXT NOT NULL DEFAULT '{}',
    body_template  TEXT,
    read_only      INTEGER NOT NULL DEFAULT 1,
    input_schema   TEXT NOT NULL DEFAULT '{"type":"object","properties":{}}',
    enabled        INTEGER NOT NULL DEFAULT 1,
    created_by     TEXT,
    created_at     TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_tools_name ON custom_tools(name)`.catch(() => {})
  await sql`ALTER TABLE agents ADD COLUMN custom_tool_ids TEXT NOT NULL DEFAULT '[]'`.catch(() => {})

  // Seed two example agents (idempotent) mirroring the prototype.
  const agentCount = await sql`SELECT COUNT(*) as cnt FROM agents`.catch(() => [{ cnt: 1 }])
  if (Number((agentCount[0] as { cnt: number })?.cnt || 0) === 0) {
    const G = JSON.stringify({ max_steps: 20, max_tool_calls: 40, max_minutes: 10, max_cost_usd: 1.0, no_progress: true, read_only: true, approve_writes: true })
    const seedAgents = [
      { name: 'Downtime RCA', goal: 'When a machine records a downtime event longer than 30 minutes, find the most likely root cause. Pull the machine\'s recent downtime and maintenance history from the database, look for patterns, and write a short root-cause summary with the single most useful next check.', tools: '["check_data_sources","query_database","run_statistical_analysis","deep_diagnose"]', trigger_type: 'manual' },
      { name: 'OEE Watchdog', goal: 'Summarise OEE by line for the most recent shift. Call out any machine whose OEE is below target and give the most likely reason from the production and downtime data. Keep it to a few sentences.', tools: '["check_data_sources","query_database","render_chart"]', trigger_type: 'manual' },
    ]
    for (const a of seedAgents) {
      await sql`INSERT INTO agents (name, goal, tools, trigger_type, guardrails, status)
        VALUES (${a.name}, ${a.goal}, ${a.tools}, ${a.trigger_type}, ${G}, 'active')`.catch(() => {})
    }
  }

  // Migration: earlier seeds shipped without `check_data_sources`, so they could not
  // discover a data source and failed. Add it to untouched seed agents (created_by IS
  // NULL) that query data. Only touches seeds — never user-created/edited agents.
  try {
    const seedRows = await sql`SELECT id, tools FROM agents WHERE created_by IS NULL`.catch(() => [])
    for (const s of seedRows as { id: string; tools: string }[]) {
      let arr: string[]
      try { arr = JSON.parse(s.tools || '[]') } catch { arr = [] }
      if (arr.includes('query_database') && !arr.includes('check_data_sources')) {
        await sql`UPDATE agents SET tools=${JSON.stringify(['check_data_sources', ...arr])} WHERE id=${s.id}`.catch(() => {})
      }
    }
  } catch { /* best-effort */ }

  await sql`CREATE TABLE IF NOT EXISTS kv_settings (
    key        TEXT PRIMARY KEY,
    value_enc  TEXT NOT NULL,
    updated_by TEXT,
    updated_at TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS airbyte_instances (
    id          TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    label       TEXT NOT NULL DEFAULT 'Local Airbyte',
    url         TEXT NOT NULL DEFAULT 'http://localhost:8000',
    username    TEXT NOT NULL DEFAULT 'airbyte',
    password_enc TEXT,
    client_id   TEXT,
    client_secret_enc TEXT,
    workspace_id TEXT,
    active      INTEGER NOT NULL DEFAULT 1,
    last_synced TEXT,
    created_at  TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})

  // -- Prism IoT platform connections ----------------------------
  // Stores credentials for Prism (IoT intelligence platform) instances.
  // username + password are used once to mint a JWT; token + refreshToken
  // are cached and auto-refreshed. token_expiry is unix ms decoded from JWT.
  await sql`CREATE TABLE IF NOT EXISTS prism_instances (
    id               TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    label            TEXT NOT NULL,
    base_url         TEXT NOT NULL,
    ui_url           TEXT,
    environment      TEXT NOT NULL DEFAULT 'production',
    username         TEXT NOT NULL,
    password_enc     TEXT NOT NULL,
    token_enc        TEXT,
    refresh_token_enc TEXT,
    token_expiry     INTEGER,
    active           INTEGER NOT NULL DEFAULT 1,
    created_at       TEXT DEFAULT (datetime('now')),
    updated_at       TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})

  // Migrate existing installations — add ui_url if the column doesn't exist yet
  await sql`ALTER TABLE prism_instances ADD COLUMN ui_url TEXT`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS connection_schemas (
    connection_id TEXT PRIMARY KEY,
    schema_json   TEXT NOT NULL,
    fetched_at    TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})

  // -- Indexes ---------------------------------------------------
  await sql`CREATE INDEX IF NOT EXISTS idx_messages_conv     ON messages(conversation_id, created_at)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_convs_user        ON conversations(user_id, updated_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_usage_user        ON usage_events(user_id, created_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_usage_created     ON usage_events(created_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_rca_wf_type       ON rca_workflows(problem_type, active)`.catch(() => {})

  // ── At-rest encryption migrations ─────────────────────────────────────────
  // Encrypts any plaintext credentials that pre-date the enc2 column additions.
  // All migrations are idempotent: already-encrypted values (enc2:...) are skipped.
  // Uses the same AES-256-GCM encrypt() as the rest of the app.

  // 1. sso_config.client_secret → encrypted in-place
  //    Column rename isn't possible in SQLite, so we add client_secret_enc and
  //    migrate existing rows, then read/write through the new column going forward.
  await sql`ALTER TABLE sso_config ADD COLUMN client_secret_enc TEXT`.catch((e: unknown) => {
    if (!String(e).includes('duplicate column') && !String(e).includes('syntax error')) throw e
  })
  {
    const ssoRows = await sql`SELECT id, client_secret, client_secret_enc FROM sso_config WHERE client_secret IS NOT NULL AND client_secret != ''`
    for (const row of ssoRows as { id: string; client_secret: string; client_secret_enc: string | null }[]) {
      if (row.client_secret_enc && row.client_secret_enc.startsWith('enc2:')) continue  // already encrypted
      if (!row.client_secret) continue
      const enc = encrypt(row.client_secret)
      await sql`UPDATE sso_config SET client_secret_enc = ${enc}, client_secret = '' WHERE id = ${row.id}`
    }
  }

  // 2. db_connections.connection_string — encrypt any plaintext rows
  {
    const connRows = await sql`SELECT id, connection_string FROM db_connections WHERE connection_string IS NOT NULL AND connection_string != ''`
    for (const row of connRows as { id: string; connection_string: string }[]) {
      if (row.connection_string.startsWith('enc2:')) continue  // already encrypted
      const enc = encrypt(row.connection_string)
      await sql`UPDATE db_connections SET connection_string = ${enc} WHERE id = ${row.id}`
    }
  }

  // 3. db_connections.mcp_token — encrypt any plaintext rows
  {
    const tokenRows = await sql`SELECT id, mcp_token FROM db_connections WHERE mcp_token IS NOT NULL AND mcp_token != ''`
    for (const row of tokenRows as { id: string; mcp_token: string }[]) {
      if (row.mcp_token.startsWith('enc2:')) continue  // already encrypted
      const enc = encrypt(row.mcp_token)
      await sql`UPDATE db_connections SET mcp_token = ${enc} WHERE id = ${row.id}`
    }
  }

  // -- Bootstrap admin (legacy env-var path — kept for Docker/CI deployments) ---
  const email    = process.env.ADMIN_EMAIL
  const password = process.env.ADMIN_PASSWORD
  const name     = process.env.ADMIN_NAME || 'Admin'
  if (email && password) {
    const existing = await sql`SELECT id FROM users WHERE email = ${email.toLowerCase()}`
    if (!existing.length) {
      const hash = await bcrypt.hash(password, 12)
      await sql`
        INSERT INTO users(email, name, password_hash, role)
        VALUES(${email.toLowerCase()}, ${name}, ${hash}, 'admin')
        ON CONFLICT(email) DO NOTHING`
      // Mark setup complete so the first-run wizard is skipped
      await sql`INSERT INTO kv_settings (key, value_enc, updated_by)
        VALUES ('SETUP_COMPLETE', 'true', 'env-bootstrap')
        ON CONFLICT(key) DO NOTHING`.catch(() => {})
      log.info({ service: 'setup', email }, 'Admin account created from env vars')
    }
  }

  // -- Superset: set Public role permissions for embedded dashboards ----
  // Built-in scheduler: normally already started at boot (instrumentation-node.ts); idempotent.
  startBuiltInScheduler()

  // Fire-and-forget: never blocks Mosaic startup
  initSupersetPublicRole().catch(() => {})

  // Auto-discover Airbyte workspace ID on first boot (Docker Compose)
  // Runs after DB setup so airbyte_instances table exists.
  // Idempotent — skips if workspace_id already stored or no AIRBYTE_URL set.
  initAirbyteWorkspace().catch(() => {})

  // ── Guardrails ────────────────────────────────────────────────────────────
  // Type 1: AI output rules (system prompt injection)
  await sql`CREATE TABLE IF NOT EXISTS guardrail_ai_rules (
    id          TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    name        TEXT NOT NULL DEFAULT 'Default Policy',
    enabled     INTEGER NOT NULL DEFAULT 1,
    rules_text  TEXT NOT NULL DEFAULT '',
    created_at  TEXT DEFAULT (datetime('now')),
    updated_at  TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})

  // Metrics & definitions layer — customer-defined business terms (how THEY compute
  // OEE, what a 'defect' is, which machines are 'Line A'). Injected into the AI context
  // so every answer uses the plant's own definitions consistently.
  await sql`CREATE TABLE IF NOT EXISTS metric_definitions (
    id          TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    name        TEXT NOT NULL,
    kind        TEXT NOT NULL DEFAULT 'metric',
    definition  TEXT NOT NULL DEFAULT '',
    formula     TEXT,
    applies_to  TEXT,
    enabled     INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT DEFAULT (datetime('now')),
    updated_at  TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})
  await sql`CREATE TABLE IF NOT EXISTS guardrail_data_access (
    id               TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    role             TEXT NOT NULL DEFAULT 'user',
    source_id        TEXT,
    source_type      TEXT NOT NULL DEFAULT 'database',
    allowed_tables   TEXT DEFAULT '[]',
    blocked_columns  TEXT DEFAULT '[]',
    row_filter       TEXT DEFAULT '',
    enabled          INTEGER NOT NULL DEFAULT 1,
    created_at       TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})

  // Type 3: Action controls (read-only, blocked tools, allowed HTTP methods)
  await sql`CREATE TABLE IF NOT EXISTS guardrail_actions (
    id               TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    role             TEXT NOT NULL DEFAULT 'user',
    source_id        TEXT,
    read_only        INTEGER NOT NULL DEFAULT 0,
    blocked_tools    TEXT DEFAULT '[]',
    allowed_methods  TEXT DEFAULT '["GET","POST","PUT","PATCH","DELETE"]',
    enabled          INTEGER NOT NULL DEFAULT 1,
    created_at       TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})

  // Type 4: Usage limits (per-role token/request budgets)
  await sql`CREATE TABLE IF NOT EXISTS guardrail_usage_limits (
    id                    TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    role                  TEXT NOT NULL DEFAULT 'user',
    user_id               TEXT,
    daily_token_limit     INTEGER,
    monthly_token_limit   INTEGER,
    daily_request_limit   INTEGER,
    soft_warn_pct         INTEGER NOT NULL DEFAULT 90,
    enabled               INTEGER NOT NULL DEFAULT 1,
    created_at            TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})

  // Type 5: Content filtering (input topic blocklist/allowlist)
  await sql`CREATE TABLE IF NOT EXISTS guardrail_content (
    id               TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    name             TEXT NOT NULL DEFAULT 'Content Policy',
    enabled          INTEGER NOT NULL DEFAULT 1,
    mode             TEXT NOT NULL DEFAULT 'blocklist',
    patterns         TEXT DEFAULT '[]',
    block_message    TEXT NOT NULL DEFAULT 'This topic is outside the scope of Mosaic.',
    created_at       TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})

  // Type 6: Egress audit log (data leaving the network)
  await sql`CREATE TABLE IF NOT EXISTS egress_events (
    id                   TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    conversation_id      TEXT,
    user_id              TEXT,
    user_email           TEXT,
    timestamp            TEXT DEFAULT (datetime('now')),
    sources_accessed     TEXT DEFAULT '[]',
    web_search_used      INTEGER NOT NULL DEFAULT 0,
    prompt_tokens        INTEGER DEFAULT 0,
    completion_tokens    INTEGER DEFAULT 0,
    model                TEXT,
    data_classifications TEXT DEFAULT '[]',
    message_preview      TEXT
  )`.catch(() => {})

  // Type 7: Human-in-the-loop pending confirmations
  await sql`CREATE TABLE IF NOT EXISTS guardrail_pending_actions (
    id              TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    conversation_id TEXT NOT NULL,
    user_id         TEXT NOT NULL,
    tool_name       TEXT NOT NULL,
    tool_input      TEXT NOT NULL,
    description     TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'pending',
    created_at      TEXT DEFAULT (datetime('now')),
    resolved_at     TEXT
  )`.catch(() => {})

  // Guardrail settings: hitl enabled, injection detection, egress logging
  await sql`CREATE TABLE IF NOT EXISTS guardrail_settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`.catch(() => {})

  // Seed defaults
  await sql`INSERT OR IGNORE INTO guardrail_settings (key, value) VALUES
    ('hitl_enabled', 'false'),
    ('hitl_write_methods', '["POST","PUT","PATCH","DELETE"]'),
    ('egress_logging', 'true'),
    ('injection_defense', 'true'),
    ('global_read_only', 'false')
  `.catch(() => {})

  // ── Data retention settings ────────────────────────────────────────────────
  // Per-dataset retention policies — configurable per deployment tier.
  // All values are in days. 0 = disabled (keep forever). -1 = delete immediately.
  await sql`CREATE TABLE IF NOT EXISTS data_retention_settings (
    dataset       TEXT PRIMARY KEY,
    enabled       INTEGER NOT NULL DEFAULT 1,
    retention_days INTEGER NOT NULL DEFAULT 90,
    last_purge_at TEXT,
    last_purge_count INTEGER NOT NULL DEFAULT 0,
    updated_at    TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})

  // Files produced by the code sandbox (run_code). Bytes on disk; metadata here.
  await sql`CREATE TABLE IF NOT EXISTS generated_files (
    id              TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    conversation_id TEXT,
    user_id         TEXT,
    name            TEXT NOT NULL,
    mime            TEXT NOT NULL DEFAULT 'application/octet-stream',
    size            INTEGER NOT NULL DEFAULT 0,
    path            TEXT NOT NULL,
    created_at      TEXT DEFAULT (datetime('now')),
    expires_at      TEXT
  )`.catch(() => {})
  // kind: 'attachment' for a file the user attached in chat (kept with the conversation so later turns can
  // re-open it); null for files Mosaic produced. note: short description shown to the model on later turns.
  await sql`ALTER TABLE report_deliveries ADD COLUMN detail TEXT`.catch(() => {})
  await sql`ALTER TABLE generated_files ADD COLUMN kind TEXT`.catch(() => {})
  await sql`ALTER TABLE generated_files ADD COLUMN note TEXT`.catch(() => {})

  // NCR / 8D drafts (quality-report skill). Content is the structured input + computed facts;
  // status draft → approved | rejected by a person. Used for recurrence checks across reports.
  await sql`CREATE TABLE IF NOT EXISTS quality_reports (
    id              TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    ref             TEXT NOT NULL,
    report_type     TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'draft',
    title           TEXT NOT NULL,
    part_number     TEXT,
    characteristic  TEXT,
    ncr_id          TEXT,
    content         TEXT NOT NULL,
    file_id         TEXT,
    conversation_id TEXT,
    created_by      TEXT,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    approved_by     TEXT,
    approved_at     TEXT
  )`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_quality_reports_part ON quality_reports(part_number, created_at)`.catch(() => {})

  // Cross-conversation memory: durable per-user facts/preferences/project context.
  await sql`CREATE TABLE IF NOT EXISTS user_memory (
    id          TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))),
    user_id     TEXT NOT NULL,
    project     TEXT,
    category    TEXT NOT NULL DEFAULT 'fact',
    content     TEXT NOT NULL,
    source      TEXT NOT NULL DEFAULT 'chat',
    created_at  TEXT DEFAULT (datetime('now')),
    updated_at  TEXT DEFAULT (datetime('now'))
  )`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_user_memory_user ON user_memory(user_id)`.catch(() => {})

  // Seed defaults — connector tier gets minimal defaults, full AI tier gets fuller ones.
  // Admin can override any of these from the UI.
  const retentionDefaults: Array<[string, number]> = [
    ['conversations',     0],   // Chat history — keep forever by default (admin may set a limit)
    ['messages',          0],   // Chat messages — keep forever by default (follows conversations)
    ['usage_events',     365],  // Token/cost metering (ISO 27001 — keep 1yr)
    ['egress_events',    365],  // Data egress log (ISO 27001)
    ['rca_sessions',     180],  // RCA analysis sessions
    ['query_history',     90],  // Query builder history
    ['integration_runs',  30],  // Notification/rule run log
  ]
  for (const [dataset, days] of retentionDefaults) {
    await sql`INSERT OR IGNORE INTO data_retention_settings (dataset, retention_days)
              VALUES (${dataset}, ${days})`.catch(() => {})
  }

  // Personal edition: register a "Mosaic Files" data source PER top-level subfolder of
  // ~/Mosaic/files (mounted at /mosaic-files), plus a root source for loose files. This
  // gives users real folder boundaries — organised subfolders become separate sources
  // the AI treats independently. Runs at boot; the scheduler refreshes it periodically
  // as folders are added/removed. See lib/mosaic-folders.ts.
  if ((process.env.MOSAIC_EDITION || 'personal') === 'personal' && process.env.MOSAIC_FILES_DIR) {
    try {
      const { syncMosaicFolders } = await import('./mosaic-folders')
      await syncMosaicFolders()
    } catch { /* best-effort */ }
  }

    done = true
}

async function initAirbyteWorkspace(): Promise<void> {
  const airbyteUrl = process.env.AIRBYTE_URL
  if (!airbyteUrl) return

  try {
    const sql = getDb()

    // Check if we have an instance with no workspace_id yet
    const instances = await sql`SELECT * FROM airbyte_instances WHERE active = 1 AND (workspace_id IS NULL OR workspace_id = '') LIMIT 1`

    let inst = instances[0] as Record<string, unknown> | undefined

    // If no instance row at all, auto-register the Docker Compose Airbyte
    if (!inst) {
      const existing = await sql`SELECT id FROM airbyte_instances WHERE active = 1 LIMIT 1`
      if (existing.length) return  // already registered with workspace_id
      // Register from env vars
      const user = process.env.AIRBYTE_USER || 'airbyte'
      const pass = process.env.AIRBYTE_PASSWORD || 'password'
      const { encrypt } = await import('./encrypt')
      await sql`INSERT INTO airbyte_instances (label, url, username, password_enc)
        VALUES ('Local Airbyte', ${airbyteUrl}, ${user}, ${encrypt(pass)})`
      const newRows = await sql`SELECT * FROM airbyte_instances WHERE active = 1 LIMIT 1`
      inst = newRows[0] as Record<string, unknown>
      log.info({ service: 'airbyte-init', url: airbyteUrl }, 'Airbyte instance registered')
    }

    if (!inst) return

    // Wait up to 120s for Airbyte to be ready (it can take a while on first boot)
    const base = (inst.url as string).replace(/\/$/, '')
    const user = inst.username as string
    const { decrypt } = await import('./encrypt')
    const pass = inst.password_enc ? decrypt(inst.password_enc as string) : 'password'
    const authHeader = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64')

    let ready = false
    for (let i = 0; i < 24; i++) {
      try {
        const r = await fetch(`${base}/api/public/v1/workspaces`, {
          headers: { Authorization: authHeader },
          signal: AbortSignal.timeout(5000),
        })
        if (r.ok) { ready = true; break }
      } catch {}
      await new Promise(r => setTimeout(r, 5000))
    }
    if (!ready) {
      log.warn({ service: 'airbyte-init' }, 'Airbyte not ready after 120s — workspace discovery skipped')
      return
    }

    // Fetch workspace list and cache the first workspace ID
    const wsRes = await fetch(`${base}/api/public/v1/workspaces`, {
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(10000),
    })
    if (!wsRes.ok) return
    const wsData = await wsRes.json() as { data?: Array<{workspaceId?: string; id?: string}> }
    const workspaces = wsData.data || []
    if (!workspaces.length) return

    const wsId = workspaces[0].workspaceId || workspaces[0].id
    if (!wsId) return

    await sql`UPDATE airbyte_instances SET workspace_id = ${wsId} WHERE id = ${inst.id as string}`
    log.info({ service: 'airbyte-init', workspaceId: wsId }, 'Workspace ID discovered and cached')
  } catch (err) {
    log.warn({ service: 'airbyte-init', err: (err as Error).message }, 'Non-fatal error discovering workspace')
  }
}

async function initSupersetPublicRole(): Promise<void> {
  const supersetUrl = process.env.SUPERSET_URL
  const supersetUser = process.env.SUPERSET_ADMIN_USER || 'admin'
  const supersetPass = process.env.SUPERSET_ADMIN_PASSWORD
  if (!supersetUrl || !supersetPass) return

  try {
    // Wait up to 120s for Superset to be ready (it runs db upgrade + init on first boot)
    let ready = false
    for (let i = 0; i < 24; i++) {
      try {
        const h = await fetch(`${supersetUrl}/health`, { signal: AbortSignal.timeout(5000) })
        if (h.ok) { ready = true; break }
      } catch {}
      await new Promise(r => setTimeout(r, 5000))
    }
    if (!ready) return

    // Login
    const loginRes = await fetch(`${supersetUrl}/api/v1/security/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: supersetUser, password: supersetPass, provider: 'db', refresh: false }),
      signal: AbortSignal.timeout(5000),
    })
    if (!loginRes.ok) return
    const token = (await loginRes.json()).access_token
    if (!token) return

    // Get CSRF + session cookie
    const csrfRes = await fetch(`${supersetUrl}/api/v1/security/csrf_token/`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    })
    if (!csrfRes.ok) return
    const csrf = (await csrfRes.json()).result
    const setCookies = csrfRes.headers.getSetCookie?.() || []
    const sessionCookie = setCookies.map((c: string) => c.split(';')[0]).find((c: string) => c.startsWith('session=')) || null

    // Get Public role ID
    const rolesRes = await fetch(`${supersetUrl}/api/v1/security/roles/?q=(filters:!((col:name,opr:RoleNameFilter,val:Public)))`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    const rolesData = await rolesRes.json()
    const publicRole = rolesData.result?.find((r: { name: string }) => r.name === 'Public')
    if (!publicRole) return
    const roleId = publicRole.id

    // Get current permissions on Public role
    const permsRes = await fetch(`${supersetUrl}/api/v1/security/roles/${roleId}/permissions/`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    const permsData = await permsRes.json()
    const existing = new Set((permsData.result || []).map((p: { permission_name: string; view_menu_name: string }) => `${p.permission_name}||${p.view_menu_name}`))

    const needed = [
      { permission_name: 'can read', view_menu_name: 'Dashboard' },
      { permission_name: 'can read', view_menu_name: 'Chart' },
      { permission_name: 'can read', view_menu_name: 'Dataset' },
      { permission_name: 'can read', view_menu_name: 'Query' },
      { permission_name: 'all database access', view_menu_name: 'all_database_access' },
    ]

    const missing = needed.filter(p => !existing.has(`${p.permission_name}||${p.view_menu_name}`))
    if (missing.length === 0) {
      log.info({ service: 'superset-init' }, 'Public role permissions already set')
      return
    }

    // Get all permission-view pairs to find IDs
    const allPermsRes = await fetch(`${supersetUrl}/api/v1/security/permissions-resources/?q=(page_size:1000)`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    const allPermsData = await allPermsRes.json()
    const allPerms = allPermsData.result || []

    const toAdd = missing.map(p => {
      const found = allPerms.find((ap: { permission_name: string; view_menu_name: string; id: number }) =>
        ap.permission_name === p.permission_name && ap.view_menu_name === p.view_menu_name
      )
      return found?.id
    }).filter(Boolean)

    if (toAdd.length === 0) return

    // Add missing permissions to Public role
    await fetch(`${supersetUrl}/api/v1/security/roles/${roleId}/permissions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-CSRFToken': csrf,
        'Content-Type': 'application/json',
        Referer: supersetUrl,
        ...(sessionCookie ? { Cookie: sessionCookie } : {}),
      },
      body: JSON.stringify({ permission_view_menu_ids: toAdd }),
      signal: AbortSignal.timeout(10000),
    })
    log.info({ service: 'superset-init', count: toAdd.length }, 'Added permissions to Public role')
  } catch (err) {
    log.warn({ service: 'superset-init', err }, 'Non-fatal error setting Public role')
  }

}

/** Built-in scheduler for self-hosted deployments (replaces Vercel Cron): POSTs the scheduler route every 60 s, plus the
 *  daily audit tasks. Started at server boot from instrumentation-node.ts, so scheduled reports and agents run after a
 *  restart even when nobody opens Mosaic (it used to start only on the first page or API request). Idempotent. */
export function startBuiltInScheduler() {
  if (typeof process !== 'undefined' && !process.env.VERCEL && !(global as Record<string,unknown>).__mosaicSchedulerStarted) {
    (global as Record<string, unknown>).__mosaicSchedulerStarted = true
    // The scheduler triggers itself, so it must NOT go out over the public URL:
    // routing a self-call through public DNS + TLS + Caddy means any cert, DNS
    // or proxy hiccup silently stops every scheduled job (the fetch below
    // swallows errors). Loopback keeps it independent of all of that.
    // INTERNAL_APP_URL is an escape hatch if the app is ever fronted differently.
    const internalUrl = process.env.INTERNAL_APP_URL || `http://127.0.0.1:${process.env.PORT || 3001}`
    setInterval(() => {
      // Resolve the secret per tick rather than once at boot: it is auto-
      // generated on first use, so it may not exist yet when this starts, and
      // resolving here lets the scheduler self-heal. getKey caches in env, so
      // this is a cheap lookup after the first call.
      void (async () => {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        const { ensureCronSecret } = await import('./keys')
        const cronSecret = await ensureCronSecret()
        if (cronSecret) headers['Authorization'] = `Bearer ${cronSecret}`
        fetch(`${internalUrl}/api/integrations/scheduler`, { method: 'POST', headers })
          .then(r => {
            // Don't let a silently-failing self-call stop every scheduled job
            // with no trace — this used to swallow everything.
            if (!r.ok) log.warn({ service: 'scheduler-tick', status: r.status, url: internalUrl }, 'Scheduler self-call returned non-OK')
          })
          .catch(e => log.warn({ service: 'scheduler-tick', err: e, url: internalUrl }, 'Scheduler self-call failed'))
      })()
    }, 60_000)

    // Daily audit tasks: chain verify + retention purge
    // Run once at startup (after a short delay) then every 24h
    const runDailyAuditTasks = async () => {
      try {
        const { scheduledChainVerify, purgeOldAuditEvents } = await import('./audit')
        await scheduledChainVerify()
        await purgeOldAuditEvents()
      } catch (e) { log.warn({ service: 'audit-scheduler', err: e }, 'Daily audit tasks failed') }
    }
    setTimeout(runDailyAuditTasks, 10_000) // 10s after startup
    setInterval(runDailyAuditTasks, 24 * 60 * 60_000) // then every 24h

    log.info({ service: 'scheduler' }, 'Built-in scheduler started — firing every 60s')
  }
}
