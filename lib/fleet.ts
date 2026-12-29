// lib/fleet.ts
// ---------------------------------------------------------------------------
// Shared core for Mosaic's multi-agent orchestrators (lead → parallel read-only
// sub-agents → synthesis). Three orchestrators use it:
//   • Agents, execution:'orchestrated'   (lib/agent-runner.ts)
//   • Chat Deep Research                 (lib/research.ts)
//   • Chat Deep Diagnose                 (lib/diagnose.ts)
// Before this module they had drifted apart: Deep Research/Diagnose sub-agents
// had no data-discovery tools (check_data_sources / list_endpoints /
// list_operations), no fleet-wide budget and no catalog context, so on API
// sources they guessed paths and could route to the wrong system. One toolset,
// one discovery guide, one budget model and one catalog pre-pass now apply to all.
// ---------------------------------------------------------------------------

import { loadResolvableNodes, resolveEntities, catalogNote, plantScopes } from '@/lib/entity-resolve'

/** Read-only tools every sub-agent may use (never writes, run_code or recursion). */
export const FLEET_READ_TOOLS = new Set([
  // discovery + routing
  'check_data_sources', 'list_endpoints', 'list_operations', 'resolve_entity',
  // data
  'query_database', 'query_prism', 'call_api', 'read_file_server', 'query_airbyte', 'query_mcp',
  'combine_sources', 'run_statistical_analysis',
  // deterministic OEE / downtime / MTBF / energy from MCP machine tags (read-only)
  'compute_oee', 'screen_fleet_tags', 'query_kepware',
  // a Digest template run through the Digest engine (same figures as the scheduled Digest)
  'run_digest',
  // public sources
  'web_search', 'fetch_url',
])

/** How to find and reach data — identical guidance for every agent/sub-agent. */
export const DATA_DISCOVERY_GUIDE =
  `When a data tool needs a source, target an explicit configured source. ` +
  `If the task names a tenant, plant, line, machine or sensor, call resolve_entity first (unless a catalog note below already routes it) and query ONLY the system it resolves to — never route on wording. ` +
  `To discover sources, call check_data_sources — it returns every configured source with its id and status. ` +
  `For a REST/OData API source, that result also lists the source's connections, each with its own id and base_path; ` +
  `call_api takes a connection id (NOT the service id) plus a path, and reaches "base_url + base_path + your path". ` +
  `If you don't know the exact sub-path under a connection, call list_operations (service_id, optional base_path) to get the service's REAL callable GET paths from its spec/route map, then call_api one of them — do this instead of guessing paths that 404. ` +
  `For a trend from an endpoint that returns one day per call, use call_api's dates range (one call for up to 31 days) and match (e.g. the machine name) instead of sampling a few days. Analyse COMPLETE days — never today, which is partial. ` +
  `Never pass a service id to call_api, and never invent numbers — if you cannot reach the data, say so.`

export interface FleetLimits { max_steps: number; max_tool_calls: number; max_minutes: number; max_cost_usd: number }
export type FleetTrip = '' | 'step_limit' | 'time_limit' | 'cost_limit' | 'tool_call_limit'

/**
 * One budget shared by the WHOLE fleet (lead + every sub-agent + synthesis), so
 * parallel sub-agents can't collectively overshoot. Tool calls are reserved
 * atomically (check-then-increment, no await in between).
 */
export function makeFleetBudget(limits: FleetLimits, pricing: { input: number; output: number }, nowMs: () => number = () => Date.now()) {
  const start = nowMs()
  const deadline = start + limits.max_minutes * 60_000
  const b = { stepN: 0, toolCalls: 0, inTok: 0, outTok: 0 }
  const cost = () => b.inTok * pricing.input + b.outTok * pricing.output
  const trip = (): FleetTrip => {
    if (b.stepN >= limits.max_steps) return 'step_limit'
    if (nowMs() > deadline) return 'time_limit'
    if (cost() > limits.max_cost_usd) return 'cost_limit'
    if (b.toolCalls >= limits.max_tool_calls) return 'tool_call_limit'
    return ''
  }
  return {
    budget: b,
    cost,
    trip,
    step: () => { b.stepN++ },
    reserveTool: (): boolean => { if (b.toolCalls >= limits.max_tool_calls) return false; b.toolCalls++; return true },
    account: (usage?: { input_tokens?: number; output_tokens?: number } | null) => { b.inTok += usage?.input_tokens || 0; b.outTok += usage?.output_tokens || 0 },
    elapsedMs: () => nowMs() - start,
  }
}
export type FleetBudget = ReturnType<typeof makeFleetBudget>

/** Default fleet limits for interactive chat runs (Deep Research / Diagnose). */
export const CHAT_FLEET_LIMITS: FleetLimits = { max_steps: 60, max_tool_calls: 36, max_minutes: 8, max_cost_usd: 3 }

/**
 * Catalog context for a lead planner and its sub-agents: which named entities in
 * the question resolve to which system, plus the plants that hold data. Lets the
 * lead write concrete sub-tasks ("VMC-89 downtime in ASK, last 7 days") instead of
 * generic ones, and stops sub-agents querying the wrong system. Advisory: any
 * failure returns ''.
 */
export interface FleetPrefetch {
  exec: (name: string, input: Record<string, unknown>, ctx?: { userId: string; userEmail: string; userRole: string; conversationId?: string; allowedSources?: string[]; strictSources?: boolean }) => Promise<unknown>
  guardCtx: { userId: string; userEmail: string; userRole: string; conversationId?: string; allowedSources?: string[]; strictSources?: boolean }
}

/** Planner rules shared by every lead (sub-tasks gather evidence; the lead synthesises). */
export const PLANNER_RULES =
  ` Every sub-task must GATHER evidence — never create a "synthesis", "summary", "root-cause synthesis" or "recommendations" sub-task (the lead does that afterwards). ` +
  `Refer to systems, plants and machines by name only — never put ids in titles or briefs (they are shown to the user).`

/** Fair share of the fleet's tool calls per sub-agent, so early sub-agents can't starve later ones. */
export function perSubagentCap(fleetToolCalls: number, subagents: number, ceiling: number): number {
  return Math.max(3, Math.min(ceiling, Math.floor(fleetToolCalls / Math.max(1, subagents))))
}

export async function fleetContext(question: string, allowedSources?: string[], prefetch?: FleetPrefetch): Promise<string> {
  // Sources not harvested into the entity catalog (and MCP servers, which never are) were
  // invisible to research/diagnose/agent loops; list them all, whether or not the catalog has anything.
  // Every configured source (databases, APIs, PRISM, files, MCP), scoped to allowedSources — the
  // same directory chat has — plus the completeness rule. See lib/source-directory.ts.
  let dir = ''
  try { const { sourceDirectory } = await import('./source-directory'); dir = await sourceDirectory(allowedSources) } catch { /* best effort */ }
  return (await catalogContext(question, allowedSources, prefetch)) + dir
}

async function catalogContext(question: string, allowedSources?: string[], prefetch?: FleetPrefetch): Promise<string> {
  try {
    const { nodes, labels } = await loadResolvableNodes(allowedSources)
    if (!nodes.length) return ''
    const res = resolveEntities(question, nodes, labels)
    const routed = catalogNote(res).trim()
    const plants = plantScopes(nodes, labels).slice(0, 8).map(p => p.label)
    const parts: string[] = []
    if (routed) parts.push(routed)
    if (plants.length) parts.push(`Plants with data in Mosaic: ${plants.join('; ')}.`)
    // Discover ONCE for the whole fleet: without this every sub-agent spent its first two
    // tool calls on the same list_endpoints + list_operations (12 of a 36-call budget).
    if (prefetch) {
      const apiSvcs = [...new Set(res.matches.filter(m => m.source_type === 'api').map(m => m.source_id))].slice(0, 2)
      for (const sid of apiSvcs) {
        try {
          const [eps, ops] = await Promise.all([
            prefetch.exec('list_endpoints', { service_id: sid }, prefetch.guardCtx),
            prefetch.exec('list_operations', { service_id: sid }, prefetch.guardCtx),
          ])
          const compact = (v: unknown, n: number) => { const t = JSON.stringify(v); return t.length > n ? t.slice(0, n) + ' …[truncated]' : t }
          parts.push(`Pre-fetched for every sub-agent — API connections (use these connection ids with call_api): ${compact(eps, 2500)}
Callable GET paths (from list_operations; paths need a trailing slash): ${compact(ops, 5000)}
Do NOT call list_endpoints/list_operations again for this service — go straight to call_api.`)
        } catch { /* best effort */ }
      }
    }
    return parts.length ? `\n\nMosaic catalog context:\n${parts.join('\n')}\n` : ''
  } catch {
    return ''
  }
}

// ── Lead-directed analysis window ───────────────────────────────────────────
// The LEAD decides the time window from the question ("last week", "since the
// 3rd", a trend question, a snapshot question) — never a hard-coded 30 days —
// and every sub-agent works that exact window, so findings line up.

export interface AnalysisWindow { from: string; to: string; why: string }
export interface FleetPlan { window: AnalysisWindow | null; subtasks: Array<{ title: string; brief: string }> }

/** Today as YYYY-MM-DD in the deployment's local time (plants report local days). */
export function todayIso(now: Date = new Date()): string {
  const tz = process.env.MOSAIC_TZ || process.env.TZ || 'Asia/Kolkata'
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now) } catch { return now.toISOString().slice(0, 10) }
}

/** Planner instructions for choosing the window + the JSON shape the lead must return. */
export function windowPlannerRules(today: string): string {
  return ` Today is ${today}. Decide ONE analysis window for the whole team from the question: honour any explicit dates or phrases ("yesterday", "last week", "this month", "since 3 Dec"); otherwise pick what the question needs — a snapshot/"current status" question → the most recent complete day; a "why/underperforming/trend/pattern" question → a span long enough to show a pattern (typically the last 2–4 complete weeks). Windows end on the last COMPLETE day (never today). Use null only when the question is not about time-series operational data. ` +
    `Reply with ONLY a JSON object: {"window":{"from":"YYYY-MM-DD","to":"YYYY-MM-DD","why":"<short reason>"}|null,"subtasks":[{"title":"...","brief":"..."}]}. No prose.`
}

const ISO_D = /^\d{4}-\d{2}-\d{2}$/
/** Parse the lead's plan. Accepts the object form, or a bare subtasks array (older prompts). */
export function parseFleetPlan(txt: string, today: string): FleetPlan {
  const out: FleetPlan = { window: null, subtasks: [] }
  const t = String(txt || '')
  let obj: unknown = null
  try { const a = t.indexOf('{'), b = t.lastIndexOf('}'); if (a >= 0 && b > a) obj = JSON.parse(t.slice(a, b + 1)) } catch { obj = null }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !('subtasks' in (obj as object))) {
    try { const a = t.indexOf('['), b = t.lastIndexOf(']'); if (a >= 0 && b > a) obj = { subtasks: JSON.parse(t.slice(a, b + 1)) } } catch { /* keep */ }
  }
  // Salvage a plan cut off mid-JSON (token limit): keep every COMPLETE {"title","brief"} object
  // rather than silently falling back to one catch-all sub-agent.
  if (!obj || typeof obj !== 'object' || !Array.isArray((obj as { subtasks?: unknown }).subtasks)) {
    const items: Array<{ title: string; brief: string }> = []
    for (const m of t.matchAll(/\{\s*"title"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"brief"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g)) {
      try { items.push({ title: JSON.parse(`"${m[1]}"`), brief: JSON.parse(`"${m[2]}"`) }) } catch { /* skip */ }
    }
    const wm = /"window"\s*:\s*(\{[^{}]*\})/.exec(t)
    let win: unknown = null
    try { win = wm ? JSON.parse(wm[1]) : null } catch { win = null }
    if (items.length) obj = { window: win, subtasks: items }
  }
  const o = (obj || {}) as { window?: { from?: string; to?: string; why?: string } | null; subtasks?: Array<{ title?: string; brief?: string }> }
  if (Array.isArray(o.subtasks)) out.subtasks = o.subtasks.filter(s => s && s.title).map(s => ({ title: String(s.title), brief: String(s.brief || s.title) }))
  const w = o.window
  if (w && ISO_D.test(String(w.from)) && ISO_D.test(String(w.to))) {
    let from = String(w.from), to = String(w.to)
    if (to >= today) to = new Date(Date.parse(today + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10) // never today
    if (from > to) from = to
    out.window = { from, to, why: String(w.why || '').slice(0, 160) }
  }
  return out
}

/** Briefs and fallbacks keep the user's words whole (a 400-char cut once removed the last deliverable). */
export const BRIEF_MAX = 2000
export const PLANNER_MAX_TOKENS = 4000

/** Line every sub-agent gets so all findings cover the same period. */
export function windowDirective(w: AnalysisWindow | null): string {
  if (!w) return ''
  return `\n\nAnalysis window set by the lead (use EXACTLY this for every data query — with call_api dates {from:"${w.from}", to:"${w.to}"} for day-by-day endpoints): ${w.from} → ${w.to}${w.why ? ` (${w.why})` : ''}. Report findings for this window only.`
}
