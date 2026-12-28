import { NextRequest } from 'next/server'
import { getSession }  from '@/lib/auth'
import { runReport }   from '@/lib/report-runner'
export const runtime = 'nodejs'

// Runs a report now and returns the PDF itself for the browser to download.
// Mosaic keeps no copy (see lib/report-runner.ts); the run is recorded in
// report_instances. Errors come back as JSON.
export async function POST(req: NextRequest) {
  const session = await getSession()
  if (!session || session.role !== 'admin') {
    return Response.json({ error: 'Admin required' }, { status: 403 })
  }
  const { template_id } = await req.json()
  if (!template_id) return Response.json({ error: 'template_id required' }, { status: 400 })

  const result = await runReport(template_id, session.id, 'manual')
  if (!result.ok || !result.pdf_buffer) return Response.json({ error: result.error || 'No PDF produced' }, { status: 500 })

  const day = new Date().toISOString().slice(0, 10)
  return new Response(new Uint8Array(result.pdf_buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="report-${day}-${result.instance_id}.pdf"`,
      'Content-Length': String(result.pdf_buffer.length),
      'Cache-Control': 'no-store',
      'X-Report-Instance': String(result.instance_id || ''),
      'X-Sections-Rendered': String(result.sections_rendered ?? 0),
    },
  })
}
