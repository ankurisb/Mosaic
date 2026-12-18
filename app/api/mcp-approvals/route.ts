// Approval of MCP calls that change data. GET shows a request (any signed-in user — the requester
// sees "waiting for an administrator"); POST approves or rejects (administrators only). Approval
// runs exactly the recorded call, once, through every MCP guardrail.
import { getSession } from '@/lib/auth'
import { setupDatabase } from '@/lib/setup'
export const runtime = 'nodejs'

export async function GET(req: Request) {
  const session = await getSession()
  if (!session) return Response.json({ error: 'Not signed in' }, { status: 401 })
  await setupDatabase()
  const id = new URL(req.url).searchParams.get('id')
  if (!id) return Response.json({ error: 'id required' }, { status: 400 })
  const { getPendingMcp } = await import('@/lib/mcp-gateway')
  const p = await getPendingMcp(id)
  if (!p) return Response.json({ error: 'Not found' }, { status: 404 })
  return Response.json({ pending: p, can_approve: session.role === 'admin' })
}

export async function POST(req: Request) {
  const session = await getSession()
  if (!session) return Response.json({ error: 'Not signed in' }, { status: 401 })
  if (session.role !== 'admin') return Response.json({ error: 'Only an administrator can approve changes made through MCP.' }, { status: 403 })
  await setupDatabase()
  const { id, action } = await req.json() as { id?: string; action?: string }
  if (!id || (action !== 'approve' && action !== 'reject')) return Response.json({ error: 'id and action (approve|reject) required' }, { status: 400 })
  const { resolvePendingMcp } = await import('@/lib/mcp-gateway')
  const r = await resolvePendingMcp(id, action === 'approve', { userId: session.id, userEmail: session.email, userRole: session.role })
  return Response.json(r, { status: r.ok || r.status === 'rejected' ? 200 : 409 })
}
