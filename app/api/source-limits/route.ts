// Settings → Data sources → Limits: Mosaic's guardrails on every data source (lib/source-limits.ts).
//   GET                          -> definitions, built-in/env defaults, saved global values, effective values
//   POST { values: {key: n|null} } -> save (admin); null/'' resets a key to its default. Audited.
import { getSession } from '@/lib/auth'
import { audit } from '@/lib/audit'
import { LIMIT_DEFS, baseLimits, getGlobalLimitValues, getLimits, saveGlobalLimits, invalidateLimitsCache } from '@/lib/source-limits'
export const runtime = 'nodejs'

export async function GET() {
  const session = await getSession()
  if (!session) return Response.json({ error: 'Not signed in' }, { status: 401 })
  invalidateLimitsCache()
  const base = baseLimits()
  const saved = await getGlobalLimitValues()
  const effective = await getLimits()
  return Response.json({
    defs: LIMIT_DEFS.map(d => ({ ...d, env_value: d.env && process.env[d.env] ? process.env[d.env] : null })),
    base, saved, effective,
  })
}

export async function POST(req: Request) {
  const session = await getSession()
  if (!session || session.role !== 'admin') return Response.json({ error: 'Admin only' }, { status: 403 })
  const body = await req.json().catch(() => ({})) as { values?: Record<string, unknown> }
  if (!body.values || typeof body.values !== 'object') return Response.json({ error: 'values required' }, { status: 400 })
  const before = await getLimits()
  const r = await saveGlobalLimits(body.values, session.email || session.id)
  const after = await getLimits()
  const changed = Object.fromEntries(Object.keys(after).filter(k => (after as Record<string, number>)[k] !== (before as Record<string, number>)[k]).map(k => [k, { from: (before as Record<string, number>)[k], to: (after as Record<string, number>)[k] }]))
  audit(req, { id: session.id, email: session.email, role: session.role }, 'SOURCE_LIMITS_UPDATE', 'settings:source_limits', r.rejected.length ? 'failure' : 'success', { changed, reset: r.reset, rejected: r.rejected })
  return Response.json({ ok: r.rejected.length === 0, ...r, effective: after })
}
