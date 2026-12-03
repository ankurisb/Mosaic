-- migrations/033_schema_drift.sql
-- Schema-drift surfacing. Until now drift was only DETECTABLE (a schema fingerprint
-- + model_version were stored) but never shown, and it was computed only when an
-- admin clicked "Analyze with AI". These columns let drift be computed automatically
-- on every schema refresh and surfaced on the data-source page:
--   prev_fields  — the field list (JSON [{object_key,data_type}]) from the last
--                  introspection, so diffSchema() can compute added/removed/retyped
--                  (a hash alone can't say WHAT changed).
--   drift_added / drift_removed / drift_retyped — JSON string[] of object_keys that
--                  changed at the last detection; sticky until acknowledged.
--   drift_at     — ISO timestamp drift was last detected.
-- All nullable → back-compatible; NULL means "no state recorded / no outstanding drift".
ALTER TABLE semantic_sources ADD COLUMN prev_fields TEXT;
ALTER TABLE semantic_sources ADD COLUMN drift_added TEXT;
ALTER TABLE semantic_sources ADD COLUMN drift_removed TEXT;
ALTER TABLE semantic_sources ADD COLUMN drift_retyped TEXT;
ALTER TABLE semantic_sources ADD COLUMN drift_at TEXT;
