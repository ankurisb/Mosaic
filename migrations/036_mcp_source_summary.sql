-- migrations/036_mcp_source_summary.sql
-- What an MCP source says it holds (its optional source_summary tool, e.g. the Maximo connector's discovered
-- business areas), shown to the model as a "Holds:" line so questions that don't name the system still reach it.
-- Refreshed at most every 6 hours (lib/mcp-gateway.ts sourceSummary). NULL = none offered or not yet read.
ALTER TABLE mcp_connections ADD COLUMN source_summary TEXT;
ALTER TABLE mcp_connections ADD COLUMN source_summary_at TEXT;
