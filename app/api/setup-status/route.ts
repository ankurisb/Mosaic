import { getSession } from '@/lib/auth'
import { getDb } from '@/lib/db'
import { getKey } from '@/lib/keys'
import { isAiConfigured } from '@/lib/models'
import { canViewAdmin } from '@/lib/roles'
export const runtime = 'nodejs'

export interface SetupStatus {
  anthropicKey:    { done: boolean }
  /** True when this deployment declares it runs without AI (air-gapped). */
  aiDisabled:      boolean
  dataSource:      { done: boolean; count: number }
  users:           { done: boolean; count: number }
  notifications:   { done: boolean }
  allCriticalDone: boolean
  allDone:         boolean
}

export async function GET() {
  const session = await getSession()
  if (!canViewAdmin(session))
    return Response.json({ error: 'Admin only' }, { status: 403 })

  const sql = getDb()

  const [aiReady, aiEnabledRaw, dbConns, apiConns, userRows, notifRows] = await Promise.all([
    isAiConfigured(),
    getKey('AI_ENABLED'),
    sql`SELECT COUNT(*) as cnt FROM db_connections`.catch(() => [{ cnt: 0 }]),
    sql`SELECT COUNT(*) as cnt FROM api_connections`.catch(() => [{ cnt: 0 }]),
    sql`SELECT COUNT(*) as cnt FROM users WHERE role = 'user'`.catch(() => [{ cnt: 0 }]),
    sql`SELECT COUNT(*) as cnt FROM integration_channels WHERE active = true`.catch(() => [{ cnt: 0 }]),
  ])

  // Air-gapped / no-internet deployments run Mosaic without AI on purpose.
  // Treating an absent key as "incomplete setup" nagged those operators every
  // session about something they had deliberately chosen. AI_ENABLED='false'
  // turns that absence into a declared configuration, so the checklist can
  // legitimately complete. Absent flag = AI enabled (the default).
  const aiDisabled  = (aiEnabledRaw ?? '').toLowerCase() === 'false'
  const aiSatisfied = aiReady || aiDisabled

  const dbCount    = Number((dbConns[0]  as { cnt: number })?.cnt || 0)
  const apiCount   = Number((apiConns[0] as { cnt: number })?.cnt || 0)
  const userCount  = Number((userRows[0] as { cnt: number })?.cnt || 0)
  const notifCount = Number((notifRows[0] as { cnt: number })?.cnt || 0)

  const status: SetupStatus = {
    anthropicKey:    { done: aiReady },
    aiDisabled,
    dataSource:      { done: dbCount + apiCount > 0, count: dbCount + apiCount },
    users:           { done: userCount > 0, count: userCount },
    notifications:   { done: notifCount > 0 },
    allCriticalDone: aiSatisfied && (dbCount + apiCount > 0),
    allDone:         aiSatisfied && (dbCount + apiCount > 0) && userCount > 0 && notifCount > 0,
  }

  return Response.json(status)
}
