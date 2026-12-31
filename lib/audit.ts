// lib/audit.ts
// ISO 27001-compliant audit trail helper.
//
// Usage:
//   await audit(req, session, 'LOGIN', 'user:ankur@ugx.ai', 'success', { method: 'password' })
//   await audit(req, session, 'CONNECTION_CREATE', `connection:${id}`, 'success', { label, dialect })
//   await audit(null, null, 'LOGIN_FAILED', 'user:unknown@x.com', 'failure', { email, reason: 'bad_password' })
//
// Every event is hash-chained to the previous event (SHA-256).
// Deletions or modifications to any row break the chain and are detectable.

import { createHash } from 'crypto'
import { getDb } from './db'
import { log } from './logger'
import { jsonCol } from './json-col'

// ── Action constants ───────────────────────────────────────────────────────
export const AUDIT = {
  // Auth
  LOGIN:               'LOGIN',
  LOGOUT:              'LOGOUT',
  LOGIN_FAILED:        'LOGIN_FAILED',
  PASSWORD_CHANGE:     'PASSWORD_CHANGE',
  SESSION_EXPIRED:     'SESSION_EXPIRED',
  // Users
  USER_CREATE:         'USER_CREATE',
  USER_UPDATE:         'USER_UPDATE',
  USER_DELETE:         'USER_DELETE',
  USER_INVITE:         'USER_INVITE',
  USER_BAN:            'USER_BAN',
  USER_UNBAN:          'USER_UNBAN',
  USER_ROLE_CHANGE:    'USER_ROLE_CHANGE',
  // Data connections
  CONNECTION_CREATE:   'CONNECTION_CREATE',
  CONNECTION_UPDATE:   'CONNECTION_UPDATE',
  CONNECTION_DELETE:   'CONNECTION_DELETE',
  CREDENTIAL_VIEW:     'CREDENTIAL_VIEW',
  // Chat
  CHAT_START:          'CHAT_START',
  CHAT_DELETE:         'CHAT_DELETE',
  CHAT_BULK_MOVE:      'CHAT_BULK_MOVE',
  CHAT_EXPORT:         'CHAT_EXPORT',
  TOOL_CALL:           'TOOL_CALL',
  // MCP gateway — every call, every block, tool-list drift and admin policy changes
  MCP_CALL:            'MCP_CALL',
  MCP_BLOCKED:         'MCP_BLOCKED',
  MCP_TOOLS_DRIFT:     'MCP_TOOLS_DRIFT',
  MCP_POLICY_UPDATE:   'MCP_POLICY_UPDATE',
  // A write held for a person's approval, and that person's decision (kept apart from blocks and policy edits).
  MCP_APPROVAL_REQUESTED: 'MCP_APPROVAL_REQUESTED',
  MCP_APPROVAL_DECISION:  'MCP_APPROVAL_DECISION',
  RCA_TRIGGER:         'RCA_TRIGGER',
  // Copilot panel — agent-driven UI navigation (read-only intents, logged so the
  // "drive" trail is fully reconstructable alongside write actions).
  UI_ACTION:           'UI_ACTION',
  // API keys
  API_KEY_CREATE:      'API_KEY_CREATE',
  API_KEY_REVOKE:      'API_KEY_REVOKE',
  // Rules / notifications
  RULE_FIRE:           'RULE_FIRE',
  NOTIFICATION_SEND:   'NOTIFICATION_SEND',
  // Settings
  SETTINGS_UPDATE:     'SETTINGS_UPDATE',
  GUARDRAIL_UPDATE:    'GUARDRAIL_UPDATE',
  // Guardrail enforcement events (ISO 27001 A.9.4 access control logging)
  GUARDRAIL_BLOCK:     'GUARDRAIL_BLOCK',     // Access denied by guardrail rule
  DATA_ACCESS_DENY:    'DATA_ACCESS_DENY',    // Data source access denied
  // SSO role federation
  SSO_ROLE_ASSIGNED:   'SSO_ROLE_ASSIGNED',   // Keycloak group → Mosaic role assignment
  // Audit system itself
  AUDIT_LOG_VIEW:      'AUDIT_LOG_VIEW',
  AUDIT_LOG_EXPORT:    'AUDIT_LOG_EXPORT',
  CHAIN_VERIFY:        'CHAIN_VERIFY',
  AUDIT_PURGE:         'AUDIT_PURGE',
  // RCA workflows
  RCA_WORKFLOW_CREATE:   'RCA_WORKFLOW_CREATE',
  RCA_WORKFLOW_UPDATE:   'RCA_WORKFLOW_UPDATE',
  RCA_WORKFLOW_DELETE:   'RCA_WORKFLOW_DELETE',
  RCA_WORKFLOW_TOGGLE:   'RCA_WORKFLOW_TOGGLE',
  RCA_WORKFLOW_DUPLICATE:'RCA_WORKFLOW_DUPLICATE',
  // Guardrails
  GUARDRAIL_CREATE:      'GUARDRAIL_CREATE',
  GUARDRAIL_DELETE:      'GUARDRAIL_DELETE',
  GUARDRAIL_SETTINGS:    'GUARDRAIL_SETTINGS',
  // Notification channels
  CHANNEL_CREATE:        'CHANNEL_CREATE',
  CHANNEL_UPDATE:        'CHANNEL_UPDATE',
  CHANNEL_DELETE:        'CHANNEL_DELETE',
  // Notification rules
  RULE_CREATE:           'RULE_CREATE',
  RULE_UPDATE:           'RULE_UPDATE',
  RULE_DELETE:           'RULE_DELETE',
  RULE_TOGGLE:           'RULE_TOGGLE',
  // Notification groups
  GROUP_CREATE:          'GROUP_CREATE',
  GROUP_UPDATE:          'GROUP_UPDATE',
  GROUP_DELETE:          'GROUP_DELETE',
  // Remote support sessions
  SUPPORT_SESSION_START: 'SUPPORT_SESSION_START',
  SUPPORT_SESSION_END:   'SUPPORT_SESSION_END',
} as const

export type AuditAction = typeof AUDIT[keyof typeof AUDIT]
export type AuditOutcome = 'success' | 'failure' | 'error'

interface AuditActor {
  id?: string | null
  email?: string | null
  role?: string | null
  ip?: string | null
  sessionId?: string | null
}

// Extract actor IP from request headers
export function getActorIp(req: Request | null): string | null {
  if (!req) return null
  return (
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip') ||
    null
  )
}

// SHA-256 hash of a string
function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

// Build the payload string for hashing (deterministic field order)
function buildPayload(
  timestamp: string,
  actorId: string | null,
  actorEmail: string | null,
  action: string,
  resource: string,
  outcome: string,
  detail: string | null,
): string {
  return [timestamp, actorId ?? '', actorEmail ?? '', action, resource, outcome, detail ?? ''].join('|')
}

// ── Main audit() function ─────────────────────────────────────────────────
// Fire-and-forget safe — never throws, never blocks the caller.
//
// Writes are serialised through one in-process queue. Each event's prev_hash is
// the checksum of the event written immediately before it, so two events must
// never read the chain tip at the same time: when they did (parallel MCP calls,
// the nightly verify + purge), both linked to the same parent and the chain
// forked, which the checker reported as a break (first on 12 Oct 2026; 33
// forks by 28 Dec, no event altered). All writers live in this one Node
// process, so a promise queue is sufficient.
let writeQueue: Promise<void> = Promise.resolve()
let tipChecksum: string | null = null   // checksum of the last event this process wrote
let serialisedMarked = false

export function audit(
  req: Request | null,
  actor: AuditActor | null,
  action: AuditAction | string,
  resource: string,                    // format: "type:id" e.g. "connection:abc123"
  outcome: AuditOutcome = 'success',
  detail?: Record<string, unknown> | null,
): Promise<void> {
  const run = writeQueue.then(() => writeAuditEvent(req, actor, action, resource, outcome, detail))
  writeQueue = run.catch(() => {})
  return run
}

/** Current chain tip: the newest event that no other event links to. Read once per process. */
async function readTip(sql: ReturnType<typeof getDb>): Promise<string> {
  const rows = await sql`SELECT timestamp, prev_hash, checksum FROM audit_events` as { timestamp: string; prev_hash: string; checksum: string }[]
  if (!rows.length) return '0'
  const linked = new Set(rows.map(r => r.prev_hash))
  let tip: { timestamp: string; checksum: string } | null = null
  for (const r of rows) if (!linked.has(r.checksum) && (!tip || r.timestamp > tip.timestamp)) tip = r
  return tip?.checksum ?? '0'
}

async function writeAuditEvent(
  req: Request | null,
  actor: AuditActor | null,
  action: AuditAction | string,
  resource: string,
  outcome: AuditOutcome,
  detail?: Record<string, unknown> | null,
): Promise<void> {
  try {
    const sql = getDb()
    if (!serialisedMarked) {
      // Record when serialised writing began: forks before this are the known
      // historical ones; a fork after it fails verification.
      serialisedMarked = true
      const now = new Date().toISOString()
      await sql`INSERT INTO audit_settings (key, value, updated_at)
        SELECT 'chain_serialised_since', ${now}, ${now}
        WHERE NOT EXISTS (SELECT 1 FROM audit_settings WHERE key = 'chain_serialised_since')`.catch(() => {})
    }
    const actorIp = getActorIp(req)

    // Extract bare resource ID from "type:id" format
    const resourceId = resource.includes(':') ? resource.split(':').slice(1).join(':') : resource

    // Sanitise detail — strip sensitive fields
    const safeDetail = detail ? sanitiseDetail(detail) : null
    const detailStr = safeDetail ? JSON.stringify(safeDetail) : null

    // Previous event's checksum (cached after the first write in this process)
    const prevHash = tipChecksum ?? await readTip(sql)
    const timestamp = new Date().toISOString()

    // Build checksum = SHA-256(prevHash + payload)
    const payload = buildPayload(timestamp, actor?.id ?? null, actor?.email ?? null, action, resource, outcome, detailStr)
    const checksum = sha256(prevHash + payload)

    await sql`
      INSERT INTO audit_events
        (timestamp, actor_id, actor_email, actor_ip, actor_role, session_id,
         action, resource, resource_id, outcome, detail, prev_hash, checksum)
      VALUES
        (${timestamp}, ${actor?.id ?? null}, ${actor?.email ?? null},
         ${actorIp}, ${actor?.role ?? null}, ${actor?.sessionId ?? null},
         ${action}, ${resource}, ${resourceId}, ${outcome},
         ${detailStr}, ${prevHash}, ${checksum})`
    tipChecksum = checksum
  } catch (err) {
    tipChecksum = null // re-read the tip from the database next time
    // Audit must never crash the calling code
    log.error({ service: 'audit', err, action, resource }, 'Audit write failed')
  }
}

// ── Chain verification ────────────────────────────────────────────────────
export interface ChainVerifyResult {
  valid: boolean
  totalRows: number
  /** First problem found (kept for the UI and the CHAIN_VERIFY event). */
  brokenAt?: { id: string; timestamp: string; expected: string; got: string; reason: ChainBreakReason }
  /** Forks from concurrent writes before writes were serialised. Recorded, not failures. */
  historicalForks?: number
}
export type ChainBreakReason = 'modified' | 'missing_predecessor' | 'fork' | 'extra_root'

/**
 * Verifies the audit trail by following each event's link (prev_hash) rather
 * than timestamp order, so events written in the same millisecond verify
 * correctly. Fails when:
 *  - modified: an event's checksum is not SHA-256(prev_hash + its own fields);
 *  - missing_predecessor: an event links to a checksum no event has and that is
 *    not a recorded purge anchor (an event was deleted from the middle);
 *  - extra_root: more than one event starts a chain ('0');
 *  - fork: two events link to the same parent and the later one was written
 *    after writes were serialised (chain_serialised_since). Older forks are
 *    counted in historicalForks.
 * As with any hash chain, deleting the newest events is not detectable here.
 */
export async function verifyAuditChain(): Promise<ChainVerifyResult> {
  const sql = getDb()
  const rows = await sql`
    SELECT id, timestamp, actor_id, actor_email, action, resource, outcome, detail, prev_hash, checksum
    FROM audit_events ORDER BY timestamp ASC, id ASC` as Array<Record<string, string | null>>
  const settings = await getAuditSettings()
  const anchorSet = new Set(jsonCol<string[]>(settings.chain_anchors, []))
  const serialisedSince = settings.chain_serialised_since || null

  const checksums = new Set(rows.map(r => r.checksum!))
  const childrenSeen = new Map<string, number>()
  let roots = 0
  let historicalForks = 0
  const fail = (row: Record<string, string | null>, reason: ChainBreakReason, expected: string): ChainVerifyResult =>
    ({ valid: false, totalRows: rows.length, historicalForks, brokenAt: { id: row.id!, timestamp: row.timestamp!, expected, got: row.checksum!, reason } })

  for (const row of rows) {
    // detail may be auto-parsed as object by SQLite driver — re-stringify for hash consistency
    const detailForHash = row.detail == null
      ? null
      : typeof row.detail === 'string'
        ? row.detail
        : JSON.stringify(row.detail)
    const payload = buildPayload(row.timestamp!, row.actor_id ?? null, row.actor_email ?? null, row.action!, row.resource!, row.outcome!, detailForHash)
    const prev = row.prev_hash ?? ''
    const expected = sha256(prev + payload)
    if (expected !== row.checksum) return fail(row, 'modified', expected)

    if (prev === '0') {
      roots++
      if (roots > 1) return fail(row, 'extra_root', expected)
    } else if (!checksums.has(prev) && !anchorSet.has(prev)) {
      return fail(row, 'missing_predecessor', prev)
    }

    const seen = childrenSeen.get(prev) ?? 0
    if (seen > 0 && prev !== '0') {
      if (serialisedSince && row.timestamp! >= serialisedSince) return fail(row, 'fork', prev)
      historicalForks++
    }
    childrenSeen.set(prev, seen + 1)
  }
  return { valid: true, totalRows: rows.length, historicalForks }
}

// ── Sensitive field sanitiser ─────────────────────────────────────────────
// Strip fields that should never appear in audit logs
const SENSITIVE_KEYS = new Set(['password', 'password_hash', 'token', 'secret', 'key', 'api_key', 'access_token', 'refresh_token', 'client_secret', 'password_enc', 'secret_key_enc', 'ssh_key_enc'])

// A field named "key" is often a record identifier in tool arguments (Maximo wonum, asset number): keep a short
// value with no secret-like shape so the trail shows WHICH record was touched; anything long or random-looking
// (API keys, tokens) is still redacted.
export function looksLikeRecordId(v: unknown): boolean {
  if (typeof v === 'number') return true
  if (typeof v !== 'string') return false
  const s = v.trim()
  if (!s || s.length > 20) return false
  if (/^(sk|pk|ak|ghp|gho|xox[a-z]?|AKIA|eyJ)[-_A-Za-z0-9]/.test(s)) return false
  const classes = [/[a-z]/, /[A-Z]/, /\d/].filter(r => r.test(s)).length
  return !(s.length >= 12 && classes === 3)
}

function sanitiseDetail(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEYS.has(k.toLowerCase()) && !(k.toLowerCase() === 'key' && looksLikeRecordId(v))) {
      out[k] = '[REDACTED]'
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitiseDetail(v as Record<string, unknown>)
    } else {
      out[k] = v
    }
  }
  return out
}

// ── Retention policy ──────────────────────────────────────────────────────
// Purge events older than retention_days (default 365).
// Called nightly by the built-in scheduler.
// After purge, re-anchors the chain from the new oldest row.
export async function purgeOldAuditEvents(): Promise<{ purged: number; retentionDays: number }> {
  const sql = getDb()
  try {
    // Read retention policy
    const setting = await sql`SELECT value FROM audit_settings WHERE key = 'retention_days' LIMIT 1`
    const retentionDays = parseInt((setting[0] as { value: string } | undefined)?.value || '365')
    const cutoff = new Date(Date.now() - retentionDays * 86400_000).toISOString()

    // Count before delete
    const countRows = await sql`SELECT COUNT(*) as cnt FROM audit_events WHERE timestamp < ${cutoff}`
    const purged = Number((countRows[0] as { cnt: string })?.cnt || 0)

    if (purged > 0) {
      // Checksums of purged events that surviving events link to. They are
      // recorded as anchors so verification still accepts those links, without
      // rewriting any surviving event (rewriting prev_hash would itself break
      // that event's checksum).
      const cut = await sql`
        SELECT DISTINCT c.prev_hash AS h FROM audit_events c
        JOIN audit_events p ON p.checksum = c.prev_hash
        WHERE p.timestamp < ${cutoff} AND c.timestamp >= ${cutoff}` as { h: string }[]
      if (cut.length) {
        const settings = await getAuditSettings()
        const anchors = jsonCol<string[]>(settings.chain_anchors, [])
        const merged = JSON.stringify([...new Set([...anchors, ...cut.map(r => r.h)])])
        const now = new Date().toISOString()
        await sql`INSERT INTO audit_settings (key, value, updated_at)
          SELECT 'chain_anchors', ${merged}, ${now}
          WHERE NOT EXISTS (SELECT 1 FROM audit_settings WHERE key = 'chain_anchors')`
        await sql`UPDATE audit_settings SET value = ${merged}, updated_at = ${now} WHERE key = 'chain_anchors'`
      }
      await sql`DELETE FROM audit_events WHERE timestamp < ${cutoff}`
      log.info({ service: 'audit', purged, retentionDays, cutoff }, 'Audit log purge complete')
    }

    // Record purge metadata
    await sql`UPDATE audit_settings SET value = ${new Date().toISOString()}, updated_at = ${new Date().toISOString()} WHERE key = 'last_purge_at'`
    await sql`UPDATE audit_settings SET value = ${String(purged)}, updated_at = ${new Date().toISOString()} WHERE key = 'last_purge_count'`

    // Write audit event for the purge itself (using internal actor)
    await audit(null, { email: 'system', role: 'system' }, AUDIT.AUDIT_PURGE, 'audit_log:purge', 'success', { purged, retentionDays, cutoff })

    return { purged, retentionDays }
  } catch (err) {
    log.error({ service: 'audit', err }, 'Audit purge failed')
    return { purged: 0, retentionDays: 365 }
  }
}

// ── Scheduled chain integrity check ──────────────────────────────────────
// Run daily. Writes CHAIN_VERIFY event with result so auditors can see
// integrity checks in the log itself.
export async function scheduledChainVerify(): Promise<void> {
  const sql = getDb()
  try {
    const setting = await sql`SELECT value FROM audit_settings WHERE key = 'chain_verify_enabled' LIMIT 1`
    const enabled = (setting[0] as { value: string } | undefined)?.value !== 'false'
    if (!enabled) return

    const result = await verifyAuditChain()

    // Write the verify result into the audit log
    await audit(null, { email: 'system', role: 'system' }, AUDIT.CHAIN_VERIFY, 'audit_log:integrity', result.valid ? 'success' : 'failure', {
      totalRows: result.totalRows,
      brokenAt: result.brokenAt || null,
      historicalForks: result.historicalForks ?? 0,
    })

    // Update last_chain_verify_at metadata
    await sql`UPDATE audit_settings SET value = ${new Date().toISOString()}, updated_at = ${new Date().toISOString()} WHERE key = 'last_chain_verify_at'`
    await sql`UPDATE audit_settings SET value = ${result.valid ? 'true' : 'false'}, updated_at = ${new Date().toISOString()} WHERE key = 'last_chain_verify_ok'`

    if (!result.valid) {
      log.error({ service: 'audit', brokenAt: result.brokenAt }, 'AUDIT CHAIN INTEGRITY FAILURE — log may have been tampered with')
    } else {
      log.info({ service: 'audit', totalRows: result.totalRows }, 'Scheduled chain verify passed')
    }
  } catch (err) {
    log.error({ service: 'audit', err }, 'Scheduled chain verify failed')
  }
}

// ── Get retention settings for display ───────────────────────────────────
// Values may come back already JSON-decoded by the SQLite layer (chain_anchors); read those with jsonCol.
export async function getAuditSettings(): Promise<Record<string, string>> {
  const sql = getDb()
  try {
    const rows = await sql`SELECT key, value FROM audit_settings` as { key: string; value: string }[]
    return Object.fromEntries(rows.map(r => [r.key, r.value]))
  } catch { return {} }
}
