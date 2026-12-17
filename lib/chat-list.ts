// lib/chat-list.ts
// ---------------------------------------------------------------------------
// Query builder for the All chats page — built for 10k chats per user:
//   • no COUNT(*) over messages (cached stats on conversations, lib/chat-index.ts)
//   • keyset paging for browsing (stable under inserts, no OFFSET scans)
//   • full-text search (FTS5 on SQLite, tsvector on Postgres), ranked, with a
//     highlighted snippet from the best-matching message/title
// Pure SQL assembly lives here so it can be unit-tested without a database.
// ---------------------------------------------------------------------------

export type ChatSort = 'relevance' | 'recent' | 'oldest' | 'az'
export interface ChatListParams {
  userId: string
  q?: string
  folder?: string | null        // folder id | 'none' (unfiled) | undefined (all)
  from?: string | null          // YYYY-MM-DD (updated_at >=)
  to?: string | null            // YYYY-MM-DD (updated_at <  to + 1 day)
  chart?: boolean
  research?: boolean
  sort?: ChatSort
  cursor?: string | null
  limit?: number
}

export const PAGE_SIZE = 50
const ISO_D = /^\d{4}-\d{2}-\d{2}$/

export function encodeCursor(v: unknown[]): string { return Buffer.from(JSON.stringify(v)).toString('base64url') }
export function decodeCursor(c: string | null | undefined): unknown[] | null {
  if (!c) return null
  try { const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')); return Array.isArray(v) ? v : null } catch { return null }
}

function nextDay(d: string): string { return new Date(Date.parse(d + 'T00:00:00Z') + 86_400_000).toISOString().slice(0, 10) }

/** Shared WHERE fragments for filters (always scoped to the user). */
export function filterClause(p: ChatListParams, alias = 'c'): { sql: string; params: unknown[] } {
  const w: string[] = [`${alias}.user_id = ?`]; const params: unknown[] = [p.userId]
  if (p.folder === 'none') w.push(`${alias}.folder_id IS NULL`)
  else if (p.folder) { w.push(`${alias}.folder_id = ?`); params.push(p.folder) }
  if (p.from && ISO_D.test(p.from)) { w.push(`${alias}.updated_at >= ?`); params.push(p.from) }
  if (p.to && ISO_D.test(p.to)) { w.push(`${alias}.updated_at < ?`); params.push(nextDay(p.to)) }
  if (p.chart) w.push(`${alias}.has_chart = 1`)
  if (p.research) w.push(`${alias}.has_research = 1`)
  return { sql: w.join(' AND '), params }
}

const COLS = `c.id, c.title, c.folder_id, f.name AS folder_name, c.created_at, c.updated_at,
  c.message_count, c.has_chart, c.has_research`

/** Browse (no search): keyset-paged by the chosen sort. */
export function browseQuery(p: ChatListParams): { sql: string; params: unknown[]; keyOf: (r: Record<string, unknown>) => unknown[] } {
  const sort = p.sort || 'recent'
  const limit = Math.min(Math.max(p.limit || PAGE_SIZE, 1), 200)
  const f = filterClause(p)
  const params = [...f.params]
  let where = f.sql
  const cur = decodeCursor(p.cursor)
  const [col, dir] = sort === 'az' ? ['c.title', 'ASC'] : sort === 'oldest' ? ['c.updated_at', 'ASC'] : ['c.updated_at', 'DESC']
  if (cur && cur.length === 2) {
    const op = dir === 'ASC' ? '>' : '<'
    where += ` AND (${col} ${op} ? OR (${col} = ? AND c.id ${op} ?))`
    params.push(cur[0], cur[0], cur[1])
  }
  const sql = `SELECT ${COLS} FROM conversations c LEFT JOIN chat_folders f ON f.id = c.folder_id
    WHERE ${where} ORDER BY ${col} ${dir}, c.id ${dir} LIMIT ${limit + 1}`
  const keyOf = (r: Record<string, unknown>) => [sort === 'az' ? r.title : r.updated_at, r.id]
  return { sql, params, keyOf }
}

/** Search (SQLite FTS5): best-ranked hit per chat, then filters, then sort. Offset-paged (≤ 2000 hits). */
export function searchQuerySqlite(p: ChatListParams, fts: string): { sql: string; params: unknown[] } {
  const limit = Math.min(Math.max(p.limit || PAGE_SIZE, 1), 200)
  const offset = Math.max(0, Number((decodeCursor(p.cursor) || [0])[0]) || 0)
  const f = filterClause(p)
  const order = p.sort === 'oldest' ? 'c.updated_at ASC' : p.sort === 'az' ? 'c.title ASC' : p.sort === 'recent' ? 'c.updated_at DESC' : 'h.rank ASC'
  // Filters (incl. user_id) are applied INSIDE the hits CTE so the hit cap counts only
  // this user's matching chats — otherwise other users' messages (or a folder filter
  // applied afterwards) could starve the result set.
  const fi = filterClause(p, 'c0')
  const sql = `WITH hits AS (
      SELECT x.conversation_id AS cid, bm25(chat_fts) AS rank,
             snippet(chat_fts, 0, '[[', ']]', '…', 14) AS snippet
      FROM chat_fts x JOIN conversations c0 ON c0.id = x.conversation_id
      WHERE chat_fts MATCH ? AND ${fi.sql} ORDER BY rank LIMIT 5000
    ), best AS (SELECT cid, MIN(rank) AS rank, snippet FROM hits GROUP BY cid)
    SELECT ${COLS}, h.snippet, h.rank FROM best h
      JOIN conversations c ON c.id = h.cid
      LEFT JOIN chat_folders f ON f.id = c.folder_id
    WHERE ${f.sql} ORDER BY ${order}, c.id LIMIT ${limit + 1} OFFSET ${offset}`
  return { sql, params: [fts, ...fi.params, ...f.params] }
}

/** Search (Postgres): tsvector over message text + titles. */
export function searchQueryPg(p: ChatListParams, q: string): { sql: string; params: unknown[] } {
  const limit = Math.min(Math.max(p.limit || PAGE_SIZE, 1), 200)
  const offset = Math.max(0, Number((decodeCursor(p.cursor) || [0])[0]) || 0)
  const f = filterClause(p)
  const order = p.sort === 'oldest' ? 'c.updated_at ASC' : p.sort === 'az' ? 'c.title ASC' : p.sort === 'recent' ? 'c.updated_at DESC' : 'h.rank DESC'
  const sql = `WITH tq AS (SELECT plainto_tsquery('simple', ?) AS q),
    hits AS (
      SELECT m.conversation_id AS cid, ts_rank(to_tsvector('simple', m.content), tq.q) AS rank,
             ts_headline('simple', m.content, tq.q, 'StartSel=[[,StopSel=]],MaxWords=18,MinWords=6') AS snippet
      FROM messages m JOIN conversations c1 ON c1.id = m.conversation_id, tq
      WHERE c1.user_id = ? AND to_tsvector('simple', m.content) @@ tq.q
      UNION ALL
      SELECT c2.id, ts_rank(to_tsvector('simple', c2.title), tq.q) + 1, c2.title
      FROM conversations c2, tq WHERE c2.user_id = ? AND to_tsvector('simple', c2.title) @@ tq.q
    ), best AS (SELECT DISTINCT ON (cid) cid, rank, snippet FROM hits ORDER BY cid, rank DESC)
    SELECT ${COLS}, h.snippet, h.rank FROM best h
      JOIN conversations c ON c.id = h.cid
      LEFT JOIN chat_folders f ON f.id = c.folder_id
    WHERE ${f.sql} ORDER BY ${order}, c.id LIMIT ${limit + 1} OFFSET ${offset}`
  return { sql, params: [q, p.userId, p.userId, ...f.params] }
}

/** Render a chat (messages already loaded) as Markdown for export. */
export function chatToMarkdown(c: { title: string; created_at?: string; updated_at?: string; folder_name?: string | null },
  msgs: Array<{ role: string; content: string; created_at?: string; tool_calls?: string | null }>): string {
  const out = [`## ${c.title}`, '', `_Created ${c.created_at || '?'} · updated ${c.updated_at || '?'}${c.folder_name ? ` · folder: ${c.folder_name}` : ''}_`, '']
  for (const m of msgs) {
    let tools = ''
    if (m.tool_calls) { try { const t = JSON.parse(m.tool_calls) as Array<{ name?: string }>; const names = [...new Set(t.map(x => x?.name).filter(Boolean))]; if (names.length) tools = ` _(tools: ${names.join(', ')})_` } catch { /* ignore */ } }
    out.push(`**${m.role === 'user' ? 'You' : 'Mosaic'}**${m.created_at ? ` · ${m.created_at}` : ''}${tools}`, '', m.content || '', '')
  }
  return out.join('\n')
}
