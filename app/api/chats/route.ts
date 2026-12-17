// GET /api/chats — the All chats page: search (title + message text), filters,
// sort and paging over every chat the user has (built for ~10k chats).
//   ?q=        full-text search (ranked; snippet with [[match]] markers)
//   ?folder=   <folder id> | none
//   ?from=&to= YYYY-MM-DD on last activity
//   ?chart=1   only chats with a chart/table   ?research=1 only Deep Research chats
//   ?sort=     relevance (search default) | recent (default) | oldest | az
//   ?cursor=   from the previous response's next_cursor
import { getSession } from '@/lib/auth'
import { queryRaw, isPostgres } from '@/lib/db'
import { browseQuery, searchQuerySqlite, searchQueryPg, encodeCursor, decodeCursor, PAGE_SIZE, type ChatSort } from '@/lib/chat-list'
import { ftsQuery } from '@/lib/chat-index'
export const runtime = 'nodejs'

export async function GET(req: Request) {
  const session = await getSession()
  if (!session) return Response.json({ error: 'Not signed in' }, { status: 401 })
  const u = new URL(req.url)
  const q = (u.searchParams.get('q') || '').trim().slice(0, 200)
  const sortRaw = u.searchParams.get('sort') as ChatSort | null
  const p = {
    userId: session.id, q,
    folder: u.searchParams.get('folder'),
    from: u.searchParams.get('from'), to: u.searchParams.get('to'),
    chart: u.searchParams.get('chart') === '1', research: u.searchParams.get('research') === '1',
    sort: (sortRaw && ['relevance', 'recent', 'oldest', 'az'].includes(sortRaw) ? sortRaw : (q ? 'relevance' : 'recent')) as ChatSort,
    cursor: u.searchParams.get('cursor'),
    limit: Math.min(Math.max(Number(u.searchParams.get('limit')) || PAGE_SIZE, 1), PAGE_SIZE),
  }
  const t0 = Date.now()
  try {
    if (q) {
      let rows: Record<string, unknown>[]
      if (isPostgres()) { const s = searchQueryPg(p, q); rows = await queryRaw(s.sql, s.params) }
      else {
        const fts = ftsQuery(q)
        if (!fts) return Response.json({ items: [], next_cursor: null })
        const s = searchQuerySqlite(p, fts); rows = await queryRaw(s.sql, s.params)
      }
      const more = rows.length > p.limit
      const offset = Number((decodeCursor(p.cursor) || [0])[0]) || 0
      return Response.json({ items: rows.slice(0, p.limit), next_cursor: more ? encodeCursor([offset + p.limit]) : null, ms: Date.now() - t0 })
    }
    const b = browseQuery(p)
    const rows = await queryRaw(b.sql, b.params)
    const more = rows.length > p.limit
    const items = rows.slice(0, p.limit)
    return Response.json({ items, next_cursor: more ? encodeCursor(b.keyOf(items[items.length - 1])) : null, ms: Date.now() - t0 })
  } catch (e) {
    return Response.json({ error: 'Could not load chats', detail: String(e).slice(0, 200) }, { status: 500 })
  }
}
