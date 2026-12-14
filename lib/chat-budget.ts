// lib/chat-budget.ts
// Pure helpers for the chat agent loop's tool-call budget. Extracted so the
// phase logic is unit-testable away from the streaming loop.
//
// The loop gathers data via tools, then must produce a deliverable (prose, and
// often a built artifact like a PDF or chart). A single hard cap that flips the
// turn to "no tools" could cut a data-heavy report off AFTER gathering but
// BEFORE building — yielding an empty turn. So the budget has phases:
//   normal       — full tools, gather freely
//   approaching  — within 4 calls of the budget: nudge to wrap up, still full tools
//   build        — budget reached: allow ONLY deliverable tools (run_code /
//                  render_chart / render_map) so the report can still be built
//                  from data already gathered, within a small grace
//   synthesis    — past budget + grace: no tools, finish in prose (best effort)

export type TurnMode = 'normal' | 'approaching' | 'build' | 'synthesis'

/** Tools allowed to run during the 'build' phase — they produce deliverables,
 *  they don't gather new source data. */
export const BUILD_TOOL_NAMES: ReadonlySet<string> = new Set(['run_code', 'render_chart', 'render_map', 'build_dashboard'])

/** Parse CHAT_TOOL_CALL_BUDGET from env, clamped to [4, 200], default 40. */
export function parseToolBudget(env: string | undefined, def = 40): number {
  const v = parseInt(env || '', 10)
  return Number.isInteger(v) && v >= 4 && v <= 200 ? v : def
}

/** Decide the next turn's mode from how many tool calls have run so far. */
export function chatTurnMode(used: number, budget: number, grace: number): TurnMode {
  if (used >= budget + grace) return 'synthesis'
  if (used >= budget) return 'build'
  if (used >= budget - 4) return 'approaching'
  return 'normal'
}

/** Metadata/discovery tools: they read catalogues (cached server-side), not
 *  source data. Charging them like data queries let discovery-heavy turns burn
 *  most of the budget on re-listing endpoints (ASK runs: 28–39 calls, mostly
 *  list_operations). Only the first FREE_DISCOVERY_CHARGED of them per turn
 *  count toward the budget; the rest are free, under an absolute ceiling. */
export const DISCOVERY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'list_endpoints', 'list_operations', 'check_data_sources',
  'get_semantic_context', 'get_semantic_dictionary', 'list_semantic_sources',
])
export const DISCOVERY_CHARGED = 3

export interface ToolCharge {
  /** calls counted against the budget (drives chatTurnMode) */
  charged: number
  /** discovery calls seen so far this turn */
  discovery: number
  /** every call executed, charged or not (logged; bounded by the hard ceiling) */
  total: number
}

export function newToolCharge(): ToolCharge { return { charged: 0, discovery: 0, total: 0 } }

/** Account for one round of tool calls. Returns a NEW state (pure). */
export function chargeToolCalls(state: ToolCharge, toolNames: readonly string[]): ToolCharge {
  let { charged, discovery, total } = state
  for (const n of toolNames) {
    total++
    if (DISCOVERY_TOOL_NAMES.has(n)) {
      discovery++
      if (discovery <= DISCOVERY_CHARGED) charged++
    } else {
      charged++
    }
  }
  return { charged, discovery, total }
}

/** Absolute ceiling on executed calls (charged or free) so free discovery can't loop forever. */
export function hardCallCeiling(budget: number): number { return budget * 2 }
