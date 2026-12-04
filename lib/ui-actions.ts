// lib/ui-actions.ts
// ---------------------------------------------------------------------------
// Navigation UI-action tool layer for the Copilot panel (Phase 0).
//
// These tools let the agent DRIVE the Mosaic session — move the main view,
// scope sources, open a dashboard/builder, apply a filter, point at something —
// the in-product version of the browser-driven workflow used in extreme testing.
//
// Design rules (grounded in the existing agent spine, see
// claude/mosaic-copilot-panel-design.md):
//   • Action-driving, NOT pixel-driving. Each tool returns a typed *client
//     intent* { ui_action, ... }; the panel/app-shell applies it and the UI
//     re-renders from resulting state. Deterministic, testable, auditable.
//   • NONE of these mutate the database. They are read-only navigation. Real
//     writes stay in the existing gated tools (build_dashboard, create_alert …).
//   • Security-critical invariant: scope_sources is INTERSECTED with the user's
//     allowedSources, so the agent can never widen a user's data scope. This
//     mirrors the allowedSources boundary enforced in runTool().
//   • They register in the same agent tool registry as data tools and inherit
//     guardrails, RBAC context and the audit trail (AUDIT.UI_ACTION).
// ---------------------------------------------------------------------------

import type Anthropic from '@anthropic-ai/sdk'

export type SideEffect = 'read-only' | 'reversible-write' | 'sensitive'

/** Context passed from the agent run — a subset of runTool's guardrailCtx. */
export interface UiActionCtx {
  userRole?: string
  /** The user's active data-scope. scope_sources is intersected with this.
   *  Empty/undefined means "no selection" => all sources allowed (mirrors runTool). */
  allowedSources?: string[]
}

/** A structured instruction for the client to apply to the main view. */
export interface UiIntent {
  ui_action: string
  [k: string]: unknown
}

export interface UiActionResult {
  ok: boolean
  /** The client intent to apply (present when ok). */
  intent?: UiIntent
  /** Human-readable note for the agent to relay (what it just did / asks). */
  note?: string
  error?: string
  /** scope_sources: ids removed because they fell outside the user's scope. */
  dropped_sources?: string[]
}

// The eight main-area destinations, matching AppShell's routes/section titles.
export const UI_VIEWS = [
  'dashboards', 'agents', 'reports', 'query-builder',
  'rules', 'assets', 'connectors', 'settings',
] as const
export type UiView = typeof UI_VIEWS[number]

export const BUILDER_TARGETS = ['dashboard', 'digest', 'alert', 'query'] as const
export type BuilderTarget = typeof BUILDER_TARGETS[number]

export const FILTER_OPS = ['=', '!=', '>', '>=', '<', '<='] as const
export type FilterOp = typeof FILTER_OPS[number]

// Side-effect class + RBAC requirement per tool. All navigation is read-only;
// RBAC is declared here so the registration layer can gate per role, and so the
// audit record carries the declared requirement.
export const UI_ACTION_META: Record<string, { side_effect: SideEffect; rbac: string }> = {
  open_view:      { side_effect: 'read-only', rbac: 'authenticated' },
  open_dashboard: { side_effect: 'read-only', rbac: 'dashboard:read' },
  scope_sources:  { side_effect: 'read-only', rbac: 'source:read' },
  apply_filter:   { side_effect: 'read-only', rbac: 'dashboard:read' },
  open_builder:   { side_effect: 'read-only', rbac: 'builder:read' },
  open_query:     { side_effect: 'read-only', rbac: 'source:read' },
  highlight:      { side_effect: 'read-only', rbac: 'authenticated' },
}

export const UI_ACTION_NAMES = Object.keys(UI_ACTION_META)

export function isUiAction(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(UI_ACTION_META, name)
}

export function sideEffectOf(name: string): SideEffect | undefined {
  return UI_ACTION_META[name]?.side_effect
}

// ── Tool definitions (Anthropic tool schema) ───────────────────────────────

export function uiActionTools(): Anthropic.Tool[] {
  return [
    {
      name: 'open_view',
      description:
        `Navigate the Mosaic main view to one of its top-level sections so the user sees it. ` +
        `Read-only: this only changes which screen is shown, it changes no data. Use it to take the ` +
        `user to the right place before you act (e.g. open "dashboards" before building one). ` +
        `View must be one of: ${UI_VIEWS.join(', ')}.`,
      input_schema: {
        type: 'object',
        properties: {
          view: { type: 'string', enum: [...UI_VIEWS], description: 'Which main-area section to show.' },
        },
        required: ['view'],
      },
    },
    {
      name: 'open_dashboard',
      description:
        `Open a specific saved dashboard in the main view. Read-only — nothing is changed. ` +
        `Provide dashboard_id when you know it (preferred), otherwise name and the client resolves it. ` +
        `Use after listing or building dashboards to show the user the result.`,
      input_schema: {
        type: 'object',
        properties: {
          dashboard_id: { type: 'string', description: 'The dashboard id, if known (preferred).' },
          name: { type: 'string', description: 'The dashboard name, if the id is not known.' },
        },
        required: [],
      },
    },
    {
      name: 'scope_sources',
      description:
        `Set the active data-source scope for this conversation — the sources the user's view and your ` +
        `subsequent queries focus on. Read-only and conversation-level (it does not change the user's ` +
        `permissions). You can only scope to sources the user is already allowed to see; any id outside ` +
        `their access is dropped and reported. Pass the full desired set of source ids.`,
      input_schema: {
        type: 'object',
        properties: {
          source_ids: {
            type: 'array', items: { type: 'string' },
            description: 'The data-source ids to scope to (the complete desired set).',
          },
        },
        required: ['source_ids'],
      },
    },
    {
      name: 'apply_filter',
      description:
        `Apply filters and/or a time range to the current main view (e.g. a dashboard). Read-only — it ` +
        `changes what is shown, not the underlying data. Provide field filters and/or a time window. ` +
        `Times are ISO-8601 strings; they drive the view's global time control.`,
      input_schema: {
        type: 'object',
        properties: {
          filters: {
            type: 'array',
            description: 'Field filters to apply.',
            items: {
              type: 'object',
              properties: {
                field: { type: 'string' },
                op: { type: 'string', enum: [...FILTER_OPS] },
                value: { description: 'The comparison value (string or number).' },
              },
              required: ['field', 'op', 'value'],
            },
          },
          time_from: { type: 'string', description: 'ISO-8601 start of the time window.' },
          time_to: { type: 'string', description: 'ISO-8601 end of the time window.' },
        },
        required: [],
      },
    },
    {
      name: 'open_builder',
      description:
        `Open the matching builder in the main view, optionally pre-seeded, so the user can see/edit a ` +
        `draft before anything is saved. Read-only (opening the builder saves nothing). target is one of: ` +
        `${BUILDER_TARGETS.join(', ')}. Pair this with the real write tool (e.g. build_dashboard) which ` +
        `carries its own confirm-before-save step.`,
      input_schema: {
        type: 'object',
        properties: {
          target: { type: 'string', enum: [...BUILDER_TARGETS], description: 'Which builder to open.' },
          seed: { type: 'object', description: 'Optional seed values to pre-fill the builder.' },
        },
        required: ['target'],
      },
    },
    {
      name: 'open_query',
      description:
        `Open the Query Builder on a specific data source, drop in a query, and run it — so the user ` +
        `sees the query and its results in the builder (where they can re-run, tweak and save it), not ` +
        `just in chat. Read-only: the Query Builder runs read-only (SELECT-only for databases, with a row ` +
        `limit). Prefer this over answering a "write/run a query" request only in chat. Fill query by source ` +
        `type: for a DATABASE give the SQL SELECT; for a FILE source give the file path/pattern; for a REST ` +
        `API give the full request path relative to the service base URL, including the base path and any ` +
        `query string (e.g. /api/monitoring/get-daily-summary/?limit=100) — omit query only to run the ` +
        `connection's default base call.`,
      input_schema: {
        type: 'object',
        properties: {
          source_id: { type: 'string', description: 'The data source (connection) id to query.' },
          query: { type: 'string', description: 'The SQL SELECT (database), file path (file), or full request path (REST API, e.g. /api/monitoring/get-daily-summary/?limit=100). Omit only to run an API connection\'s default call.' },
        },
        required: ['source_id'],
      },
    },
    {
      name: 'highlight',
      description:
        `Point the user at something already on screen — a panel or element — with an optional short note. ` +
        `Read-only; purely a visual pointer. Use it to direct attention (e.g. "this panel came back empty").`,
      input_schema: {
        type: 'object',
        properties: {
          panel_id: { type: 'string', description: 'Id of a panel to highlight.' },
          selector: { type: 'string', description: 'CSS/data selector for an element, if no panel_id.' },
          note: { type: 'string', description: 'Optional short note shown with the pointer.' },
        },
        required: [],
      },
    },
  ]
}

// ── Executor ────────────────────────────────────────────────────────────────
// Pure + synchronous: validates input, enforces the scope invariant, and returns
// a client intent. No DB, no network. The caller streams the intent over the
// existing SSE channel and writes AUDIT.UI_ACTION.

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

export function runUiAction(
  name: string,
  input: Record<string, unknown>,
  ctx: UiActionCtx = {},
): UiActionResult {
  switch (name) {
    case 'open_view': {
      const view = str(input.view)
      if (!view || !(UI_VIEWS as readonly string[]).includes(view)) {
        return { ok: false, error: `Unknown view. Choose one of: ${UI_VIEWS.join(', ')}.` }
      }
      return { ok: true, intent: { ui_action: 'open_view', view }, note: `Opened ${view}.` }
    }

    case 'open_dashboard': {
      const id = str(input.dashboard_id)
      const nm = str(input.name)
      if (!id && !nm) return { ok: false, error: 'Provide dashboard_id or name.' }
      const intent: UiIntent = { ui_action: 'open_dashboard' }
      if (id) intent.dashboard_id = id
      if (nm) intent.name = nm
      return { ok: true, intent, note: `Opening dashboard ${id || nm}.` }
    }

    case 'scope_sources': {
      const raw = Array.isArray(input.source_ids) ? input.source_ids : null
      if (!raw) return { ok: false, error: 'source_ids must be an array of source ids.' }
      // Normalise to unique non-empty strings, order-preserving.
      const want: string[] = []
      for (const v of raw) {
        const s = str(v)
        if (s && !want.includes(s)) want.push(s)
      }
      if (want.length === 0) return { ok: false, error: 'No valid source ids provided.' }

      // Security invariant: never widen the user's scope. Empty/undefined
      // allowedSources means "no selection => all allowed" (mirrors runTool).
      const allowed = ctx.allowedSources
      let final = want
      let dropped: string[] = []
      if (allowed && allowed.length > 0) {
        final = want.filter(id => allowed.includes(id))
        dropped = want.filter(id => !allowed.includes(id))
      }
      if (final.length === 0) {
        return {
          ok: false,
          error: 'None of those sources are within your access, so the scope was not changed.',
          dropped_sources: dropped,
        }
      }
      const res: UiActionResult = {
        ok: true,
        intent: { ui_action: 'scope_sources', source_ids: final },
        note: `Scoped to ${final.length} source${final.length === 1 ? '' : 's'}.`,
      }
      if (dropped.length > 0) {
        res.dropped_sources = dropped
        res.note += ` (${dropped.length} outside your access were skipped.)`
      }
      return res
    }

    case 'apply_filter': {
      const filtersIn = Array.isArray(input.filters) ? input.filters : []
      const filters: Array<{ field: string; op: FilterOp; value: unknown }> = []
      for (const f of filtersIn) {
        if (!f || typeof f !== 'object') continue
        const o = f as Record<string, unknown>
        const field = str(o.field)
        const op = str(o.op) as FilterOp | undefined
        if (!field || !op || !(FILTER_OPS as readonly string[]).includes(op)) continue
        if (o.value === undefined || o.value === null) continue
        filters.push({ field, op, value: o.value })
      }
      const time_from = str(input.time_from)
      const time_to = str(input.time_to)
      if (filters.length === 0 && !time_from && !time_to) {
        return { ok: false, error: 'Provide at least one valid filter or a time_from/time_to.' }
      }
      const intent: UiIntent = { ui_action: 'apply_filter' }
      if (filters.length) intent.filters = filters
      if (time_from) intent.time_from = time_from
      if (time_to) intent.time_to = time_to
      return { ok: true, intent, note: 'Applied view filters.' }
    }

    case 'open_builder': {
      const target = str(input.target) as BuilderTarget | undefined
      if (!target || !(BUILDER_TARGETS as readonly string[]).includes(target)) {
        return { ok: false, error: `Unknown builder target. Choose one of: ${BUILDER_TARGETS.join(', ')}.` }
      }
      const intent: UiIntent = { ui_action: 'open_builder', target }
      if (input.seed && typeof input.seed === 'object') intent.seed = input.seed
      return { ok: true, intent, note: `Opened the ${target} builder.` }
    }

    case 'open_query': {
      const source_id = str(input.source_id)
      if (!source_id) return { ok: false, error: 'Provide the source_id to query.' }
      // Same scope invariant as scope_sources: never query a source the user
      // can't already see. Empty/undefined allowedSources means all allowed.
      const allowed = ctx.allowedSources
      if (allowed && allowed.length > 0 && !allowed.includes(source_id)) {
        return { ok: false, error: 'That source is not within your access.' }
      }
      const intent: UiIntent = { ui_action: 'open_query', source_id }
      const query = str(input.query)
      if (query) intent.query = query
      return { ok: true, intent, note: 'Opened the Query Builder and ran the query.' }
    }

    case 'highlight': {
      const panel_id = str(input.panel_id)
      const selector = str(input.selector)
      if (!panel_id && !selector) return { ok: false, error: 'Provide panel_id or selector.' }
      const intent: UiIntent = { ui_action: 'highlight' }
      if (panel_id) intent.panel_id = panel_id
      if (selector) intent.selector = selector
      const note = str(input.note)
      if (note) intent.note = note
      return { ok: true, intent, note: note || 'Highlighted the element.' }
    }

    default:
      return { ok: false, error: `Unknown UI action: ${name}` }
  }
}

// ── Feature flag ─────────────────────────────────────────────────────────────
// The panel ships behind a flag so write-capable driving can be rolled out per
// tenant. Env-based, default OFF. The registration layer calls this before
// adding the nav tools to the agent, and the app-shell before rendering the panel.
export function copilotPanelEnabled(): boolean {
  const v = (process.env.COPILOT_PANEL || '').toLowerCase()
  return v === '1' || v === 'true' || v === 'on'
}
