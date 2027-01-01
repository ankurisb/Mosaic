// Event triggers on MCP sources (any connector): which tools of a connection may drive a trigger, and a dry run of
// a condition so the builder shows what the trigger will see (rows, fields, keys) before it is saved.
// Only tools the administrator allowed without approval qualify: a trigger polls every minute, unattended.
import { getSession } from '@/lib/auth'

export async function GET(req: Request) {
  const session = await getSession()
  if (!session || session.role !== 'admin') return Response.json({ error: 'Admin only' }, { status: 403 })
  const id = new URL(req.url).searchParams.get('connection_id') || ''
  if (!id) return Response.json({ error: 'connection_id required' }, { status: 400 })
  try {
    const { refreshTools } = await import('@/lib/mcp-gateway')
    const inv = await refreshTools(id)
    const tools = inv.tools.map(t => {
      const schema = (t.input_schema || {}) as { properties?: Record<string, { type?: string; description?: string }>; required?: string[] }
      return { name: t.name, description: String(t.description || '').slice(0, 300), rule: inv.policy[t.name] || 'unknown',
        args: Object.entries(schema.properties || {}).slice(0, 20).map(([k, v]) => ({ name: k, type: v?.type || 'any', required: (schema.required || []).includes(k), description: String(v?.description || '').slice(0, 120) })) }
    })
    return Response.json({ ok: true, tools: tools.filter(t => t.rule === 'allow'), not_allowed: tools.filter(t => t.rule !== 'allow').map(t => ({ name: t.name, rule: t.rule })) })
  } catch (e) {
    return Response.json({ error: `Could not read the tools of this connection: ${String(e instanceof Error ? e.message : e).slice(0, 300)}` }, { status: 502 })
  }
}

export async function POST(req: Request) {
  const session = await getSession()
  if (!session || session.role !== 'admin') return Response.json({ error: 'Admin only' }, { status: 403 })
  const cond = (await req.json().catch(() => ({})))?.condition as Record<string, unknown> | undefined
  if (!cond || cond.source_type !== 'mcp') return Response.json({ error: 'condition with source_type mcp required' }, { status: 400 })
  const { refreshTools } = await import('@/lib/mcp-gateway')
  const inv = await refreshTools(String(cond.source_id || '')).catch(() => null)
  const rule = inv?.policy[String(cond.tool_name || '')]
  if (rule !== 'allow') return Response.json({ ok: false, error: `${cond.tool_name || 'That tool'} is ${rule || 'not available'} on this connection. Only tools allowed without approval can trigger an agent.` })
  const { evaluateEventCondition } = await import('@/lib/agent-events')
  const { runTool } = await import('@/lib/tools')
  const ev = await evaluateEventCondition(cond, (name, input) => runTool(name, input, { userId: session.id, userEmail: session.email, userRole: session.role }))
  const first = ev.items?.[0] || null
  return Response.json({ ok: !ev.error, error: ev.error, rows: ev.rows, partial: !!ev.partial,
    fields: first ? Object.keys(first).slice(0, 40) : [], keys: ev.keys?.slice(0, 10), key_count: ev.keys?.length, met: ev.met, value: ev.value })
}
