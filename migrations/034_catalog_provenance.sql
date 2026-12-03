-- migrations/034_catalog_provenance.sql
-- Catalog-aware semantics: record WHERE a field's meaning came from, so Mosaic can reuse
-- (and visibly credit) the customer's existing catalog governance instead of re-deriving
-- every field with the LLM.
--   source         — 'catalog' (harvested column COMMENT/description/tag) | 'ai' (LLM
--                    proposed) | 'manual' (human). NULL on legacy rows reads as 'ai'.
--   tags           — JSON string[] of governance tags (Unity/Snowflake/BigQuery policy
--                    tags; empty for plain SQL comments).
--   classification — data classification the catalog exposes (PII/semantic class), if any.
-- All nullable → back-compatible; NULL means "not recorded".
ALTER TABLE semantic_descriptions ADD COLUMN source TEXT;
ALTER TABLE semantic_descriptions ADD COLUMN tags TEXT;
ALTER TABLE semantic_descriptions ADD COLUMN classification TEXT;
