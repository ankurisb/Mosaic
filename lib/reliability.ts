// Answer reliability in production, from what every chat answer already stores (messages.tool_calls + content).
// No new logging: each assistant message is classified after the fact.
//
// Per answer: tool calls, wrong-request errors (error_kind usage, or text that says how the call was wrong),
// source errors (timeouts, refusals, servers down), stops by the per-turn breaker, the "not everything could be
// retrieved" line (lib/answer-honesty), and answers that admit they could not get something.
// A turn "failed" when a source error or a breaker stop was not followed by a success of the same tool, or the
// answer carries the not-retrieved line, or it says it could not retrieve something. Failed turns are exported
// as candidate cases for the chat release gate (evals/chat), so a failure seen once becomes a test.

import { isUsageError } from './tool-breaker'

export interface TurnIn { id: string; conversation_id: string; created_at: string; content: string; tool_calls: string | null; question?: string | null }
export interface TurnStat {
  id: string; conversation_id: string; created_at: string; question: string
  calls: number; usage_errors: number; source_errors: number; breaker_stops: number
  gap_note: boolean; admits_missing: boolean; unresolved: number; failed: boolean; reasons: string[]
}

const GAP = /_Not everything could be retrieved for this answer/
const ADMITS = /couldn['’]t (retrieve|get|fetch|open|read|reach|load)|could not (retrieve|get|fetch|open|read|reach|load)|unable to (retrieve|get|fetch|open|read|reach)|requested (them |it )?incorrectly|blocked for this turn/i

type Call = { name?: string; input?: Record<string, unknown>; result?: unknown }

function errOf(r: unknown): { text: string; kind?: string; skipped?: boolean; blocked?: boolean; rule?: string } | null {
  if (!r || typeof r !== 'object') return null
  const o = r as Record<string, unknown>
  if (typeof o.error !== 'string' || !o.error) return null
  return { text: o.error, kind: typeof o.error_kind === 'string' ? o.error_kind : undefined, skipped: o.skipped === true, blocked: o.blocked === true, rule: typeof o.rule === 'string' ? o.rule : undefined }
}

export function turnStat(m: TurnIn): TurnStat {
  let calls: Call[] = []
  try { const v = m.tool_calls ? JSON.parse(m.tool_calls) : []; if (Array.isArray(v)) calls = v } catch { /* unreadable: count none */ }
  let usage = 0, source = 0, stops = 0
  const last = new Map<string, boolean>()   // tool (+ inner MCP tool) → last attempt ok
  for (const c of calls) {
    const key = `${c.name}:${String(c.input?.tool_name ?? '')}:${String(c.input?.connection_id ?? '')}`
    const e = errOf(c.result)
    if (!e) { last.set(key, true); continue }
    if (e.blocked && /needs_approval/.test(e.rule || '')) continue
    if (e.skipped && /^Not run:/.test(e.text)) { stops++; last.set(key, false); continue }
    if (e.kind === 'usage' || (e.kind !== 'source' && isUsageError(e.text))) { usage++; if (!last.get(key)) last.set(key, false); continue }
    source++; last.set(key, false)
  }
  const unresolved = [...last.values()].filter(v => !v).length
  const gap = GAP.test(m.content || ''), admits = ADMITS.test(m.content || '')
  const reasons: string[] = []
  if (unresolved && (source || stops)) reasons.push(`${unresolved} lookup(s) never succeeded`)
  if (stops) reasons.push(`${stops} stopped after repeated failures`)
  if (gap) reasons.push('answer says not everything was retrieved')
  else if (admits) reasons.push('answer says it could not get something')
  return {
    id: m.id, conversation_id: m.conversation_id, created_at: m.created_at, question: String(m.question || '').slice(0, 400),
    calls: calls.length, usage_errors: usage, source_errors: source, breaker_stops: stops, gap_note: gap, admits_missing: admits,
    unresolved, failed: reasons.length > 0, reasons,
  }
}

export interface DayStat { date: string; turns: number; with_tools: number; failed: number; usage_errors: number; source_errors: number; breaker_stops: number; failed_rate: number }

export function byDay(turns: TurnStat[]): DayStat[] {
  const m = new Map<string, DayStat>()
  for (const t of turns) {
    const d = String(t.created_at).slice(0, 10)
    const s = m.get(d) || { date: d, turns: 0, with_tools: 0, failed: 0, usage_errors: 0, source_errors: 0, breaker_stops: 0, failed_rate: 0 }
    s.turns++; if (t.calls) s.with_tools++; if (t.failed) s.failed++
    s.usage_errors += t.usage_errors; s.source_errors += t.source_errors; s.breaker_stops += t.breaker_stops
    m.set(d, s)
  }
  return [...m.values()].map(s => ({ ...s, failed_rate: s.with_tools ? s.failed / s.with_tools : 0 })).sort((a, b) => a.date.localeCompare(b.date))
}

// Alert when the failed share of tool-using answers over the last 3 days is both above 10% and at least double
// the 14 days before (or above 25% outright). Needs at least 10 such answers in the window to say anything.
export function alertOf(days: DayStat[], today = new Date().toISOString().slice(0, 10)): { on: boolean; message?: string; recent_rate: number; prior_rate: number } {
  const t = Date.parse(today)
  const inWin = (d: string, from: number, to: number) => { const x = (t - Date.parse(d)) / 864e5; return x >= from && x < to }
  const sum = (ds: DayStat[]) => ds.reduce((a, d) => ({ n: a.n + d.with_tools, f: a.f + d.failed }), { n: 0, f: 0 })
  const r = sum(days.filter(d => inWin(d.date, 0, 3))), p = sum(days.filter(d => inWin(d.date, 3, 17)))
  const recent = r.n ? r.f / r.n : 0, prior = p.n ? p.f / p.n : 0
  const on = r.n >= 10 && ((recent > 0.1 && recent >= 2 * prior) || recent > 0.25)
  return { on, recent_rate: recent, prior_rate: prior, ...(on ? { message: `${Math.round(recent * 100)}% of answers that used data in the last 3 days could not get everything they needed (previous 2 weeks: ${Math.round(prior * 100)}%).` } : {}) }
}

// Failed turns as draft cases for evals/chat. The expected answer is left for a person to fill in: a failure says
// something went wrong, not what the right answer is.
export function asCases(turns: TurnStat[]) {
  return {
    suite: 'from-production', built: new Date().toISOString(), note: 'Draft cases from failed production answers. Fill in expect.all (or any/none) with the right answer before adding to a suite.',
    cases: turns.filter(t => t.failed && t.question).map(t => ({ id: `prod-${t.id.slice(0, 8).toLowerCase()}`, kind: 'from-production', question: t.question, expect: { all: [] }, seen: t.created_at, why_failed: t.reasons })),
  }
}
