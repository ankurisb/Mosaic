import { getSession } from '@/lib/auth'
import { getDb } from '@/lib/db'
export const runtime = 'nodejs'

// Chat list, paged so no chat is ever out of reach (the old LIMIT 100 hid older chats,
// and folders were filled from that capped list):
//   GET /api/conversations                → every chat filed in a folder + first page of unfiled chats
//   GET /api/conversations?cursor=<c>     → next page of unfiled chats (keyset on updated_at, id)
//   GET /api/conversations?q=<text>       → search ALL the user's chats by title and message text
// Response: { conversations, next_cursor: string | null }
const PAGE = 50

type Row = { id: string; title: string; folder_id: string | null; created_at: string; updated_at: string; message_count: number }

function encodeCursor(r: Row): string { return Buffer.from(JSON.stringify([r.updated_at, r.id])).toString('base64url') }
function decodeCursor(c: string): [string, string] | null {
  try { const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')); return Array.isArray(v) && v.length === 2 ? [String(v[0]), String(v[1])] : null } catch { return null }
}

export async function GET(req: Request) {
  const session = await getSession()
  if (!session) return Response.json({ error: 'Not signed in' }, { status: 401 })
  const sql = getDb()
  const url = new URL(req.url)
  const q = (url.searchParams.get('q') || '').trim().slice(0, 100)
  const cursorRaw = url.searchParams.get('cursor')

  if (q) {
    // Escape LIKE wildcards so a search for "50%" means the literal text.
    const like = `%${q.toLowerCase().replace(/[\\%_]/g, m => '\\' + m)}%`
    const rows = await sql`
      SELECT c.id, c.title, c.folder_id, c.created_at, c.updated_at, COUNT(m.id) AS message_count
      FROM conversations c
      LEFT JOIN messages m ON m.conversation_id = c.id
      WHERE c.user_id = ${session.id}
        AND (LOWER(c.title) LIKE ${like} ESCAPE '\\'
             OR EXISTS (SELECT 1 FROM messages x WHERE x.conversation_id = c.id AND LOWER(x.content) LIKE ${like} ESCAPE '\\'))
      GROUP BY c.id
      ORDER BY c.updated_at DESC
      LIMIT 100` as Row[]
    return Response.json({ conversations: rows, next_cursor: null, search: true })
  }

  const cur = cursorRaw ? decodeCursor(cursorRaw) : null
  // Unfiled chats, newest first, one page (+1 to know whether more exist).
  const page = (cur
    ? await sql`
        SELECT c.id, c.title, c.folder_id, c.created_at, c.updated_at, COUNT(m.id) AS message_count
        FROM conversations c LEFT JOIN messages m ON m.conversation_id = c.id
        WHERE c.user_id = ${session.id} AND c.folder_id IS NULL
          AND (c.updated_at < ${cur[0]} OR (c.updated_at = ${cur[0]} AND c.id < ${cur[1]}))
        GROUP BY c.id ORDER BY c.updated_at DESC, c.id DESC LIMIT ${PAGE + 1}`
    : await sql`
        SELECT c.id, c.title, c.folder_id, c.created_at, c.updated_at, COUNT(m.id) AS message_count
        FROM conversations c LEFT JOIN messages m ON m.conversation_id = c.id
        WHERE c.user_id = ${session.id} AND c.folder_id IS NULL
        GROUP BY c.id ORDER BY c.updated_at DESC, c.id DESC LIMIT ${PAGE + 1}`) as Row[]
  const more = page.length > PAGE
  const unfiled = more ? page.slice(0, PAGE) : page
  const next_cursor = more ? encodeCursor(unfiled[unfiled.length - 1]) : null
  if (cur) return Response.json({ conversations: unfiled, next_cursor })

  // First load: every chat filed in a folder, however old, plus the first page.
  const filed = await sql`
    SELECT c.id, c.title, c.folder_id, c.created_at, c.updated_at, COUNT(m.id) AS message_count
    FROM conversations c LEFT JOIN messages m ON m.conversation_id = c.id
    WHERE c.user_id = ${session.id} AND c.folder_id IS NOT NULL
    GROUP BY c.id ORDER BY c.updated_at DESC` as Row[]
  const conversations = [...filed, ...unfiled].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
  return Response.json({ conversations, next_cursor })
}

export async function POST(req: Request) {
  const session = await getSession()
  if (!session) return Response.json({ error: 'Not signed in' }, { status: 401 })
  const { title } = await req.json()
  const sql = getDb()
  const rows = await sql`
    INSERT INTO conversations (user_id, title)
    VALUES (${session.id}, ${(title || 'New conversation').slice(0, 100)})
    RETURNING id, title, created_at, updated_at`
  return Response.json({ conversation: rows[0] })
}
