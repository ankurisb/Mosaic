-- migrations/035_message_followups.sql
-- Follow-up suggestions shown as buttons under an assistant answer (lib/followups.ts): a JSON string[] of 2-3
-- answer-specific next questions. Nullable; NULL = none recorded (older messages show the generic buttons).
ALTER TABLE messages ADD COLUMN followups TEXT;
