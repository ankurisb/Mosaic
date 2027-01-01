import { queryRaw } from './db'
// lib/setup-pg.ts
// Postgres-compatible schema setup (used on Vercel / Neon)
// Called from lib/setup.ts when isPostgres() === true

import { getDb } from './db'
import bcrypt from 'bcryptjs'
import { log } from './logger'

export async function setupDatabasePostgres(): Promise<void> {
  const sql = getDb()

  await sql`CREATE EXTENSION IF NOT EXISTS pgcrypto`

  await sql`CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    email         TEXT UNIQUE NOT NULL,
    name          TEXT NOT NULL DEFAULT '',
    password_hash TEXT,
    role          TEXT NOT NULL DEFAULT 'user',
    banned        BOOLEAN DEFAULT false,
    sso_provider  TEXT,
    sso_sub       TEXT,
    invite_sent_at TEXT,
    last_login_at  TEXT,
    created_at    TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  // Per-user access grants for external interfaces (n8n, Superset, Airbyte, CISO).
  // Absence of a row = no access (default deny). Admins get all surfaces in code.
  await sql`CREATE TABLE IF NOT EXISTS user_surface_permissions (
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    surface    TEXT NOT NULL,
    allowed    BOOLEAN NOT NULL DEFAULT false,
    updated_at TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    PRIMARY KEY (user_id, surface)
  )`

  await sql`CREATE TABLE IF NOT EXISTS sso_config (
    id            TEXT PRIMARY KEY DEFAULT 'default',
    provider      TEXT NOT NULL,
    client_id     TEXT NOT NULL,
    client_secret TEXT NOT NULL,
    tenant_id     TEXT,
    enabled       BOOLEAN DEFAULT true,
    created_at    TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS smtp_config (
    id           TEXT PRIMARY KEY DEFAULT 'default',
    host         TEXT NOT NULL,
    port         INTEGER NOT NULL DEFAULT 587,
    username     TEXT,
    password_enc TEXT,
    from_address TEXT NOT NULL,
    from_name    TEXT NOT NULL DEFAULT 'Mosaic',
    enabled      BOOLEAN DEFAULT true,
    created_at   TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS conversations (
    id         TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title      TEXT NOT NULL DEFAULT 'New conversation',
    created_at TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    updated_at TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS messages (
    id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role            TEXT NOT NULL,
    content         TEXT NOT NULL DEFAULT '',
    tool_calls      TEXT,
    rca_block       TEXT,
    created_at      TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  // Chat folders — per-user grouping of conversations in the sidebar.
  await sql`CREATE TABLE IF NOT EXISTS chat_folders (
    id         TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL DEFAULT 'New folder',
    position   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`
  await sql`ALTER TABLE conversations ADD COLUMN IF NOT EXISTS folder_id TEXT`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS db_connections (
    id                  TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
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
    read_only           BOOLEAN DEFAULT false,
    mcp_endpoint        TEXT,
    mcp_token           TEXT,
    full_text_search    INTEGER DEFAULT 0,
    fts_airbyte_conn_id TEXT,
    description         TEXT,
    managed             INTEGER DEFAULT 0,
    created_at          TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`
  // Warehouse-connector + alt-auth columns. The SQLite path gets these via
  // migrations/030–032; Postgres doesn't run those SQL files, so add them here.
  await sql`ALTER TABLE db_connections ADD COLUMN IF NOT EXISTS auth_mode          TEXT DEFAULT 'sql'`.catch(() => {})
  await sql`ALTER TABLE db_connections ADD COLUMN IF NOT EXISTS tenant_id          TEXT`.catch(() => {})
  await sql`ALTER TABLE db_connections ADD COLUMN IF NOT EXISTS warehouse          TEXT`.catch(() => {})
  await sql`ALTER TABLE db_connections ADD COLUMN IF NOT EXISTS role               TEXT`.catch(() => {})
  await sql`ALTER TABLE db_connections ADD COLUMN IF NOT EXISTS http_path          TEXT`.catch(() => {})
  await sql`ALTER TABLE db_connections ADD COLUMN IF NOT EXISTS key_passphrase_enc TEXT`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS api_services (
    id                  TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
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
    auth_status         TEXT DEFAULT 'unknown',
    last_auth_error     TEXT,
    last_auth_check     BIGINT,
    status              TEXT DEFAULT 'published',
    created_at          TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`
  // Lifecycle status for existing deployments ('published' live / 'draft' hidden from chat).
  await sql`ALTER TABLE api_services ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'published'`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS api_connections (
    id                      TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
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
    created_at              TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS usage_events (
    id            TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    user_id       TEXT NOT NULL,
    user_email    TEXT,
    type          TEXT NOT NULL,
    model         TEXT,
    input_tokens  INTEGER DEFAULT 0,
    output_tokens INTEGER DEFAULT 0,
    cache_read_tokens  INTEGER DEFAULT 0,
    cache_write_tokens INTEGER DEFAULT 0,
    cost_usd      NUMERIC(10,6) DEFAULT 0,
    latency_ms    INT,
    created_at    TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    conversation_id  TEXT,
    tool_calls_count INTEGER DEFAULT 0,
    tool_types       TEXT,
    source_types     TEXT
  )`

  await sql`CREATE TABLE IF NOT EXISTS file_servers (
    id                    TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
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
    file_types            TEXT NOT NULL DEFAULT 'csv,xlsx,pdf',
    poll_interval_sec     INTEGER NOT NULL DEFAULT 60,
    max_files             INTEGER NOT NULL DEFAULT 20,
    max_rows              INTEGER NOT NULL DEFAULT 100000,
    filename_date_pattern TEXT,
    ts_strategy           TEXT NOT NULL DEFAULT 'auto',
    created_at            TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS dashboards (
    id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    owner_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    is_public   BOOLEAN NOT NULL DEFAULT false,
    refresh_sec INTEGER NOT NULL DEFAULT 300,
    superset_embed_uuid TEXT,
    created_at  TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    updated_at  TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  // Metadata for dashboards Mosaic BUILT in Superset from a query (mirrors the
  // SQLite migration). Postgres supports ADD COLUMN IF NOT EXISTS.
  await sql`ALTER TABLE dashboards ADD COLUMN IF NOT EXISTS source_kind TEXT`.catch(() => {})
  await sql`ALTER TABLE dashboards ADD COLUMN IF NOT EXISTS source_sql TEXT`.catch(() => {})
  await sql`ALTER TABLE dashboards ADD COLUMN IF NOT EXISTS source_connection TEXT`.catch(() => {})
  await sql`ALTER TABLE dashboards ADD COLUMN IF NOT EXISTS source_chart_spec TEXT`.catch(() => {})
  await sql`ALTER TABLE dashboards ADD COLUMN IF NOT EXISTS superset_dashboard_id INTEGER`.catch(() => {})
  await sql`ALTER TABLE dashboards ADD COLUMN IF NOT EXISTS superset_chart_id INTEGER`.catch(() => {})
  await sql`ALTER TABLE dashboards ADD COLUMN IF NOT EXISTS superset_dataset_id INTEGER`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS dashboard_charts (
    id                    TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    dashboard_id          TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
    chart_name            TEXT NOT NULL DEFAULT '',
    source_sql            TEXT NOT NULL DEFAULT '',
    source_connection     TEXT NOT NULL DEFAULT '',
    source_chart_spec     TEXT NOT NULL DEFAULT '{}',
    superset_chart_id     INTEGER,
    superset_dataset_id   INTEGER,
    created_at            TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS saved_queries (
    id                TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    owner_id          TEXT REFERENCES users(id) ON DELETE CASCADE,
    name              TEXT NOT NULL,
    description       TEXT NOT NULL DEFAULT '',
    connection_id     TEXT,
    connection_label  TEXT NOT NULL DEFAULT '',
    connection_type   TEXT NOT NULL DEFAULT 'db',
    query             TEXT NOT NULL DEFAULT '',
    created_at        TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    updated_at        TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS dashboard_panels (
    id           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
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
    created_at   TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS notification_groups (
    id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    members     TEXT NOT NULL DEFAULT '[]',
    created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at  TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS rule_groups (
    id               TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name             TEXT NOT NULL,
    description      TEXT NOT NULL DEFAULT '',
    active           BOOLEAN NOT NULL DEFAULT true,
    logic            TEXT NOT NULL DEFAULT 'OR',
    trigger          TEXT NOT NULL DEFAULT '{}',
    conditions       TEXT NOT NULL DEFAULT '[]',
    controls         TEXT NOT NULL DEFAULT '{}',
    actions          TEXT NOT NULL DEFAULT '[]',
    recipients       TEXT NOT NULL DEFAULT '[]',
    message_template TEXT NOT NULL DEFAULT '',
    last_fired_at    TEXT,
    fire_count_today INTEGER NOT NULL DEFAULT 0,
    email_channel_id TEXT,
    sms_channel_id   TEXT,
    created_by       TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at       TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    updated_at       TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS integration_channels (
    id         TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name       TEXT NOT NULL,
    type       TEXT NOT NULL,
    config     TEXT NOT NULL DEFAULT '{}',
    active     BOOLEAN NOT NULL DEFAULT true,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS integration_rules (
    id               TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name             TEXT NOT NULL,
    active           BOOLEAN NOT NULL DEFAULT true,
    trigger_type     TEXT NOT NULL,
    source_type      TEXT NOT NULL,
    source_id        TEXT,
    query            TEXT,
    condition        TEXT NOT NULL DEFAULT '{}',
    channel_id       TEXT NOT NULL REFERENCES integration_channels(id) ON DELETE CASCADE,
    message_template TEXT NOT NULL DEFAULT '',
    last_run_at      TEXT,
    next_run_at      TEXT,
    created_by       TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at       TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`
  await sql`ALTER TABLE integration_rules ADD COLUMN IF NOT EXISTS saved_query_id TEXT`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS integration_runs (
    id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    rule_id         TEXT NOT NULL,
    triggered_at    TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    status          TEXT NOT NULL,
    value_snapshot  TEXT,
    message_sent    TEXT,
    error           TEXT,
    latency_ms      INT
  )`

  await sql`CREATE TABLE IF NOT EXISTS rca_workflows (
    id            TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name          TEXT NOT NULL,
    description   TEXT NOT NULL DEFAULT '',
    problem_type  TEXT NOT NULL DEFAULT 'quality_defect',
    active        BOOLEAN NOT NULL DEFAULT true,
    color         TEXT NOT NULL DEFAULT '#2563eb',
    keywords      TEXT NOT NULL DEFAULT '[]',
    data_steps    TEXT NOT NULL DEFAULT '[]',
    renderers     TEXT NOT NULL DEFAULT '[]',
    output_config TEXT NOT NULL DEFAULT '{}',
    sort_order    INTEGER NOT NULL DEFAULT 0,
    created_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at    TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    updated_at    TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS rca_sessions (
    id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    workflow_id     TEXT REFERENCES rca_workflows(id) ON DELETE SET NULL,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
    problem         TEXT NOT NULL DEFAULT '',
    renderers_used  TEXT NOT NULL DEFAULT '[]',
    rca_block       TEXT NOT NULL DEFAULT '{}',
    created_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at      TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE INDEX IF NOT EXISTS idx_rca_sessions_conv ON rca_sessions(conversation_id, created_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_rca_sessions_wf   ON rca_sessions(workflow_id, created_at DESC)`.catch(() => {})

  await sql`ALTER TABLE file_servers ADD COLUMN IF NOT EXISTS tenant_id TEXT`.catch(() => {})
  await sql`ALTER TABLE file_servers ADD COLUMN IF NOT EXISTS client_id TEXT`.catch(() => {})
  // Cache-token billing dimensions on existing usage_events tables.
  await sql`ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS cache_read_tokens  INTEGER DEFAULT 0`.catch(() => {})
  await sql`ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS cache_write_tokens INTEGER DEFAULT 0`.catch(() => {})

  // -- MCP connections (Postgres) --------------------------------
  await sql`CREATE TABLE IF NOT EXISTS mcp_connections (
    id            TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    label         TEXT NOT NULL,
    endpoint_url  TEXT NOT NULL,
    transport     TEXT NOT NULL DEFAULT 'http',
    token_enc     TEXT,
    description   TEXT,
    enabled       BOOLEAN NOT NULL DEFAULT true,
    created_at    TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    updated_at    TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})
  // Managed MCP connections (Mosaic provisions the sidecar from a catalog descriptor).
  await sql`ALTER TABLE mcp_connections ADD COLUMN IF NOT EXISTS managed      BOOLEAN DEFAULT false`.catch(() => {})
  await sql`ALTER TABLE mcp_connections ADD COLUMN IF NOT EXISTS catalog_id   TEXT`.catch(() => {})
  await sql`ALTER TABLE mcp_connections ADD COLUMN IF NOT EXISTS sidecar_name TEXT`.catch(() => {})
  await sql`ALTER TABLE mcp_connections ADD COLUMN IF NOT EXISTS env_enc      TEXT`.catch(() => {})
  // MCP gateway (v1.6.138): per-tool policy, tool-list snapshot/fingerprint, drift, limits.
  for (const col of ['tool_policy TEXT', 'tools_snapshot TEXT', 'tools_fingerprint TEXT', 'tools_checked_at TEXT',
    'policy_state TEXT', 'drift_detail TEXT', 'protocol_version TEXT', 'max_calls_per_min INTEGER', 'max_concurrency INTEGER', 'call_timeout_ms INTEGER', 'asset_map TEXT', 'oauth_enc TEXT']) {
    await queryRaw(`ALTER TABLE mcp_connections ADD COLUMN IF NOT EXISTS ${col}`).catch(() => {})
  }

  // -- Prism instances (Postgres) --------------------------------
  await sql`CREATE TABLE IF NOT EXISTS prism_instances (
    id                TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    label             TEXT NOT NULL,
    base_url          TEXT NOT NULL,
    ui_url            TEXT,
    environment       TEXT NOT NULL DEFAULT 'production',
    username          TEXT NOT NULL,
    password_enc      TEXT NOT NULL,
    token_enc         TEXT,
    refresh_token_enc TEXT,
    token_expiry      BIGINT,
    active            BOOLEAN NOT NULL DEFAULT true,
    created_at        TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    updated_at        TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})

  // -- Data retention settings (Postgres) ------------------------
  await sql`CREATE TABLE IF NOT EXISTS data_retention_settings (
    dataset          TEXT PRIMARY KEY,
    enabled          BOOLEAN NOT NULL DEFAULT true,
    retention_days   INTEGER NOT NULL DEFAULT 90,
    last_purge_at    TEXT,
    last_purge_count INTEGER NOT NULL DEFAULT 0,
    updated_at       TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})


  await sql`CREATE TABLE IF NOT EXISTS report_templates (
    id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name        TEXT NOT NULL,
    description TEXT DEFAULT '',
    type        TEXT NOT NULL DEFAULT 'operational',
    sections    TEXT NOT NULL DEFAULT '[]',
    schedule    TEXT,
    recipients  TEXT NOT NULL DEFAULT '[]',
    active      BOOLEAN DEFAULT true,
    created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at  TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    updated_at  TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS report_instances (
    id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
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
    generated_at    TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    created_at      TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS report_deliveries (
    id         TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    report_id  TEXT NOT NULL REFERENCES report_instances(id) ON DELETE CASCADE,
    recipient  TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'pending',
    sent_at    TEXT,
    error      TEXT,
    created_at TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  // Agents + agent runs (see lib/agent-runner). Mirrors the SQLite schema in setup.ts.
  await sql`CREATE TABLE IF NOT EXISTS agents (
    id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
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
    created_at      TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    updated_at      TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`
  await sql`ALTER TABLE agents ADD COLUMN IF NOT EXISTS sources TEXT NOT NULL DEFAULT '[]'`.catch(() => {})
  await sql`ALTER TABLE agents ADD COLUMN IF NOT EXISTS learnings TEXT NOT NULL DEFAULT ''`.catch(() => {})
  await sql`ALTER TABLE agents ADD COLUMN IF NOT EXISTS execution TEXT NOT NULL DEFAULT 'single'`.catch(() => {})
  await sql`ALTER TABLE agents ADD COLUMN IF NOT EXISTS max_subagents INTEGER NOT NULL DEFAULT 4`.catch(() => {})
  await sql`ALTER TABLE agents ADD COLUMN IF NOT EXISTS last_event_state INTEGER NOT NULL DEFAULT 0`.catch(() => {})
  await sql`ALTER TABLE agents ADD COLUMN IF NOT EXISTS last_event_at TEXT`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS agent_runs (
    id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    agent_id        TEXT REFERENCES agents(id) ON DELETE CASCADE,
    status          TEXT NOT NULL DEFAULT 'queued',
    trigger_source  TEXT NOT NULL DEFAULT 'manual',
    steps           TEXT NOT NULL DEFAULT '[]',
    input_tokens    INTEGER DEFAULT 0,
    output_tokens   INTEGER DEFAULT 0,
    cost_usd        DOUBLE PRECISION DEFAULT 0,
    stop_reason     TEXT DEFAULT '',
    result          TEXT DEFAULT '',
    rating          INTEGER DEFAULT 0,
    feedback        TEXT DEFAULT '',
    started_at      TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    ended_at        TEXT
  )`
  await sql`ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS rating INTEGER DEFAULT 0`.catch(() => {})
  await sql`ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS feedback TEXT DEFAULT ''`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_agent_runs_agent ON agent_runs(agent_id, started_at)`

  await sql`CREATE TABLE IF NOT EXISTS agent_versions (
    id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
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
    created_at      TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`
  await sql`ALTER TABLE agent_versions ADD COLUMN IF NOT EXISTS sources TEXT NOT NULL DEFAULT '[]'`.catch(() => {})
  await sql`ALTER TABLE agent_versions ADD COLUMN IF NOT EXISTS learnings TEXT NOT NULL DEFAULT ''`.catch(() => {})
  await sql`ALTER TABLE agent_versions ADD COLUMN IF NOT EXISTS execution TEXT NOT NULL DEFAULT 'single'`.catch(() => {})
  await sql`ALTER TABLE agent_versions ADD COLUMN IF NOT EXISTS max_subagents INTEGER NOT NULL DEFAULT 4`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_agent_versions ON agent_versions(agent_id, version)`

  await sql`CREATE TABLE IF NOT EXISTS agent_evals (
    id                TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    agent_id          TEXT REFERENCES agents(id) ON DELETE CASCADE,
    name              TEXT NOT NULL DEFAULT '',
    input             TEXT,
    expected_contains TEXT NOT NULL DEFAULT '[]',
    expect_status     TEXT NOT NULL DEFAULT 'succeeded',
    last_passed       INTEGER,
    last_run_at       TEXT,
    created_by        TEXT,
    created_at        TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`
  await sql`CREATE INDEX IF NOT EXISTS idx_agent_evals_agent ON agent_evals(agent_id)`

  await sql`CREATE TABLE IF NOT EXISTS custom_tools (
    id             TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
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
    created_at     TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_tools_name ON custom_tools(name)`
  await sql`ALTER TABLE agents ADD COLUMN IF NOT EXISTS custom_tool_ids TEXT NOT NULL DEFAULT '[]'`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS kv_settings (
    key        TEXT PRIMARY KEY,
    value_enc  TEXT NOT NULL,
    updated_by TEXT,
    updated_at TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS airbyte_instances (
    id                TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    label             TEXT NOT NULL DEFAULT 'Local Airbyte',
    url               TEXT NOT NULL DEFAULT 'http://localhost:8000',
    username          TEXT NOT NULL DEFAULT 'airbyte',
    password_enc      TEXT,
    client_id         TEXT,
    client_secret_enc TEXT,
    workspace_id      TEXT,
    active            BOOLEAN NOT NULL DEFAULT true,
    last_synced       TEXT,
    created_at        TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`

  await sql`CREATE TABLE IF NOT EXISTS connection_schemas (
    connection_id TEXT PRIMARY KEY,
    schema_json   TEXT NOT NULL,
    fetched_at    TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`


  // ── Guardrails (T1–T8) ─────────────────────────────────────────────────────
  await sql`CREATE TABLE IF NOT EXISTS guardrail_ai_rules (
    id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name        TEXT NOT NULL DEFAULT 'Default Policy',
    enabled     BOOLEAN NOT NULL DEFAULT true,
    rules_text  TEXT NOT NULL DEFAULT '',
    created_at  TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    updated_at  TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})

  // Metrics & definitions layer (see migrations/013 + lib/metrics.ts)
  await sql`CREATE TABLE IF NOT EXISTS metric_definitions (
    id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name        TEXT NOT NULL,
    kind        TEXT NOT NULL DEFAULT 'metric',
    definition  TEXT NOT NULL DEFAULT '',
    formula     TEXT,
    applies_to  TEXT,
    enabled     BOOLEAN NOT NULL DEFAULT true,
    created_at  TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    updated_at  TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS guardrail_data_access (
    id               TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    role             TEXT NOT NULL DEFAULT 'user',
    source_id        TEXT,
    source_type      TEXT NOT NULL DEFAULT 'database',
    allowed_tables   TEXT DEFAULT '[]',
    blocked_columns  TEXT DEFAULT '[]',
    row_filter       TEXT DEFAULT '',
    enabled          BOOLEAN NOT NULL DEFAULT true,
    created_at       TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS guardrail_actions (
    id               TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    role             TEXT NOT NULL DEFAULT 'user',
    source_id        TEXT,
    read_only        BOOLEAN NOT NULL DEFAULT false,
    blocked_tools    TEXT DEFAULT '[]',
    allowed_methods  TEXT DEFAULT '["GET","POST","PUT","PATCH","DELETE"]',
    enabled          BOOLEAN NOT NULL DEFAULT true,
    created_at       TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS guardrail_usage_limits (
    id                    TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    role                  TEXT NOT NULL DEFAULT 'user',
    user_id               TEXT,
    daily_token_limit     INTEGER,
    monthly_token_limit   INTEGER,
    daily_request_limit   INTEGER,
    soft_warn_pct         INTEGER NOT NULL DEFAULT 90,
    enabled               BOOLEAN NOT NULL DEFAULT true,
    created_at            TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS guardrail_content (
    id               TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name             TEXT NOT NULL DEFAULT 'Content Policy',
    enabled          BOOLEAN NOT NULL DEFAULT true,
    mode             TEXT NOT NULL DEFAULT 'blocklist',
    patterns         TEXT DEFAULT '[]',
    block_message    TEXT NOT NULL DEFAULT 'This topic is outside the scope of Mosaic.',
    created_at       TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS egress_events (
    id                   TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    conversation_id      TEXT,
    user_id              TEXT,
    user_email           TEXT,
    timestamp            TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    sources_accessed     TEXT DEFAULT '[]',
    web_search_used      BOOLEAN NOT NULL DEFAULT false,
    prompt_tokens        INTEGER DEFAULT 0,
    completion_tokens    INTEGER DEFAULT 0,
    model                TEXT,
    data_classifications TEXT DEFAULT '[]',
    message_preview      TEXT
  )`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS guardrail_pending_actions (
    id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    conversation_id TEXT NOT NULL,
    user_id         TEXT NOT NULL,
    tool_name       TEXT NOT NULL,
    tool_input      TEXT NOT NULL,
    description     TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'pending',
    created_at      TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    resolved_at     TEXT
  )`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS guardrail_settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`.catch(() => {})

  await sql`INSERT INTO guardrail_settings (key, value) VALUES
    ('hitl_enabled', 'false'),
    ('hitl_write_methods', '["POST","PUT","PATCH","DELETE"]'),
    ('egress_logging', 'true'),
    ('injection_defense', 'true'),
    ('global_read_only', 'false')
  ON CONFLICT(key) DO NOTHING`.catch(() => {})

  // -- Audit log (append-only, hash-chained) ---------------------
  await sql`CREATE TABLE IF NOT EXISTS audit_events (
    id           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    timestamp    TEXT NOT NULL DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    actor_id     TEXT,
    actor_email  TEXT,
    actor_ip     TEXT,
    actor_role   TEXT,
    session_id   TEXT,
    action       TEXT NOT NULL,
    resource     TEXT NOT NULL,
    resource_id  TEXT,
    outcome      TEXT NOT NULL DEFAULT 'success',
    detail       TEXT,
    prev_hash    TEXT NOT NULL DEFAULT '0',
    checksum     TEXT NOT NULL
  )`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_audit_actor     ON audit_events(actor_id, timestamp DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_audit_action    ON audit_events(action, timestamp DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_audit_resource  ON audit_events(resource_id, timestamp DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_events(timestamp DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_audit_outcome   ON audit_events(outcome, timestamp DESC)`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS audit_settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_by TEXT,
    updated_at TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})

  // -- Transparency log ------------------------------------------
  await sql`CREATE TABLE IF NOT EXISTS transparency_log (
    id               TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    message_id       TEXT,
    conversation_id  TEXT,
    user_id          TEXT,
    user_email       TEXT,
    question         TEXT NOT NULL DEFAULT '',
    answer_summary   TEXT NOT NULL DEFAULT '',
    tool_calls_count INTEGER NOT NULL DEFAULT 0,
    tools_used       TEXT DEFAULT '[]',
    sources_queried  TEXT DEFAULT '[]',
    rows_read        INTEGER DEFAULT 0,
    web_search_used  BOOLEAN NOT NULL DEFAULT false,
    input_tokens     INTEGER NOT NULL DEFAULT 0,
    output_tokens    INTEGER NOT NULL DEFAULT 0,
    cost_usd         DOUBLE PRECISION NOT NULL DEFAULT 0,
    latency_ms       INTEGER NOT NULL DEFAULT 0,
    model            TEXT NOT NULL DEFAULT '',
    is_rca           BOOLEAN NOT NULL DEFAULT false,
    created_at       TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_transparency_conv    ON transparency_log(conversation_id, created_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_transparency_user    ON transparency_log(user_id, created_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_transparency_created ON transparency_log(created_at DESC)`.catch(() => {})

  // -- Developer API keys + usage --------------------------------
  await sql`CREATE TABLE IF NOT EXISTS developer_api_keys (
    id           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name         TEXT NOT NULL,
    key_hash     TEXT NOT NULL UNIQUE,
    key_preview  TEXT NOT NULL,
    scopes       TEXT NOT NULL DEFAULT '["read"]',
    rate_limit   INTEGER NOT NULL DEFAULT 100,
    created_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
    last_used_at TEXT,
    expires_at   TEXT,
    active       BOOLEAN NOT NULL DEFAULT true,
    created_at   TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_dev_api_keys_active ON developer_api_keys(active, created_at DESC)`.catch(() => {})

  await sql`CREATE TABLE IF NOT EXISTS developer_api_usage (
    id           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    key_id       TEXT NOT NULL REFERENCES developer_api_keys(id) ON DELETE CASCADE,
    endpoint     TEXT NOT NULL,
    method       TEXT NOT NULL,
    status_code  INTEGER,
    latency_ms   INTEGER,
    created_at   TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_dev_api_usage_key  ON developer_api_usage(key_id, created_at DESC)`.catch(() => {})

  // -- Query history ---------------------------------------------
  await sql`CREATE TABLE IF NOT EXISTS query_history (
    id            TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    user_id       TEXT REFERENCES users(id),
    user_email    TEXT,
    connection_id TEXT NOT NULL,
    connection_label TEXT NOT NULL,
    connection_type  TEXT NOT NULL,
    dialect       TEXT,
    query         TEXT,
    row_count     INTEGER,
    duration_ms   INTEGER,
    status        TEXT NOT NULL DEFAULT 'success',
    error         TEXT,
    executed_at   TEXT NOT NULL DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_query_history_user     ON query_history(user_id)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_query_history_executed ON query_history(executed_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_query_history_conn     ON query_history(connection_id)`.catch(() => {})

  // Files produced by the code sandbox (run_code). Bytes on disk; metadata here.
  await sql`CREATE TABLE IF NOT EXISTS generated_files (
    id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    conversation_id TEXT,
    user_id         TEXT,
    name            TEXT NOT NULL,
    mime            TEXT NOT NULL DEFAULT 'application/octet-stream',
    size            INTEGER NOT NULL DEFAULT 0,
    path            TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    expires_at      TEXT
  )`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_generated_files_user ON generated_files(user_id)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_generated_files_conv ON generated_files(conversation_id)`.catch(() => {})
  await sql`ALTER TABLE report_deliveries ADD COLUMN IF NOT EXISTS detail TEXT`.catch(() => {})
  await sql`ALTER TABLE generated_files ADD COLUMN IF NOT EXISTS kind TEXT`.catch(() => {})
  await sql`ALTER TABLE generated_files ADD COLUMN IF NOT EXISTS note TEXT`.catch(() => {})
  // 037: agent event triggers remember the records they have seen.
  await sql`ALTER TABLE agents ADD COLUMN IF NOT EXISTS last_event_seen TEXT`.catch(() => {})
  // 038: configurable data-source limits (lib/source-limits.ts).
  await sql`CREATE TABLE IF NOT EXISTS source_limits (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_by TEXT,
    updated_at TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})
  await sql`ALTER TABLE db_connections ADD COLUMN IF NOT EXISTS limits_json TEXT`.catch(() => {})

  // NCR / 8D drafts (quality-report skill). Content is the structured input + computed facts;
  // status draft → approved | rejected by a person. Used for recurrence checks across reports.
  await sql`CREATE TABLE IF NOT EXISTS quality_reports (
    id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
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
    created_at      TEXT NOT NULL DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    approved_by     TEXT,
    approved_at     TEXT
  )`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_quality_reports_part ON quality_reports(part_number, created_at)`.catch(() => {})

  // Cross-conversation memory: durable per-user facts/preferences/project context.
  await sql`CREATE TABLE IF NOT EXISTS user_memory (
    id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
    user_id     TEXT NOT NULL,
    project     TEXT,
    category    TEXT NOT NULL DEFAULT 'fact',
    content     TEXT NOT NULL,
    source      TEXT NOT NULL DEFAULT 'chat',
    created_at  TEXT NOT NULL DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    updated_at  TEXT NOT NULL DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_user_memory_user ON user_memory(user_id)`.catch(() => {})

  // -- Schema migrations tracker ---------------------------------
  await sql`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    TEXT PRIMARY KEY,
    filename   TEXT NOT NULL,
    applied_at TEXT DEFAULT (to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  )`.catch(() => {})

  // Indexes
  await sql`CREATE INDEX IF NOT EXISTS idx_messages_conv   ON messages(conversation_id, created_at)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_convs_user      ON conversations(user_id, updated_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_usage_user      ON usage_events(user_id, created_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_usage_created   ON usage_events(created_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_rca_wf_type     ON rca_workflows(problem_type, active)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_dashboards_owner ON dashboards(owner_id, updated_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_panels_dashboard ON dashboard_panels(dashboard_id, sort_order)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_rule_groups_active ON rule_groups(active, updated_at DESC)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_rules_next_run  ON integration_rules(next_run_at) WHERE active = true`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_runs_rule       ON integration_runs(rule_id, triggered_at DESC)`.catch(() => {})

  // Seed RCA workflow defaults
  const wfCount = await sql`SELECT COUNT(*) as cnt FROM rca_workflows`
  if (Number((wfCount[0] as { cnt: string })?.cnt || 0) === 0) {
    const defaults = [
      { name: 'Quality Defect RCA', description: 'Dimensional, visual, or functional rejection -- traces causes through 6M categories.', problem_type: 'quality_defect', active: 1, color: '#c0392b', sort_order: 1, keywords: ['defect','rejection','scrap'], data_steps: [], renderers: [], output_config: { export: 'word' } },
      { name: 'Machine Downtime RCA', description: 'Unplanned stop or breakdown -- reconstructs the event sequence.', problem_type: 'machine_downtime', active: 1, color: '#c45c1a', sort_order: 2, keywords: ['downtime','breakdown','fault'], data_steps: [], renderers: [], output_config: { export: 'word' } },
      { name: 'OEE Drop Analysis', description: 'Availability, performance, or quality degradation analysis.', problem_type: 'oee_drop', active: 1, color: '#1d4e89', sort_order: 3, keywords: ['oee','availability','performance'], data_steps: [], renderers: [], output_config: { export: 'word' } },
      { name: 'Safety Incident RCA', description: 'Near-miss, injury, or unsafe condition -- 8D structured investigation.', problem_type: 'safety_incident', active: 0, color: '#2d6a4f', sort_order: 4, keywords: ['safety','near miss','incident'], data_steps: [], renderers: [], output_config: { export: 'word' } },
    ]
    for (const wf of defaults) {
      await sql`INSERT INTO rca_workflows (name, description, problem_type, active, color, keywords, data_steps, renderers, output_config, sort_order)
        VALUES (${wf.name}, ${wf.description}, ${wf.problem_type}, ${wf.active}, ${wf.color},
                ${JSON.stringify(wf.keywords)}, ${JSON.stringify(wf.data_steps)},
                ${JSON.stringify(wf.renderers)}, ${JSON.stringify(wf.output_config)}, ${wf.sort_order})`
    }
    log.info({ service: 'setup-pg' }, 'RCA workflow defaults seeded')
  }

  // Bootstrap admin
  const email    = process.env.ADMIN_EMAIL
  const password = process.env.ADMIN_PASSWORD
  const name     = process.env.ADMIN_NAME || 'Admin'
  if (email && password) {
    const existing = await sql`SELECT id FROM users WHERE email = ${email.toLowerCase()}`
    if (!existing.length) {
      const hash = await bcrypt.hash(password, 12)
      await sql`INSERT INTO users(email, name, password_hash, role)
        VALUES(${email.toLowerCase()}, ${name}, ${hash}, 'admin')
        ON CONFLICT(email) DO NOTHING`
      log.info({ service: 'setup-pg', email }, 'Admin account created from env vars')
    }
  }

  log.info({ service: 'setup-pg' }, 'Postgres schema ready')
}
