// lib/chat-index.ts
// ---------------------------------------------------------------------------
// Scale layer for chat history (target: 10k chats / ~200k messages per user).
//
//  • Full-text search
//      SQLite  → FTS5 table `chat_fts` (one row per message, rowid = messages.rowid;
//                one row per chat title, rowid = -conversations.rowid), kept in sync by
//                triggers — including the cascade delete when a chat is deleted.
//      Postgres→ GIN expression indexes on to_tsvector('simple', …) for message text and
//                titles; nothing to keep in sync.
//  • Cached per-chat stats on `conversations` so lists never COUNT(*) messages:
//      message_count, has_chart (a chart/table artifact was rendered), has_research
//      (a Deep Research run), last_message_at.
//  • Indexes for the All chats filters (folder, date).
//
// ensureChatIndex() is idempotent and runs at startup (lib/migrate-data.ts); the
// one-off backfill of existing chats is guarded by a kv flag.
// ---------------------------------------------------------------------------

import { getDb, isPostgres, getRawDb } from './db'
import { log } from './logger'

type Sql = ReturnType<typeof getDb>

const CHART_MARK = /"(render_chart|chart_artifact)"/
const RESEARCH_MARK = /"(deep_research|deep_diagnose)"/

/** Classify a message's tool_calls for the cached flags. */
export function messageFlags(toolCalls: unknown): { chart: boolean; research: boolean } {
  const s = typeof toolCalls === 'string' ? toolCalls : toolCalls == null ? '' : JSON.stringify(toolCalls)
  return { chart: CHART_MARK.test(s), research: RESEARCH_MARK.test(s) }
}

async function addColumn(sql: Sql, ddlSqlite: string, ddlPg: string) {
  const { queryRaw } = await import('./db')
  try { await queryRaw(isPostgres() ? ddlPg : ddlSqlite) } catch (e) {
    const m = String(e)
    if (!/duplicate column|already exists/i.test(m)) throw e
  }
  void sql
}

export async function ensureChatIndex(sql: Sql = getDb()): Promise<void> {
  await addColumn(sql, 'ALTER TABLE conversations ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE conversations ADD COLUMN IF NOT EXISTS message_count INTEGER NOT NULL DEFAULT 0')
  await addColumn(sql, 'ALTER TABLE conversations ADD COLUMN has_chart INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE conversations ADD COLUMN IF NOT EXISTS has_chart INTEGER NOT NULL DEFAULT 0')
  await addColumn(sql, 'ALTER TABLE conversations ADD COLUMN has_research INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE conversations ADD COLUMN IF NOT EXISTS has_research INTEGER NOT NULL DEFAULT 0')
  await addColumn(sql, 'ALTER TABLE conversations ADD COLUMN last_message_at TEXT', 'ALTER TABLE conversations ADD COLUMN IF NOT EXISTS last_message_at TEXT')
  await sql`CREATE INDEX IF NOT EXISTS idx_convs_user_folder ON conversations(user_id, folder_id, updated_at)`.catch(() => {})
  await sql`CREATE INDEX IF NOT EXISTS idx_convs_user_created ON conversations(user_id, created_at)`.catch(() => {})

  if (isPostgres()) {
    await sql`CREATE INDEX IF NOT EXISTS idx_messages_fts ON messages USING GIN (to_tsvector('simple', content))`.catch(() => {})
    await sql`CREATE INDEX IF NOT EXISTS idx_convs_title_fts ON conversations USING GIN (to_tsvector('simple', title))`.catch(() => {})
  } else {
    const db = getRawDb()
    if (db) {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS chat_fts USING fts5(
          body, conversation_id UNINDEXED, tokenize = 'unicode61 remove_diacritics 2'
        );
        CREATE TRIGGER IF NOT EXISTS chat_fts_msg_ai AFTER INSERT ON messages BEGIN
          INSERT INTO chat_fts(rowid, body, conversation_id) VALUES (new.rowid, new.content, new.conversation_id);
        END;
        CREATE TRIGGER IF NOT EXISTS chat_fts_msg_ad AFTER DELETE ON messages BEGIN
          DELETE FROM chat_fts WHERE rowid = old.rowid;
        END;
        CREATE TRIGGER IF NOT EXISTS chat_fts_msg_au AFTER UPDATE OF content ON messages BEGIN
          DELETE FROM chat_fts WHERE rowid = old.rowid;
          INSERT INTO chat_fts(rowid, body, conversation_id) VALUES (new.rowid, new.content, new.conversation_id);
        END;
        CREATE TRIGGER IF NOT EXISTS chat_fts_conv_ai AFTER INSERT ON conversations BEGIN
          INSERT INTO chat_fts(rowid, body, conversation_id) VALUES (-new.rowid, new.title, new.id);
        END;
        CREATE TRIGGER IF NOT EXISTS chat_fts_conv_au AFTER UPDATE OF title ON conversations BEGIN
          DELETE FROM chat_fts WHERE rowid = -old.rowid;
          INSERT INTO chat_fts(rowid, body, conversation_id) VALUES (-new.rowid, new.title, new.id);
        END;
        CREATE TRIGGER IF NOT EXISTS chat_fts_conv_ad AFTER DELETE ON conversations BEGIN
          DELETE FROM chat_fts WHERE rowid = -old.rowid;
        END;
      `)
    }
  }
  await backfillOnce(sql)
}

async function backfillOnce(sql: Sql) {
  const flag = 'chat_index_backfill_v1'
  await sql`CREATE TABLE IF NOT EXISTS app_flags (key TEXT PRIMARY KEY, done_at TEXT)`.catch(() => {})
  try {
    const done = await sql`SELECT key FROM app_flags WHERE key = ${flag}` as Array<{ key: string }>
    if (done.length) return
  } catch { /* table missing → just run */ }
  const t0 = Date.now()
  if (!isPostgres()) {
    const db = getRawDb()
    if (db) {
      db.exec(`
        DELETE FROM chat_fts;
        INSERT INTO chat_fts(rowid, body, conversation_id) SELECT rowid, content, conversation_id FROM messages;
        INSERT INTO chat_fts(rowid, body, conversation_id) SELECT -rowid, title, id FROM conversations;
      `)
    }
  }
  // Cached stats — one pass in SQL, flags from tool_calls text.
  await sql`UPDATE conversations SET
      message_count   = (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = conversations.id),
      last_message_at = (SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id = conversations.id),
      has_chart       = CASE WHEN EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conversations.id
                          AND (m.tool_calls LIKE '%"render_chart"%' OR m.tool_calls LIKE '%"chart_artifact"%')) THEN 1 ELSE 0 END,
      has_research    = CASE WHEN EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conversations.id
                          AND (m.tool_calls LIKE '%"deep_research"%' OR m.tool_calls LIKE '%"deep_diagnose"%')) THEN 1 ELSE 0 END`
  try {
    await sql`INSERT INTO app_flags (key, done_at) VALUES (${flag}, ${new Date().toISOString()})`
  } catch { /* ignore */ }
  log.info({ service: 'chat-index', ms: Date.now() - t0 }, 'Chat search index + stats backfilled')
}

/** Keep cached stats current — call after inserting a message. */
export async function noteMessageSaved(conversationId: string, toolCalls?: unknown): Promise<void> {
  const sql = getDb()
  const f = messageFlags(toolCalls)
  try {
    await sql`UPDATE conversations SET
        message_count = message_count + 1,
        last_message_at = ${new Date().toISOString().replace('T', ' ').slice(0, 19)},
        has_chart = CASE WHEN ${f.chart ? 1 : 0} = 1 THEN 1 ELSE has_chart END,
        has_research = CASE WHEN ${f.research ? 1 : 0} = 1 THEN 1 ELSE has_research END
      WHERE id = ${conversationId}`
  } catch { /* stats are advisory */ }
}

/** Turn free text into a safe FTS5 query: each word as a quoted prefix term, AND-ed. */
export function ftsQuery(q: string): string {
  const words = q.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_\-./]*/gu) || []
  return words.slice(0, 8).map(w => `"${w.replace(/"/g, '')}"*`).join(' ')
}
