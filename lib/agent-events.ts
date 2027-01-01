// lib/agent-events.ts
// Event-trigger evaluation for agents (trigger_type='event'). Pulls the decision logic
// OUT of the scheduler route so it is unit-testable in isolation.
//
// Semantics — EDGE-TRIGGERED with cooldown:
//   * The agent fires once on a false → true transition of its condition (a rising edge),
//     NOT every minute the condition stays true (that would be a notification storm).
//   * While the condition stays true, it does not re-fire.
//   * When the condition goes false again, the edge is re-armed.
//   * cooldown_sec suppresses a rising edge that lands within cooldown of the last fire
//     (anti-flap); the edge is still consumed so it won't fire until the next true→false→true.
import { extractRows, evaluateCondition, type CompareOp } from './condition-eval'

export interface EventCondition {
  source_type?: string        // 'database' | 'api' | 'mcp'
  source_id?: string
  query?: string
  saved_query_id?: string
  field?: string
  op?: CompareOp
  value?: number
  match_mode?: 'any' | 'first'
  cooldown_sec?: number
  // MCP sources (any connector: Maximo, Ignition, Litmus, OPC UA …): a read tool allowed without approval.
  tool_name?: string
  arguments?: Record<string, unknown>
  // 'threshold' (default): field op value. 'new_items': fires when the result holds records (by key_field) that
  // were not there at the previous check, e.g. a new emergency work order; the first check only takes a baseline.
  mode?: 'threshold' | 'new_items'
  key_field?: string
}

export interface EventState { lastState: number; lastAt: string | null }
export interface EventDecision { fire: boolean; nextState: number; reason: string }

/** Decide whether a freshly-evaluated condition should fire, given prior state. Pure. */
export function decideEventFire(met: boolean, state: EventState, nowMs: number, cooldownSec: number): EventDecision {
  if (!met) return { fire: false, nextState: 0, reason: 'condition_false' }
  if (state.lastState === 1) return { fire: false, nextState: 1, reason: 'still_true' }
  // Rising edge (0 → 1).
  if (cooldownSec > 0 && state.lastAt) {
    const elapsed = (nowMs - new Date(state.lastAt).getTime()) / 1000
    if (elapsed < cooldownSec) return { fire: false, nextState: 1, reason: 'cooldown' }
  }
  return { fire: true, nextState: 1, reason: 'transition' }
}

/** Evaluate an event condition's data against its threshold. Returns whether it is currently
 *  met plus a small snapshot. `exec` is the tool runner (injected for tests). */
export async function evaluateEventCondition(
  cond: EventCondition,
  exec: (name: string, input: Record<string, unknown>) => Promise<unknown>,
  resolveQuery?: (c: EventCondition) => Promise<string | undefined>,
): Promise<{ met: boolean; value: unknown; rows: number; error?: string; keys?: string[]; items?: Record<string, unknown>[]; partial?: boolean }> {
  let partial = false
  try {
    const srcType = cond.source_type || 'database'
    const srcId = cond.source_id
    const field = cond.mode === 'new_items' ? (cond.key_field || cond.field) : cond.field
    if (!srcId || !field) return { met: false, value: null, rows: 0, error: cond.mode === 'new_items' ? 'missing source_id or key_field' : 'missing source_id or field' }
    const query = (resolveQuery ? await resolveQuery(cond) : cond.query) || cond.query
    let data: unknown
    if (srcType === 'database') data = await exec('query_database', { connection_id: srcId, sql: query || `SELECT avg(${field}) AS ${field} FROM ${field}` })
    else if (srcType === 'api') data = await exec('call_api', { connection_id: srcId, method: 'GET', path: query || '' })
    else if (srcType === 'mcp') {
      if (!cond.tool_name) return { met: false, value: null, rows: 0, error: 'missing tool_name' }
      const r = await exec('query_mcp', { connection_id: srcId, tool_name: cond.tool_name, arguments: cond.arguments || {} }) as Record<string, unknown> | null
      if (r && typeof r === 'object' && (r.error || r.pending_approval || r.requires_approval)) return { met: false, value: null, rows: 0, error: String(r.error || 'the tool needs approval; triggers may only use read tools allowed without approval') }
      data = r && typeof r === 'object' && 'result' in r ? r.result : r
      if (r && typeof r === 'object' && r.incomplete_result) partial = true
    }
    else return { met: false, value: null, rows: 0, error: 'unsupported source_type: ' + srcType }
    const rows = extractRows(data)
    if (cond.mode === 'new_items') {
      const keys = [...new Set(rows.map(r => r?.[field]).filter(v => v != null && v !== '').map(String))]
      return { met: false, value: null, rows: rows.length, keys, items: rows, ...(partial ? { partial } : {}) }
    }
    const mode = cond.match_mode === 'any' ? 'any' : 'first'
    const res = evaluateCondition(rows, field, (cond.op || '<') as CompareOp, Number(cond.value), mode)
    return { met: res.met, value: res.matchedValue, rows: rows.length, items: rows.slice(0, 50), ...(partial ? { partial } : {}) }
  } catch (e) {
    return { met: false, value: null, rows: 0, error: e instanceof Error ? e.message : String(e) }
  }
}

/** 'new_items' mode: compare the keys now against the keys seen before. Pure.
 *  - no baseline yet (seen === null): take one, do not fire (the records already there are not news);
 *  - keys not seen before: fire with those; the seen set keeps the newest MAX_SEEN keys; in a cooldown they are
 *    held (not marked seen) and fire when it ends;
 *  - an error or a partial result never fires and never shrinks the baseline. */
export const MAX_SEEN = 2000
export function decideNewItems(keys: string[] | undefined, seen: string[] | null, opts: { error?: string; partial?: boolean; nowMs: number; lastAt: string | null; cooldownSec: number }):
  { fire: boolean; newKeys: string[]; nextSeen: string[] | null; reason: string } {
  if (opts.error || !keys) return { fire: false, newKeys: [], nextSeen: seen, reason: 'error' }
  if (seen === null) return { fire: false, newKeys: [], nextSeen: keys.slice(-MAX_SEEN), reason: 'baseline' }
  const had = new Set(seen)
  const fresh = keys.filter(k => !had.has(k))
  const nextSeen = [...seen, ...fresh].slice(-MAX_SEEN)
  if (!fresh.length) return { fire: false, newKeys: [], nextSeen, reason: 'nothing_new' }
  // In cooldown the new records are NOT marked seen: they start a run once the cooldown ends (held, not lost).
  if (opts.cooldownSec > 0 && opts.lastAt && (opts.nowMs - new Date(opts.lastAt).getTime()) / 1000 < opts.cooldownSec) return { fire: false, newKeys: fresh, nextSeen: seen, reason: 'cooldown' }
  return { fire: true, newKeys: fresh, nextSeen, reason: 'new_items' }
}

/** The run prompt for an event that fired: what happened and the records that triggered it (capped). */
export function eventPrompt(cond: EventCondition, info: { newKeys?: string[]; items?: Record<string, unknown>[]; value?: unknown; sourceLabel?: string }): string {
  const where = `${info.sourceLabel || cond.source_id}${cond.tool_name ? ` (${cond.tool_name})` : ''}`
  if (cond.mode === 'new_items') {
    const k = cond.key_field || cond.field || 'key'
    const keys = new Set(info.newKeys || [])
    const recs = (info.items || []).filter(r => keys.has(String(r?.[k]))).slice(0, 20)
    const body = JSON.stringify(recs).slice(0, 6000)
    return `Run now (event trigger): ${keys.size} new record(s) appeared in ${where}: ${[...keys].slice(0, 20).join(', ')}${keys.size > 20 ? ' …' : ''}. The records as the source gave them: ${body}. Carry out your task for these records and report the result.`
  }
  return `Run now (event trigger): in ${where}, ${cond.field} ${cond.op || '<'} ${cond.value} became true (value ${JSON.stringify(info.value)}). Carry out your task against the available data and report the result.`
}

/** The records a 'new_items' trigger has seen. The database layer may hand a JSON column back already parsed
 *  (an array) or as text; both are accepted. null = no baseline yet. */
export function parseSeen(v: unknown): string[] | null {
  if (v == null || v === '') return null
  if (Array.isArray(v)) return v.map(String)
  try { const p = JSON.parse(String(v)); return Array.isArray(p) ? p.map(String) : null } catch { return null }
}
