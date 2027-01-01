-- Configurable guardrails for data sources (lib/source-limits.ts). Global values set by an admin in
-- Settings → Data sources → Limits; absent keys use the built-in default (or its environment variable).
CREATE TABLE IF NOT EXISTS source_limits (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT DEFAULT (datetime('now'))
);
-- Per-connection overrides of the per-source limits, as JSON ({"queries_per_source": 6, ...}). NULL = global values.
ALTER TABLE db_connections ADD COLUMN limits_json TEXT;
