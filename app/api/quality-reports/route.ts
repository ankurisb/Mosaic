// Quality reports (NCR / 8D drafts): read one, approve or reject. Approval re-issues the document
// stamped with the approver; nothing is sent anywhere.
import { getSession } from '@/lib/auth'
import { setupDatabase } from '@/lib/setup'
import { getDb } from '@/lib/db'
export const runtime = 'nodejs'

export async function GET(req: Request) {
  const session = await getSession()
  if (!session) return Response.json({ error: 'Not signed in' }, { status: 401 })
  await setupDatabase()
  const id = new URL(req.url).searchParams.get('id')
  if (!id) return Response.json({ error: 'id required' }, { status: 400 })
  const rows = await getDb()`SELECT id, ref, report_type, status, title, part_number, characteristic, file_id, created_by, created_at, approved_by, approved_at FROM quality_reports WHERE id=${id}`
  if (!rows.length) return Response.json({ error: 'Not found' }, { status: 404 })
  return Response.json({ report: rows[0] })
}

export async function POST(req: Request) {
  const session = await getSession()
  if (!session) return Response.json({ error: 'Not signed in' }, { status: 401 })
  await setupDatabase()
  const { action, id } = await req.json() as { action?: string; id?: string }
  if (!id || (action !== 'approve' && action !== 'reject')) return Response.json({ error: 'id and action (approve|reject) required' }, { status: 400 })
  const { setReportStatus } = await import('@/lib/quality-report')
  const r = await setReportStatus(id, action === 'approve' ? 'approved' : 'rejected', { userId: session.id, userEmail: session.email, userRole: session.role })
  if (r.ok === false) return Response.json({ error: r.error }, { status: 400 })
  return Response.json(r)
}
