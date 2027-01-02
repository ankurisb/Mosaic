'use client'
// components/CopilotPanel.tsx
// ---------------------------------------------------------------------------
// The docked, full-height right-side Copilot panel (Phase 1).
//
// A lean chat that talks to the SAME /api/chat endpoint as the main chat page
// (shared agent run), with ui_driving:true so the agent is given the read-only
// navigation tools. As actions stream back the panel renders a "what changed"
// trail and applies each ui_action intent through the state bridge, so the main
// view moves while the conversation stays put.
//
// Writes keep their existing gated flow: build_dashboard still streams a
// proposal the user confirms before anything is saved.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useRef, useState, type Key, type ReactNode } from 'react'
import { useCopilot, type UiIntent } from '@/lib/copilot-context'
import { usePathname } from 'next/navigation'

interface TrailItem { kind: 'tool' | 'ui'; name: string; note?: string; detail?: string; status: 'running' | 'done' | 'failed' }
// Mirror of the server's dashboard proposal (the fields we persist). The panel
// saves through the SAME /api/dashboards create_dashboard + add_panel path the
// main chat page uses — never by re-prompting the model to "save".
interface ProposalPanel {
  title: string; subtitle?: string; source_type: string; source_id: string; query: string
  chart_type: string; chart_config?: Record<string, unknown>
  suggested_grid?: { col: number; row: number; w: number; h: number }
  validation?: { cls: 'data' | 'empty' | 'error' | 'invalid' }
  readiness?: { ready: boolean }
}
interface Proposal {
  title?: string; description?: string; suggested_window?: string
  panels?: ProposalPanel[]
  entity?: Record<string, unknown>
  readiness?: { allReady: boolean }
}
// A drafted alert/rule the panel confirms, then POSTs to /api/integrations/rules.
interface RuleDraft { name?: string; watches?: string; condition?: string; checks_every?: string; notifies?: string; message_on_fire?: string }
interface RuleProposal { draft?: RuleDraft; commit?: Record<string, unknown> }
// A drafted digest the panel confirms, then POSTs to /api/reports create_template.
interface DigestDraft { name?: string; summarises?: string; schedule?: string; delivers_to?: string; kind?: string }
interface DigestProposal { draft?: DigestDraft; commit?: Record<string, unknown> }
// A drafted agent the panel confirms, then POSTs to /api/agents. SENSITIVE:
// always created inactive + manual trigger (the commit forces status:'paused').
interface AgentDraft { name?: string; goal?: string; focus_source?: string; tools?: string; status?: string; trigger?: string }
interface AgentProposal { draft?: AgentDraft; commit?: Record<string, unknown> }
// A drafted data-source onboarding. The card NAVIGATES to the pre-filled add-form;
// it never POSTs and never carries a credential. commit = { category, seed } where
// seed holds NON-SECRET fields only.
interface OnboardProposal { draft?: Record<string, unknown>; commit?: { category?: string; seed?: Record<string, unknown> } }
// A drafted API connector. The card saves a NON-SECRET draft via /api/services
// (saveApiSource, status:'draft'), then opens the API builder resumed on it — the
// user enters the key, probes the live API, refines, and publishes there. commit =
// { service, connections }; service.auth_config carries NO secret.
interface ConnectorDraft { label?: string; base_url?: string; auth_type?: string; endpoints?: string[] }
interface ConnectorProposal { draft?: ConnectorDraft; commit?: { service?: Record<string, unknown>; connections?: Array<Record<string, unknown>> } }
interface Msg {
  role: 'user' | 'assistant'; content: string; trail?: TrailItem[]
  proposal?: Proposal; saving?: boolean; savedId?: string; saveErr?: string
  rule?: RuleProposal; ruleSaving?: boolean; ruleSaved?: boolean; ruleSaveErr?: string
  digest?: DigestProposal; digestSaving?: boolean; digestSaved?: boolean; digestSaveErr?: string
  agent?: AgentProposal; agentSaving?: boolean; agentSaved?: boolean; agentSaveErr?: string
  onboard?: OnboardProposal
  connector?: ConnectorProposal; connectorSaving?: boolean; connectorSaveErr?: string
  failed?: string
  clarify?: { question: string; options: string[]; allow_best_guess: boolean }
}

const PANEL_W_KEY = 'mosaic.copilot.width'

// Friendly label for a trail entry.
// Present-continuous (while running) + past-tense (done) labels, so the trail
// reads like a live account of what Copilot is doing rather than one repeated word.
const TRAIL_VERBS: Record<string, [string, string]> = {
  query_database: ['Querying a source', 'Queried a source'],
  query_prism: ['Querying Prism', 'Queried Prism'],
  query_mcp: ['Querying MCP', 'Queried MCP'],
  query_airbyte: ['Querying Airbyte', 'Queried Airbyte'],
  call_api: ['Calling the API', 'Called the API'],
  resolve_entity: ['Looking up', 'Looked up'],
  ask_user: ['Asking you', 'Asked you'],
  list_endpoints: ['Listing endpoints', 'Listed endpoints'],
  list_operations: ['Listing operations', 'Listed operations'],
  check_data_sources: ['Checking data sources', 'Checked data sources'],
  combine_sources: ['Combining sources', 'Combined sources'],
  run_statistical_analysis: ['Running analysis', 'Ran analysis'],
  render_chart: ['Rendering a chart', 'Rendered a chart'],
  render_map: ['Rendering a map', 'Rendered a map'],
  run_code: ['Running code', 'Ran code'],
  draft_quality_report: ['Drafting quality report', 'Drafted quality report'],
  compute_oee: ['Computing OEE', 'Computed OEE'],
  query_kepware: ['Reading Kepware', 'Read Kepware'],
  web_search: ['Searching the web', 'Searched the web'],
  fetch_url: ['Fetching a page', 'Fetched a page'],
  diagnose_api_connection: ['Diagnosing the API', 'Diagnosed the API'],
  build_dashboard: ['Preparing a dashboard', 'Prepared a dashboard'],
  create_alert: ['Drafting an alert', 'Drafted an alert'],
  build_digest: ['Drafting a digest', 'Drafted a digest'],
  build_agent: ['Drafting an agent', 'Drafted an agent'],
  onboard_datasource: ['Setting up a connection', 'Set up a connection'],
  build_connector: ['Drafting a connector', 'Drafted a connector'],
}
const UI_LABELS: Record<string, string> = {
  open_view: 'Navigated', open_dashboard: 'Opened dashboard', open_builder: 'Opened builder',
  apply_filter: 'Applied filter', highlight: 'Pointed at an element', open_onboard: 'Opened the form',
  open_connector_builder: 'Opened the builder', open_query: 'Opened the query', scope_sources: 'Scoped sources',
}
// A short, human detail for a tool call, derived from its input — shows WHAT it
// acted on (an endpoint, a dashboard name) so repeated steps read distinctly.
function toolDetail(name: string, input: unknown): string | undefined {
  const o = (input && typeof input === 'object') ? input as Record<string, unknown> : null
  if (!o) return undefined
  const s = (v: unknown) => (typeof v === 'string' && v.trim()) ? v.trim() : ''
  switch (name) {
    case 'call_api': { const e = s(o.endpoint) || s(o.path) || s(o.operation); return e ? '· ' + e.split('?')[0] : undefined }
    case 'build_dashboard': case 'create_alert': case 'build_digest': case 'build_agent': {
      const t = s(o.name) || s(o.title); return t ? '“' + t + '”' : undefined }
    case 'build_connector': { const t = s(o.description); return t ? '· ' + t.slice(0, 40) : undefined }
    case 'resolve_entity': { const t = s(o.name); return t ? '“' + t.slice(0, 40) + '”' : undefined }
    case 'onboard_datasource': { const t = s(o.source_type); return t ? '· ' + t : undefined }
    case 'web_search': case 'fetch_url': { const t = s(o.query) || s(o.url); return t ? '· ' + t.slice(0, 44) : undefined }
    default: return undefined
  }
}
// Shown when a turn dies mid-stream — never the raw transport error.
const STREAM_LOST_MSG = 'Mosaic lost the connection while working on this — nothing was saved.'
// Mark a message failed and settle any trail steps still running.
function settleFailed(m: Msg, reason: string): Msg {
  return { ...m, failed: reason, trail: (m.trail || []).map(t => t.status === 'running' ? { ...t, status: 'failed' as const } : t) }
}
function trailLabel(it: TrailItem): string {
  if (it.kind === 'ui') return it.note || UI_LABELS[it.name] || it.name.replace(/_/g, ' ')
  const v = TRAIL_VERBS[it.name]
  const base = v ? (it.status === 'running' ? v[0] : v[1]) : it.name.replace(/_/g, ' ')
  const withDetail = it.detail ? `${base} ${it.detail}` : base
  return it.status === 'failed' ? `${withDetail} — failed` : withDetail
}

// A proposal panel is persistable when the server marked it ready, else when its
// validation shows it returned data (or is a legitimately empty series). Shared
// by the save path and the card's panel count so they never disagree (#3).
function panelIsReady(pn: ProposalPanel): boolean {
  return pn.readiness ? pn.readiness.ready : (!pn.validation || pn.validation.cls === 'data' || pn.validation.cls === 'empty')
}
function readyCount(p: Proposal): number {
  return Array.isArray(p.panels) ? p.panels.filter(panelIsReady).length : 0
}


export default function CopilotPanel() {
  const { open, setOpen, scopedSources, applyIntent } = useCopilot()
  const pathname = usePathname() || '/'
  // Phones: the panel takes the whole screen (a 320px side column would crush the
  // main view), and the floating launcher stays off the chat page, where it sat on
  // top of the composer and duplicated the chat itself.
  const [mobile, setMobile] = useState(false)
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 760px)')
    const on = () => setMobile(mq.matches)
    on(); mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [width, setWidth] = useState(384)
  // Which finished messages have their step trail expanded (settled trails collapse
  // to a one-line "N steps" summary; the live message always shows its current step).
  const [expandedTrails, setExpandedTrails] = useState<Set<number>>(() => new Set())
  const convId = useRef<string | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => { try { const w = Number(sessionStorage.getItem(PANEL_W_KEY)); if (w >= 320 && w <= 640) setWidth(w) } catch { /* ignore */ } }, [])
  useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight }, [msgs, open])

  // update the last assistant message in place
  const patchLast = useCallback((fn: (m: Msg) => Msg) => {
    setMsgs(prev => {
      const next = [...prev]
      for (let i = next.length - 1; i >= 0; i--) { if (next[i].role === 'assistant') { next[i] = fn(next[i]); break } }
      return next
    })
  }, [])

  const addTrail = useCallback((item: TrailItem) => {
    patchLast(m => ({ ...m, trail: [...(m.trail || []), item] }))
  }, [patchLast])

  const markTrailDone = useCallback((name: string, failed = false) => {
    patchLast(m => {
      const trail = [...(m.trail || [])]
      for (let i = trail.length - 1; i >= 0; i--) { if (trail[i].name === name && trail[i].status === 'running') { trail[i] = { ...trail[i], status: failed ? 'failed' : 'done' }; break } }
      return { ...m, trail }
    })
  }, [patchLast])

  const send = useCallback(async (text: string, base?: Msg[]) => {
    const content = text.trim()
    if (!content || busy) return
    setInput('')
    // base: a retry passes the messages BEFORE the failed pair, replacing it.
    const history: Msg[] = [...(base ?? msgs), { role: 'user', content }, { role: 'assistant', content: '' }]
    let gotDone = false
    setMsgs(history)
    setBusy(true)
    const ac = new AbortController(); abortRef.current = ac
    try {
      const res = await fetch('/api/chat', {
        method: 'POST', signal: ac.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // Send clean turn text; the server threads the real tool_use/tool_result
          // transcript back into history (matched by this content) so the model can
          // reason over prior tool results and never denies calls it made.
          messages: history.filter(m => m.content || m.role === 'user').map(m => ({ role: m.role, content: m.content })),
          conversation_id: convId.current || undefined,
          allowed_sources: scopedSources,
          ui_driving: true,
        }),
      })
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Request failed')
      const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = ''
      while (true) {
        const { done, value } = await reader.read(); if (done) break
        buf += dec.decode(value, { stream: true })
        const lines = buf.split('\n\n'); buf = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue
          let e: Record<string, unknown>
          try { e = JSON.parse(line.slice(6)) } catch { continue }
          switch (e.type) {
            case 'conv_id': if (e.id) convId.current = String(e.id); break
            case 'text': patchLast(m => ({ ...m, content: m.content + String(e.text || '') })); break
            case 'tool_start': addTrail({ kind: 'tool', name: String(e.name), detail: toolDetail(String(e.name), e.input), status: 'running' }); break
            case 'ui_action': {
              addTrail({ kind: 'ui', name: String(e.name), note: typeof e.note === 'string' ? e.note : undefined, status: 'done' })
              if (e.intent && typeof e.intent === 'object') applyIntent(e.intent as UiIntent)
              break
            }
            case 'tool_result': markTrailDone(String(e.name), !!(e.result && typeof e.result === 'object' && (e.result as { error?: unknown }).error)); break
            case 'dashboard_proposal': if (e.proposal) patchLast(m => ({ ...m, proposal: e.proposal as Proposal })); break
            case 'rule_proposal': if (e.proposal) patchLast(m => ({ ...m, rule: e.proposal as RuleProposal })); break
            case 'digest_proposal': if (e.proposal) patchLast(m => ({ ...m, digest: e.proposal as DigestProposal })); break
            case 'agent_proposal': if (e.proposal) patchLast(m => ({ ...m, agent: e.proposal as AgentProposal })); break
            case 'onboard_proposal': if (e.proposal) patchLast(m => ({ ...m, onboard: e.proposal as OnboardProposal })); break
            case 'connector_proposal': if (e.proposal) patchLast(m => ({ ...m, connector: e.proposal as ConnectorProposal })); break
            case 'done': gotDone = true; break
            case 'clarify': patchLast(m => ({ ...m, clarify: { question: String(e.question || ''), options: Array.isArray(e.options) ? (e.options as unknown[]).map(String) : [], allow_best_guess: e.allow_best_guess !== false } })); break
            case 'turn_failed': patchLast(m => ({ ...m, failed: String(e.message || STREAM_LOST_MSG) })); break
            case 'error': patchLast(m => settleFailed(m, String(e.message || STREAM_LOST_MSG))); break
            default: break
          }
        }
      }
      // Stream ended without the server's 'done' — the connection died mid-turn.
      if (!gotDone) patchLast(m => m.failed ? m : settleFailed(m, STREAM_LOST_MSG))
    } catch (err) {
      // Never show raw "terminated"/"Load failed" — a plain message + Retry.
      if ((err as Error).name !== 'AbortError') patchLast(m => settleFailed(m, STREAM_LOST_MSG))
    } finally { abortRef.current = null; setBusy(false) }
  }, [busy, msgs, scopedSources, applyIntent, patchLast, addTrail, markTrailDone])

  // Persist a proposed dashboard via the real dashboards API (create_dashboard +
  // add_panel per ready panel), exactly as the main chat page does — the write
  // runs through the gated/audited endpoints, not through the model.
  const saveProposal = useCallback(async (idx: number) => {
    const m = msgs[idx]; const p = m?.proposal
    if (!p || !p.panels || m.saving || m.savedId) return
    const patchAt = (patch: Partial<Msg>) => setMsgs(prev => prev.map((x, j) => j === idx ? { ...x, ...patch } : x))
    patchAt({ saving: true, saveErr: undefined })
    try {
      const chosen = p.panels.filter(panelIsReady)
      if (!chosen.length) throw new Error('No ready panels to save.')
      const cr = await fetch('/api/dashboards', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'create_dashboard', name: p.title || 'New dashboard', description: p.description || '', default_time_window: p.suggested_window }) })
      const cd = await cr.json(); if (!cr.ok) throw new Error(cd.error || 'Could not create dashboard')
      const id = cd.id as string
      let order = 0
      for (const pn of chosen) {
        const g = pn.suggested_grid || { col: (order % 2) * 6, row: Math.floor(order / 2), w: 6, h: 1 }
        const gw = g.w <= 4 ? g.w * 3 : g.w   // scale legacy 4-col widths to the 12-col grid
        const r = await fetch('/api/dashboards', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'add_panel', dashboard_id: id, title: pn.title, subtitle: pn.subtitle || '', source_type: pn.source_type, source_id: pn.source_id, query: pn.query, chart_type: pn.chart_type, chart_config: pn.chart_config || {}, col: g.col, row: g.row, w: gw, h: g.h, sort_order: order }) })
        if (!r.ok) { const e = await r.json().catch(() => ({})); throw new Error(e.error || `Failed to add panel "${pn.title}"`) }
        order++
      }
      if (p.entity && typeof p.entity === 'object') {
        await fetch('/api/dashboards', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'set_entity_config', id, entity_config: p.entity }) }).catch(() => {})
      }
      patchAt({ saving: false, savedId: id })
    } catch (e) {
      patchAt({ saving: false, saveErr: (e as Error).message || 'Save failed' })
    }
  }, [msgs])

  // Commit a drafted alert/rule via the real /api/integrations/rules create
  // endpoint (admin-gated, audited) — the same path the Rules UI uses, not the
  // model. On success, navigate to the Rules view.
  const saveRule = useCallback(async (idx: number) => {
    const m = msgs[idx]; const commit = m?.rule?.commit
    if (!commit || m.ruleSaving || m.ruleSaved) return
    const patchAt = (patch: Partial<Msg>) => setMsgs(prev => prev.map((x, j) => j === idx ? { ...x, ...patch } : x))
    patchAt({ ruleSaving: true, ruleSaveErr: undefined })
    try {
      // New threshold/schedule alerts must reference a saved query (the single
      // source of truth — same as the Rules UI). Create it first, then create the
      // rule with its id. `saved_query` is split out of the commit so the rule
      // body carries saved_query_id, not the nested object.
      const { saved_query, ...ruleFields } = commit as Record<string, unknown> & { saved_query?: Record<string, unknown> }
      let savedQueryId: string | undefined
      if (saved_query) {
        const sqRes = await fetch('/api/saved-queries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'create', ...saved_query }) })
        const sqD = await sqRes.json().catch(() => ({}))
        if (!sqRes.ok || !sqD.id) throw new Error(sqD.error || 'Could not save the alert query')
        savedQueryId = sqD.id as string
      }
      const res = await fetch('/api/integrations/rules', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'create', ...ruleFields, saved_query_id: savedQueryId }) })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(d.error || 'Could not create the alert')
      patchAt({ ruleSaving: false, ruleSaved: true })
      applyIntent({ ui_action: 'open_view', view: 'rules' })
    } catch (e) {
      patchAt({ ruleSaving: false, ruleSaveErr: (e as Error).message || 'Save failed' })
    }
  }, [msgs, applyIntent])

  // Commit a drafted digest via the real /api/reports create_template endpoint
  // (admin-gated, audited) — the same path the Digests UI uses, not the model.
  // On success, navigate to the Digests/Reports view.
  const saveDigest = useCallback(async (idx: number) => {
    const m = msgs[idx]; const commit = m?.digest?.commit
    if (!commit || m.digestSaving || m.digestSaved) return
    const patchAt = (patch: Partial<Msg>) => setMsgs(prev => prev.map((x, j) => j === idx ? { ...x, ...patch } : x))
    patchAt({ digestSaving: true, digestSaveErr: undefined })
    try {
      const res = await fetch('/api/reports', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'create_template', ...commit }) })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(d.error || 'Could not create the digest')
      patchAt({ digestSaving: false, digestSaved: true })
      applyIntent({ ui_action: 'open_view', view: 'reports' })
    } catch (e) {
      patchAt({ digestSaving: false, digestSaveErr: (e as Error).message || 'Save failed' })
    }
  }, [msgs, applyIntent])

  // Commit a drafted agent via the real /api/agents create endpoint (admin-gated,
  // audited) — the same path the Agents UI uses, not the model. The commit object
  // forces status:'paused' + trigger_type:'manual', so the agent is created
  // INACTIVE and will not run until a human activates it. On success, navigate to
  // the Agents view so the user can review and activate it.
  const saveAgent = useCallback(async (idx: number) => {
    const m = msgs[idx]; const commit = m?.agent?.commit
    if (!commit || m.agentSaving || m.agentSaved) return
    const patchAt = (patch: Partial<Msg>) => setMsgs(prev => prev.map((x, j) => j === idx ? { ...x, ...patch } : x))
    patchAt({ agentSaving: true, agentSaveErr: undefined })
    try {
      // Belt-and-braces: never let a stray commit field flip the safe defaults.
      const res = await fetch('/api/agents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...commit, status: 'paused', trigger_type: 'manual' }) })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(d.error || 'Could not create the agent')
      patchAt({ agentSaving: false, agentSaved: true })
      applyIntent({ ui_action: 'open_view', view: 'agents' })
    } catch (e) {
      patchAt({ agentSaving: false, agentSaveErr: (e as Error).message || 'Save failed' })
    }
  }, [msgs, applyIntent])

  // Save a drafted API connector as a NON-SECRET draft via the real admin-gated
  // /api/services endpoint (saveApiSource, status:'draft') — the same path the
  // Settings API builder uses — then open the builder resumed on that draft, where
  // the user enters the key, probes the live API, refines, and publishes. No
  // credential is sent here: commit.service.auth_config carries no secret.
  const saveConnector = useCallback(async (idx: number) => {
    const m = msgs[idx]; const commit = m?.connector?.commit
    if (!commit?.service || m.connectorSaving) return
    const patchAt = (patch: Partial<Msg>) => setMsgs(prev => prev.map((x, j) => j === idx ? { ...x, ...patch } : x))
    patchAt({ connectorSaving: true, connectorSaveErr: undefined })
    try {
      const res = await fetch('/api/services', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'saveApiSource', service: commit.service, connections: commit.connections || [], status: 'draft' }) })
      const d = await res.json().catch(() => ({}))
      if (!res.ok || !(d.id || d.service_id)) throw new Error(d.error || 'Could not save the connector draft')
      patchAt({ connectorSaving: false })
      applyIntent({ ui_action: 'open_connector_builder', service_id: String(d.id || d.service_id) })
    } catch (e) {
      patchAt({ connectorSaving: false, connectorSaveErr: (e as Error).message || 'Save failed' })
    }
  }, [msgs, applyIntent])

  // drag-to-resize (left edge)
  const dragFrom = useRef<{ x: number; w: number } | null>(null)
  useEffect(() => {
    function move(ev: MouseEvent) {
      if (!dragFrom.current) return
      const w = Math.min(640, Math.max(320, dragFrom.current.w + (dragFrom.current.x - ev.clientX)))
      setWidth(w)
    }
    function up() { if (dragFrom.current) { try { sessionStorage.setItem(PANEL_W_KEY, String(width)) } catch { /* ignore */ } dragFrom.current = null } }
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up)
    return () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up) }
  }, [width])

  // Launcher when closed
  if (!open) {
    if (mobile && pathname === '/') return null
    if (mobile) return (
      <button onClick={() => setOpen(true)} title="Open Copilot" aria-label="Open Copilot"
        style={{ position: 'fixed', right: 'max(16px, env(safe-area-inset-right, 0px))', bottom: 'calc(16px + env(safe-area-inset-bottom, 0px))', zIndex: 60, width: 48, height: 48, borderRadius: 'var(--radius-pill, 999px)', border: '1px solid var(--accent-bg)', background: 'var(--accent-bg)', color: 'var(--accent-fg)', fontSize: 'var(--fs-xl)', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', boxShadow: 'var(--shadow-md)' }}>
        ✦
      </button>
    )
    return (
      <button onClick={() => setOpen(true)} title="Open Copilot"
        style={{ position: 'fixed', right: 'max(16px, env(safe-area-inset-right, 0px))', bottom: 'calc(16px + env(safe-area-inset-bottom, 0px))', zIndex: 60, height: 44, padding: '0 16px', borderRadius: 'var(--radius-pill, 999px)', border: '1px solid var(--accent-bg)', background: 'var(--accent-bg)', color: 'var(--accent-fg)', fontFamily: 'inherit', fontSize: 'var(--fs-md)', fontWeight: 600, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 8, boxShadow: 'var(--shadow-md)' }}>
        <span style={{ fontSize: 'var(--fs-lg)' }}>✦</span> Copilot
      </button>
    )
  }

  return (
    <aside style={mobile
      ? { position: 'fixed', inset: 0, zIndex: 100, width: '100%', height: '100dvh', background: 'var(--surface)', display: 'flex', flexDirection: 'column', paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }
      : { width, flex: `0 0 ${width}px`, height: '100%', borderLeft: '1px solid var(--border2)', background: 'var(--surface)', display: 'flex', flexDirection: 'column', position: 'relative' }}>
      <div onMouseDown={e => { dragFrom.current = { x: e.clientX, w: width } }}
        style={{ position: 'absolute', left: -3, top: 0, bottom: 0, width: 6, cursor: 'col-resize', zIndex: 2 }} />
      {/* header */}
      <div style={{ height: 52, flex: '0 0 52px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 9, padding: '0 12px' }}>
        <div style={{ width: 22, height: 22, borderRadius: 6, background: 'var(--accent-bg)', color: 'var(--accent-fg)', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 22px', fontSize: 'var(--fs-md)' }}>✦</div>
        <span style={{ fontWeight: 650, fontSize: 'var(--fs-lg)', color: 'var(--text)' }}>Copilot</span>
        {busy && (
          <span style={{ fontSize: 'var(--fs-xs)', fontWeight: 600, color: 'var(--blue-t)', background: 'var(--blue-bg)', padding: '2px 8px', borderRadius: 999, display: 'inline-flex', gap: 6, alignItems: 'center' }}>
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--blue)' }} /> working
          </span>
        )}
        <span style={{ flex: 1 }} />
        {scopedSources.length > 0 && (
          <span title={scopedSources.join(', ')} style={{ fontSize: 'var(--fs-xs)', color: 'var(--text3)', border: '1px solid var(--border2)', borderRadius: 999, padding: '2px 8px' }}>
            {scopedSources.length} scoped
          </span>
        )}
        <button onClick={() => setOpen(false)} title="Close" style={{ width: 30, height: 30, borderRadius: 'var(--radius-sm)', border: 'none', background: 'none', color: 'var(--text3)', cursor: 'pointer', fontSize: 'var(--fs-xl)' }}>✕</button>
      </div>

      {/* body */}
      <div ref={bodyRef} style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
        {msgs.length === 0 && (
          <div style={{ color: 'var(--text3)', fontSize: 'var(--fs-md)', lineHeight: 1.6, marginTop: 8 }}>
            What would you like to do in Mosaic?
          </div>
        )}
        {msgs.map((m, i) => (
          <div key={i} style={m.role === 'user'
            ? { alignSelf: 'flex-end', maxWidth: '88%', background: 'var(--accent-bg)', color: 'var(--accent-fg)', padding: '9px 12px', borderRadius: '12px 12px 4px 12px', fontSize: 'var(--fs-md)', whiteSpace: 'pre-wrap' }
            : { maxWidth: '94%', fontSize: 'var(--fs-md)', color: 'var(--text)' }}>
            {m.role === 'assistant' && m.trail && m.trail.length > 0 && (() => {
              // Collapse consecutive identical steps into one row with a ×N count.
              // A group is homogeneous in status because the label carries the tense.
              const groups: { label: string; status: 'running' | 'done' | 'failed'; count: number }[] = []
              for (const t of m.trail!) {
                const label = trailLabel(t)
                const last = groups[groups.length - 1]
                if (last && last.label === label) last.count++
                else groups.push({ label, status: t.status, count: 1 })
              }
              const row = (g: typeof groups[number], key: Key) => {
                const running = g.status === 'running'
                const failed = g.status === 'failed'
                return (
                  <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0', fontSize: 'var(--fs-sm)', color: running ? 'var(--text3)' : failed ? 'var(--red-t)' : 'var(--text2)' }}>
                    <span style={{ width: 14, height: 14, flex: '0 0 14px', borderRadius: '50%', border: running ? '1.5px solid var(--border2)' : 'none', background: running ? 'transparent' : failed ? 'var(--red-t)' : 'var(--accent-bg)', color: failed ? 'var(--surface)' : 'var(--accent-fg)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 'var(--fs-2xs)', fontWeight: 700 }}>
                      {running ? <span style={{ width: 5, height: 5, borderRadius: '50%', background: 'var(--text3)', animation: 'blink 1s steps(1) infinite' }} /> : failed ? '!' : '✓'}
                    </span>
                    <span>{g.label}{running ? '…' : ''}{g.count > 1 ? ` ×${g.count}` : ''}</span>
                  </div>
                )
              }
              const box = (kids: ReactNode) => (
                <div style={{ border: '1px solid var(--border2)', borderRadius: 'var(--radius)', background: 'var(--surface2)', padding: '8px 10px', marginBottom: m.content ? 8 : 0 }}>{kids}</div>
              )
              // Live message (still streaming): show only the current step, so the
              // trail reads as one animated line that updates rather than a growing stack.
              const live = busy && i === msgs.length - 1
              if (live) return box(row(groups[groups.length - 1], 'live'))
              // Finished: a single step shows inline; several collapse to a summary the
              // user can expand to audit every step.
              if (groups.length <= 1) return box(groups.map((g, j) => row(g, j)))
              const expanded = expandedTrails.has(i)
              return box(
                <>
                  <button onClick={() => setExpandedTrails(prev => { const n = new Set(prev); n.has(i) ? n.delete(i) : n.add(i); return n })}
                    style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '1px 0', fontSize: 'var(--fs-sm)', color: 'var(--text2)', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', width: '100%', textAlign: 'left' }}>
                    <span style={{ width: 14, height: 14, flex: '0 0 14px', borderRadius: '50%', background: 'var(--accent-bg)', color: 'var(--accent-fg)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 'var(--fs-2xs)' }}>✓</span>
                    <span>{groups.length} steps{(() => { const f = groups.filter(g => g.status === 'failed').length; return f ? ` · ${f} failed` : '' })()}</span>
                    <span style={{ color: 'var(--text4)', fontSize: 'var(--fs-2xs)' }}>{expanded ? '▾' : '▸'}</span>
                  </button>
                  {expanded && <div style={{ marginTop: 4 }}>{groups.map((g, j) => row(g, j))}</div>}
                </>
              )
            })()}
            {m.content && <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.55 }}>{m.content}</div>}
            {m.role === 'assistant' && m.failed && !(busy && i === msgs.length - 1) && (
              <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 'var(--fs-sm)', color: 'var(--text2)', background: 'var(--surface2)', border: '1px solid var(--border2)', borderRadius: 'var(--radius-sm)', padding: '7px 10px' }}>
                {!(m.content || '').includes(m.failed.slice(0, 24)) && <span style={{ flex: '1 1 auto' }}>{m.failed}</span>}
                {i === msgs.length - 1 && !busy && msgs[i - 1]?.role === 'user' && (
                  <button onClick={() => send(msgs[i - 1].content, msgs.slice(0, i - 1))}
                    style={{ fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 600, border: '1px solid var(--border2)', background: 'var(--surface)', color: 'var(--text)', padding: '4px 11px', borderRadius: 'var(--radius-sm)', cursor: 'pointer' }}>Retry</button>
                )}
              </div>
            )}
            {m.role === 'assistant' && m.clarify && (m.clarify.options.length > 0 || m.clarify.allow_best_guess) && (
              <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {[...m.clarify.options, ...(m.clarify.allow_best_guess ? ['Use your best guess'] : [])].map((opt, k, all) => {
                  const live = i === msgs.length - 1 && !busy
                  const guess = m.clarify!.allow_best_guess && k === all.length - 1
                  return (
                    <button key={k} disabled={!live} onClick={() => send(opt)}
                      style={{ fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 550, border: '1px solid ' + (guess ? 'var(--border2)' : 'var(--accent)'), background: guess ? 'var(--surface)' : 'var(--accent-bg)', color: guess ? 'var(--text2)' : 'var(--text)', padding: '4px 11px', borderRadius: 'var(--radius-pill)', cursor: live ? 'pointer' : 'default', opacity: live ? 1 : 0.55 }}>{opt}</button>
                  )
                })}
              </div>
            )}
            {m.proposal && (
              <div style={{ marginTop: 10, border: '1px solid var(--highlight-border)', borderRadius: 'var(--radius)', background: 'var(--surface)', boxShadow: 'var(--shadow-md)', overflow: 'hidden' }}>
                <div style={{ padding: '10px 12px 8px', borderBottom: '1px solid var(--border)' }}>
                  <span style={{ fontSize: 'var(--fs-2xs)', fontWeight: 650, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--amber-t)', background: 'var(--amber-bg)', padding: '2px 8px', borderRadius: 999 }}>Reversible · your confirm</span>
                  <div style={{ fontSize: 'var(--fs-md)', fontWeight: 650, marginTop: 8 }}>Dashboard “{m.proposal.title || 'Untitled'}”</div>
                  {Array.isArray(m.proposal.panels) && (() => { const n = readyCount(m.proposal); return <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 2 }}>{n} panel{n === 1 ? '' : 's'} ready, queried read-only</div> })()}
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '10px 12px', borderTop: '1px solid var(--border)', background: 'var(--surface2)' }}>
                  {m.savedId ? (
                    <>
                      <span style={{ fontSize: 'var(--fs-sm)', fontWeight: 600, color: 'var(--green-t)' }}>Saved ✓</span>
                      <button onClick={() => applyIntent({ ui_action: 'open_dashboard', dashboard_id: m.savedId })}
                        style={{ marginLeft: 'auto', fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 600, border: '1px solid var(--accent-bg)', background: 'var(--accent-bg)', color: 'var(--accent-fg)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: 'pointer' }}>Open dashboard →</button>
                    </>
                  ) : (
                    <>
                      <button onClick={() => saveProposal(i)} disabled={m.saving}
                        style={{ fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 600, border: '1px solid var(--accent-bg)', background: 'var(--accent-bg)', color: 'var(--accent-fg)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: m.saving ? 'default' : 'pointer', opacity: m.saving ? 0.6 : 1 }}>{m.saving ? 'Saving…' : 'Confirm & save'}</button>
                      <button onClick={() => applyIntent({ ui_action: 'open_view', view: 'dashboards' })}
                        style={{ fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 550, border: '1px solid var(--border2)', background: 'var(--surface)', color: 'var(--text2)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: 'pointer' }}>Open review</button>
                      <span style={{ marginLeft: 'auto', fontSize: 'var(--fs-2xs)', color: 'var(--text4)' }}>🛈 logged to audit</span>
                    </>
                  )}
                </div>
                {m.saveErr && <div style={{ padding: '0 12px 10px', color: 'var(--red-t)', fontSize: 'var(--fs-xs)' }}>{m.saveErr}</div>}
              </div>
            )}
            {m.rule && m.rule.draft && (
              <div style={{ marginTop: 10, border: '1px solid var(--highlight-border)', borderRadius: 'var(--radius)', background: 'var(--surface)', boxShadow: 'var(--shadow-md)', overflow: 'hidden' }}>
                <div style={{ padding: '10px 12px 8px', borderBottom: '1px solid var(--border)' }}>
                  <span style={{ fontSize: 'var(--fs-2xs)', fontWeight: 650, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--amber-t)', background: 'var(--amber-bg)', padding: '2px 8px', borderRadius: 999 }}>Creates an alert rule · your confirm</span>
                  <div style={{ fontSize: 'var(--fs-md)', fontWeight: 650, marginTop: 8 }}>Alert “{m.rule.draft.name || 'Untitled'}”</div>
                  <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 4, lineHeight: 1.55 }}>
                    {m.rule.draft.watches && <div><b style={{ color: 'var(--text2)' }}>Watches:</b> {m.rule.draft.watches}</div>}
                    {m.rule.draft.condition && <div><b style={{ color: 'var(--text2)' }}>Fires when:</b> {m.rule.draft.condition}</div>}
                    {m.rule.draft.checks_every && <div><b style={{ color: 'var(--text2)' }}>Checks:</b> every {m.rule.draft.checks_every}</div>}
                    {m.rule.draft.notifies && <div><b style={{ color: 'var(--text2)' }}>Notifies:</b> {m.rule.draft.notifies}</div>}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '10px 12px', borderTop: '1px solid var(--border)', background: 'var(--surface2)' }}>
                  {m.ruleSaved ? (
                    <>
                      <span style={{ fontSize: 'var(--fs-sm)', fontWeight: 600, color: 'var(--green-t)' }}>Created ✓</span>
                      <button onClick={() => applyIntent({ ui_action: 'open_view', view: 'rules' })}
                        style={{ marginLeft: 'auto', fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 600, border: '1px solid var(--accent-bg)', background: 'var(--accent-bg)', color: 'var(--accent-fg)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: 'pointer' }}>Open rules →</button>
                    </>
                  ) : (
                    <>
                      <button onClick={() => saveRule(i)} disabled={m.ruleSaving}
                        style={{ fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 600, border: '1px solid var(--accent-bg)', background: 'var(--accent-bg)', color: 'var(--accent-fg)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: m.ruleSaving ? 'default' : 'pointer', opacity: m.ruleSaving ? 0.6 : 1 }}>{m.ruleSaving ? 'Creating…' : 'Confirm & create'}</button>
                      <button onClick={() => applyIntent({ ui_action: 'open_view', view: 'rules' })}
                        style={{ fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 550, border: '1px solid var(--border2)', background: 'var(--surface)', color: 'var(--text2)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: 'pointer' }}>Open rules</button>
                      <span style={{ marginLeft: 'auto', fontSize: 'var(--fs-2xs)', color: 'var(--text4)' }}>🛈 logged to audit</span>
                    </>
                  )}
                </div>
                {m.ruleSaveErr && <div style={{ padding: '0 12px 10px', color: 'var(--red-t)', fontSize: 'var(--fs-xs)' }}>{m.ruleSaveErr}</div>}
              </div>
            )}
            {m.digest && m.digest.draft && (
              <div style={{ marginTop: 10, border: '1px solid var(--highlight-border)', borderRadius: 'var(--radius)', background: 'var(--surface)', boxShadow: 'var(--shadow-md)', overflow: 'hidden' }}>
                <div style={{ padding: '10px 12px 8px', borderBottom: '1px solid var(--border)' }}>
                  <span style={{ fontSize: 'var(--fs-2xs)', fontWeight: 650, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--amber-t)', background: 'var(--amber-bg)', padding: '2px 8px', borderRadius: 999 }}>Creates a scheduled digest · your confirm</span>
                  <div style={{ fontSize: 'var(--fs-md)', fontWeight: 650, marginTop: 8 }}>Digest “{m.digest.draft.name || 'Untitled'}”</div>
                  <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 4, lineHeight: 1.55 }}>
                    {m.digest.draft.summarises && <div><b style={{ color: 'var(--text2)' }}>Summarises:</b> {m.digest.draft.summarises}</div>}
                    {m.digest.draft.schedule && <div><b style={{ color: 'var(--text2)' }}>Schedule:</b> {m.digest.draft.schedule}</div>}
                    {m.digest.draft.delivers_to && <div><b style={{ color: 'var(--text2)' }}>Delivers to:</b> {m.digest.draft.delivers_to}</div>}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '10px 12px', borderTop: '1px solid var(--border)', background: 'var(--surface2)' }}>
                  {m.digestSaved ? (
                    <>
                      <span style={{ fontSize: 'var(--fs-sm)', fontWeight: 600, color: 'var(--green-t)' }}>Created ✓</span>
                      <button onClick={() => applyIntent({ ui_action: 'open_view', view: 'reports' })}
                        style={{ marginLeft: 'auto', fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 600, border: '1px solid var(--accent-bg)', background: 'var(--accent-bg)', color: 'var(--accent-fg)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: 'pointer' }}>Open digests →</button>
                    </>
                  ) : (
                    <>
                      <button onClick={() => saveDigest(i)} disabled={m.digestSaving}
                        style={{ fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 600, border: '1px solid var(--accent-bg)', background: 'var(--accent-bg)', color: 'var(--accent-fg)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: m.digestSaving ? 'default' : 'pointer', opacity: m.digestSaving ? 0.6 : 1 }}>{m.digestSaving ? 'Creating…' : 'Confirm & create'}</button>
                      <button onClick={() => applyIntent({ ui_action: 'open_view', view: 'reports' })}
                        style={{ fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 550, border: '1px solid var(--border2)', background: 'var(--surface)', color: 'var(--text2)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: 'pointer' }}>Open digests</button>
                      <span style={{ marginLeft: 'auto', fontSize: 'var(--fs-2xs)', color: 'var(--text4)' }}>🛈 logged to audit</span>
                    </>
                  )}
                </div>
                {m.digestSaveErr && <div style={{ padding: '0 12px 10px', color: 'var(--red-t)', fontSize: 'var(--fs-xs)' }}>{m.digestSaveErr}</div>}
              </div>
            )}
            {m.agent && m.agent.draft && (
              <div style={{ marginTop: 10, border: '1px solid var(--red-border, var(--highlight-border))', borderRadius: 'var(--radius)', background: 'var(--surface)', boxShadow: 'var(--shadow-md)', overflow: 'hidden' }}>
                <div style={{ padding: '10px 12px 8px', borderBottom: '1px solid var(--border)' }}>
                  <span style={{ fontSize: 'var(--fs-2xs)', fontWeight: 650, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--red-t)', background: 'var(--red-bg)', padding: '2px 8px', borderRadius: 999 }}>Sensitive · creates an agent · your confirm</span>
                  <div style={{ fontSize: 'var(--fs-md)', fontWeight: 650, marginTop: 8 }}>Agent “{m.agent.draft.name || 'Untitled'}”</div>
                  <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 4, lineHeight: 1.55 }}>
                    {m.agent.draft.goal && <div><b style={{ color: 'var(--text2)' }}>Goal:</b> {m.agent.draft.goal}</div>}
                    {m.agent.draft.focus_source && <div><b style={{ color: 'var(--text2)' }}>Focus source:</b> {m.agent.draft.focus_source}</div>}
                    {m.agent.draft.tools && <div><b style={{ color: 'var(--text2)' }}>Tools:</b> {m.agent.draft.tools}</div>}
                  </div>
                  <div style={{ marginTop: 8, fontSize: 'var(--fs-xs)', color: 'var(--text2)', background: 'var(--amber-bg)', border: '1px solid var(--amber-border, var(--border2))', borderRadius: 'var(--radius-sm)', padding: '6px 9px', lineHeight: 1.5 }}>
                    ⚠ Created <b>inactive</b> with a <b>manual</b> trigger. It won’t run or be scheduled until you activate it in the Agents view.
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '10px 12px', borderTop: '1px solid var(--border)', background: 'var(--surface2)' }}>
                  {m.agentSaved ? (
                    <>
                      <span style={{ fontSize: 'var(--fs-sm)', fontWeight: 600, color: 'var(--green-t)' }}>Created ✓ (inactive)</span>
                      <button onClick={() => applyIntent({ ui_action: 'open_view', view: 'agents' })}
                        style={{ marginLeft: 'auto', fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 600, border: '1px solid var(--accent-bg)', background: 'var(--accent-bg)', color: 'var(--accent-fg)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: 'pointer' }}>Open agents →</button>
                    </>
                  ) : (
                    <>
                      <button onClick={() => saveAgent(i)} disabled={m.agentSaving}
                        style={{ fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 600, border: '1px solid var(--accent-bg)', background: 'var(--accent-bg)', color: 'var(--accent-fg)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: m.agentSaving ? 'default' : 'pointer', opacity: m.agentSaving ? 0.6 : 1 }}>{m.agentSaving ? 'Creating…' : 'Confirm & create (inactive)'}</button>
                      <button onClick={() => applyIntent({ ui_action: 'open_view', view: 'agents' })}
                        style={{ fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 550, border: '1px solid var(--border2)', background: 'var(--surface)', color: 'var(--text2)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: 'pointer' }}>Open agents</button>
                      <span style={{ marginLeft: 'auto', fontSize: 'var(--fs-2xs)', color: 'var(--text4)' }}>🛈 logged to audit</span>
                    </>
                  )}
                </div>
                {m.agentSaveErr && <div style={{ padding: '0 12px 10px', color: 'var(--red-t)', fontSize: 'var(--fs-xs)' }}>{m.agentSaveErr}</div>}
              </div>
            )}
            {m.onboard && m.onboard.draft && (
              <div style={{ marginTop: 10, border: '1px solid var(--highlight-border)', borderRadius: 'var(--radius)', background: 'var(--surface)', boxShadow: 'var(--shadow-md)', overflow: 'hidden' }}>
                <div style={{ padding: '10px 12px 8px', borderBottom: '1px solid var(--border)' }}>
                  <span style={{ fontSize: 'var(--fs-2xs)', fontWeight: 650, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--accent-t, var(--text2))', background: 'var(--surface2)', padding: '2px 8px', borderRadius: 999 }}>Onboard a data source · you finish in the form</span>
                  <div style={{ fontSize: 'var(--fs-md)', fontWeight: 650, marginTop: 8 }}>
                    {String((m.onboard.draft as { type?: string }).type || 'Data source')} “{String((m.onboard.draft as { label?: string }).label || 'Untitled')}”
                  </div>
                  <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 4, lineHeight: 1.55 }}>
                    {Object.entries(m.onboard.draft)
                      .filter(([k]) => k !== 'type' && k !== 'label')
                      .map(([k, v]) => (
                        <div key={k}><b style={{ color: 'var(--text2)', textTransform: 'capitalize' }}>{k.replace(/_/g, ' ')}:</b> {String(v)}</div>
                      ))}
                  </div>
                  <div style={{ marginTop: 8, fontSize: 'var(--fs-xs)', color: 'var(--text2)', background: 'var(--surface2)', border: '1px solid var(--border2)', borderRadius: 'var(--radius-sm)', padding: '6px 9px', lineHeight: 1.5 }}>
                    🔒 You’ll enter the password / API key in the form — credentials are never sent to the assistant. “Open form to finish” pre-fills everything else; then click Test and Save.
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '10px 12px', borderTop: '1px solid var(--border)', background: 'var(--surface2)' }}>
                  <button onClick={() => applyIntent({ ui_action: 'open_onboard', category: m.onboard!.commit?.category, seed: m.onboard!.commit?.seed })}
                    style={{ fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 600, border: '1px solid var(--accent-bg)', background: 'var(--accent-bg)', color: 'var(--accent-fg)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: 'pointer' }}>Open form to finish →</button>
                  <span style={{ marginLeft: 'auto', fontSize: 'var(--fs-2xs)', color: 'var(--text4)' }}>🔒 no credentials sent</span>
                </div>
              </div>
            )}

            {m.connector && m.connector.draft && (
              <div style={{ marginTop: 10, border: '1px solid var(--highlight-border)', borderRadius: 'var(--radius)', background: 'var(--surface)', boxShadow: 'var(--shadow-md)', overflow: 'hidden' }}>
                <div style={{ padding: '10px 12px 8px', borderBottom: '1px solid var(--border)' }}>
                  <span style={{ fontSize: 'var(--fs-2xs)', fontWeight: 650, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--accent-t, var(--text2))', background: 'var(--surface2)', padding: '2px 8px', borderRadius: 999 }}>Build an API connector · you test &amp; publish in the builder</span>
                  <div style={{ fontSize: 'var(--fs-md)', fontWeight: 650, marginTop: 8 }}>
                    API source “{String(m.connector.draft.label || 'Untitled')}”
                  </div>
                  <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 4, lineHeight: 1.55 }}>
                    <div><b style={{ color: 'var(--text2)' }}>Base URL:</b> {String(m.connector.draft.base_url || '—')}</div>
                    <div><b style={{ color: 'var(--text2)' }}>Auth:</b> {String(m.connector.draft.auth_type || 'none')}</div>
                    <div><b style={{ color: 'var(--text2)' }}>Endpoints:</b> {(m.connector.draft.endpoints || []).join(', ') || '—'}</div>
                  </div>
                  <div style={{ marginTop: 8, fontSize: 'var(--fs-xs)', color: 'var(--text2)', background: 'var(--surface2)', border: '1px solid var(--border2)', borderRadius: 'var(--radius-sm)', padding: '6px 9px', lineHeight: 1.5 }}>
                    🔒 You’ll enter the key or token in the builder — credentials are never sent to the assistant. “Save draft &amp; open builder” saves this non-secret draft; then you test it against the live API, refine, and publish.
                  </div>
                  {m.connectorSaveErr && <div style={{ marginTop: 8, fontSize: 'var(--fs-xs)', color: 'var(--red)', background: 'var(--red-t)', border: '1px solid var(--red-t)', borderRadius: 'var(--radius-sm)', padding: '6px 9px' }}>{m.connectorSaveErr}</div>}
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '10px 12px', borderTop: '1px solid var(--border)', background: 'var(--surface2)' }}>
                  <button onClick={() => saveConnector(i)} disabled={!!m.connectorSaving}
                    style={{ fontFamily: 'inherit', fontSize: 'var(--fs-sm)', fontWeight: 600, border: '1px solid var(--accent-bg)', background: 'var(--accent-bg)', color: 'var(--accent-fg)', padding: '6px 11px', borderRadius: 'var(--radius-sm)', cursor: m.connectorSaving ? 'default' : 'pointer', opacity: m.connectorSaving ? 0.6 : 1 }}>
                    {m.connectorSaving ? 'Saving draft…' : 'Save draft & open builder →'}
                  </button>
                  <span style={{ marginLeft: 'auto', fontSize: 'var(--fs-2xs)', color: 'var(--text4)' }}>🔒 no credentials sent</span>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      {/* footer */}
      <div style={{ flex: '0 0 auto', borderTop: '1px solid var(--border)', padding: '11px 12px' }}>
        <div style={{ border: '1px solid var(--border2)', borderRadius: 'var(--radius)', background: 'var(--bg)', display: 'flex', alignItems: 'flex-end', gap: 8, padding: '8px 10px' }}>
          <textarea value={input} onChange={e => setInput(e.target.value)} rows={1} placeholder="Ask Copilot to build, scope, query, or alert…"
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(input) } }}
            style={{ flex: 1, minWidth: 0, width: 0, resize: 'none', border: 'none', outline: 'none', background: 'transparent', color: 'var(--text)', fontFamily: 'inherit', fontSize: 'var(--fs-md)', lineHeight: 1.5, maxHeight: 120 }} />
          <button onClick={() => send(input)} disabled={busy || !input.trim()} title="Send"
            style={{ width: 30, height: 30, flex: '0 0 30px', borderRadius: 'var(--radius-sm)', border: 'none', background: 'var(--accent-bg)', color: 'var(--accent-fg)', cursor: busy || !input.trim() ? 'default' : 'pointer', opacity: busy || !input.trim() ? 0.5 : 1, fontSize: 'var(--fs-lg)' }}>↑</button>
        </div>
        <div style={{ fontSize: 'var(--fs-2xs)', color: 'var(--text4)', marginTop: 7, textAlign: 'center' }}>Reversible actions confirm before saving · sensitive actions always ask first</div>
      </div>
    </aside>
  )
}
