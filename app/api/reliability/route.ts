// Answer reliability (admin): daily failed-answer rate, wrong-request vs source errors, breaker stops, the worst
// recent answers, an alert, and ?format=cases to export failed answers as draft release-gate cases.
import { getSession } from '@/lib/auth'
import { queryRaw } from '@/lib/db'
import { canViewAdmin } from '@/lib/roles'
import { turnStat, byDay, alertOf, asCases, type TurnIn } from '@/lib/reliability'
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function GET(req: Request) {
  const session = await getSession()
  if (!canViewAdmin(session)) return Response.json({ error: 'Admin only' }, { status: 403 })
  const url = new URL(req.url)
  const days = Math.min(Math.max(parseInt(url.searchParams.get('days') || '17') || 17, 1), 90)
  const since = new Date(Date.now() - days * 864e5).toISOString().replace('T', ' ').slice(0, 19)
  // Assistant answers in the window, each with the user message just before it in the same conversation.
  const rows = await queryRaw(`
    SELECT a.id, a.conversation_id, a.created_at, a.content, a.tool_calls,
      (SELECT u.content FROM messages u WHERE u.conversation_id = a.conversation_id AND u.role = 'user' AND u.created_at <= a.created_at ORDER BY u.created_at DESC LIMIT 1) AS question
    FROM messages a WHERE a.role = 'assistant' AND a.created_at >= ? ORDER BY a.created_at ASC LIMIT 20000`, [since]) as unknown as TurnIn[]
  const turns = rows.map(turnStat)
  if (url.searchParams.get('format') === 'cases') {
    return new Response(JSON.stringify(asCases(turns), null, 1), { headers: { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="mosaic-failed-answers-cases.json"' } })
  }
  const series = byDay(turns)
  const worst = turns.filter(t => t.failed).sort((a, b) => (b.source_errors + b.breaker_stops) - (a.source_errors + a.breaker_stops) || b.created_at.localeCompare(a.created_at)).slice(0, 25)
    .map(t => ({ id: t.id, conversation_id: t.conversation_id, created_at: t.created_at, question: t.question.slice(0, 200), reasons: t.reasons, calls: t.calls, source_errors: t.source_errors, usage_errors: t.usage_errors }))
  const tot = turns.reduce((a, t) => ({ answers: a.answers + 1, with_tools: a.with_tools + (t.calls ? 1 : 0), failed: a.failed + (t.failed ? 1 : 0), usage_errors: a.usage_errors + t.usage_errors, source_errors: a.source_errors + t.source_errors, breaker_stops: a.breaker_stops + t.breaker_stops }),
    { answers: 0, with_tools: 0, failed: 0, usage_errors: 0, source_errors: 0, breaker_stops: 0 })
  return Response.json({ days, totals: tot, series, alert: alertOf(series), worst })
}
