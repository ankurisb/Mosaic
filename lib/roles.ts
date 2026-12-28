// lib/roles.ts
// Mosaic user roles. Client-safe (no server imports) so UI and middleware can share it.
//
//   admin   — full control.
//   user    — uses Mosaic (chat, dashboards, reports) within the surfaces granted.
//   auditor — read-only inspection for an independent auditor or assessor. Sees the
//             admin configuration views (users, audit trail, data sources, guardrails,
//             retention, backups, usage, AI decision log, system health) but cannot
//             change anything: every write request (anything other than GET/HEAD/
//             OPTIONS) is refused centrally in middleware.ts, apart from signing in
//             and out and changing their own password. Secrets are never shown — the
//             read endpoints mask them for every non-admin. An auditor does not chat
//             or run queries against connected source systems (those are writes).

export const ROLES = ['admin', 'user', 'auditor'] as const
export type Role = (typeof ROLES)[number]

export function isRole(v: unknown): v is Role {
  return typeof v === 'string' && (ROLES as readonly string[]).includes(v)
}

/** May read the admin configuration views (admin, or auditor read-only). */
export function canViewAdmin(user: { role?: string } | null | undefined): boolean {
  return !!user && (user.role === 'admin' || user.role === 'auditor')
}

export function isAuditor(user: { role?: string } | null | undefined): boolean {
  return !!user && user.role === 'auditor'
}

export const ROLE_LABELS: Record<Role, string> = {
  admin: 'Admin',
  user: 'User',
  auditor: 'Auditor (read-only)',
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * Whether an auditor's request may proceed. Pure, so it is unit-tested and shared
 * by middleware. `action` is the JSON body's `action` field when the caller could
 * read it (only needed for the two POST endpoints that carry sign-in/out and own
 * password change).
 */
export function auditorRequestAllowed(method: string, pathname: string, action?: string | null): boolean {
  const m = method.toUpperCase()
  if (SAFE_METHODS.has(m)) return true
  if (m === 'POST' && pathname === '/api/auth') return action === 'signin' || action === 'signout'
  if (m === 'POST' && pathname === '/api/users') return action === 'changePassword'
  return false
}

/** Paths whose POST body must be read to decide (see auditorRequestAllowed). */
export function auditorNeedsAction(method: string, pathname: string): boolean {
  return method.toUpperCase() === 'POST' && (pathname === '/api/auth' || pathname === '/api/users')
}
