// POST /api/chats/bulk — act on many chats at once (All chats page).
//   { action: 'move',   ids: string[], folder_id: string | null }   → file into a folder / unfile
//   { action: 'delete', ids: string[] }                              → delete chats + their files (audited)
//   { action: 'export', ids: string[], format?: 'md' | 'json' }      → download (≤ 500 chats)
// Every action is scoped to the signed-in user's own chats.
import { getSession } from '@/lib/auth'
import { getDb, queryRaw } from '@/lib/db'
import { audit, AUDIT } from '@/lib/audit'
import { deleteGeneratedFilesForConversation } from '@/lib/generated-files'
import { chatToMarkdown } from '@/lib/chat-list'
export const runtime = 'nodejs'

const MAX_IDS = 1000
const MAX_EXPORT = 500

export async function POST(req: Request) {
  const session = await getSession()
  if (!session) return Response.json({ error: 'Not signed in' }, { status: 401 })
  const body = await req.json().catch(() => ({})) as { action?: string; ids?: unknown; folder_id?: string | null; format?: string }
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(String))].slice(0, MAX_IDS) : []
  if (!ids.length) return Response.json({ error: 'No chats selected' }, { status: 400 })
  const sql = getDb()
  const ph = ids.map(() => '?').join(',')
  const owned = await queryRaw(`SELECT id, title, folder_id, created_at, updated_at FROM conversations WHERE user_id = ? AND id IN (${ph})`, [session.id, ...ids]) as Array<{ id: string; title: string; folder_id: string | null; created_at: string; updated_at: string }>
  const ownedIds = owned.map(r => r.id)
  if (!ownedIds.length) return Response.json({ error: 'No matching chats' }, { status: 404 })
  const actor = { id: session.id, email: session.email, role: session.role }
  const oph = ownedIds.map(() => '?').join(',')

  if (body.action === 'move') {
    const folder = body.folder_id || null
    if (folder) {
      const f = await sql`SELECT id FROM chat_folders WHERE id = ${folder} AND user_id = ${session.id}`
      if (!f.length) return Response.json({ error: 'Folder not found' }, { status: 404 })
    }
    await queryRaw(`UPDATE conversations SET folder_id = ? WHERE user_id = ? AND id IN (${oph})`, [folder, session.id, ...ownedIds])
    audit(req, actor, AUDIT.CHAT_BULK_MOVE, `folder:${folder ?? 'none'}`, 'success', { count: ownedIds.length })
    return Response.json({ ok: true, moved: ownedIds.length })
  }

  if (body.action === 'delete') {
    for (const id of ownedIds) { try { await deleteGeneratedFilesForConversation(id) } catch { /* best effort */ } }
    await queryRaw(`DELETE FROM conversations WHERE user_id = ? AND id IN (${oph})`, [session.id, ...ownedIds])
    // Deletes are audited (they weren't before — a mass delete left no trace).
    audit(req, actor, AUDIT.CHAT_DELETE, `conversations:${ownedIds.length}`, 'success', { count: ownedIds.length, ids: ownedIds.slice(0, 200), titles: owned.slice(0, 50).map(o => o.title) })
    return Response.json({ ok: true, deleted: ownedIds.length })
  }

  if (body.action === 'export') {
    const take = owned.slice(0, MAX_EXPORT)
    const tph = take.map(() => '?').join(',')
    const msgs = await queryRaw(`SELECT conversation_id, role, content, tool_calls, created_at FROM messages WHERE conversation_id IN (${tph}) ORDER BY created_at`, take.map(t => t.id)) as Array<{ conversation_id: string; role: string; content: string; tool_calls: string | null; created_at: string }>
    const folders = await sql`SELECT id, name FROM chat_folders WHERE user_id = ${session.id}` as Array<{ id: string; name: string }>
    const fname = new Map(folders.map(f => [f.id, f.name]))
    const byConv = new Map<string, typeof msgs>()
    for (const m of msgs) { const a = byConv.get(m.conversation_id) || []; a.push(m); byConv.set(m.conversation_id, a) }
    audit(req, actor, AUDIT.CHAT_EXPORT, `conversations:${take.length}`, 'success', { count: take.length, format: body.format === 'json' ? 'json' : 'md' })
    const stamp = new Date().toISOString().slice(0, 10)
    if (body.format === 'json') {
      const data = take.map(c => ({ ...c, folder: c.folder_id ? fname.get(c.folder_id) ?? null : null, messages: (byConv.get(c.id) || []).map(m => ({ role: m.role, content: m.content, created_at: m.created_at, tools: (() => { try { return (JSON.parse(m.tool_calls || '[]') as Array<{ name?: string }>).map(t => t?.name).filter(Boolean) } catch { return [] } })() })) }))
      return new Response(JSON.stringify({ exported_at: new Date().toISOString(), chats: data }, null, 2), { headers: { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="mosaic-chats-${stamp}.json"` } })
    }
    const md = [`# Mosaic chats export — ${stamp}`, '', `${take.length} chat${take.length === 1 ? '' : 's'}`, '']
      .concat(take.map(c => chatToMarkdown({ ...c, folder_name: c.folder_id ? fname.get(c.folder_id) ?? null : null }, byConv.get(c.id) || []))).join('\n')
    return new Response(md, { headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="mosaic-chats-${stamp}.md"` } })
  }

  return Response.json({ error: 'Unknown action' }, { status: 400 })
}
