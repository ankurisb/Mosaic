'use client'
// lib/copilot-context.tsx
// ---------------------------------------------------------------------------
// State bridge for the Copilot panel (Phase 1).
//
// The panel streams agent actions; this context is how a read-only navigation
// intent ({ ui_action, ... } from lib/ui-actions.ts) actually moves the Mosaic
// main view. It lives in the persistent root layout, so applying an intent (a
// route change) never unmounts the panel or aborts its stream.
//
// Two ways an intent is applied:
//   • Navigation intents (open_view, open_builder) → next/router push. Works on
//     every page with no cooperation needed.
//   • View-specific intents (open_dashboard, scope_sources, apply_filter,
//     highlight) → a routed page may REGISTER an applier for that action and
//     handle it in place; if none is registered we fall back to navigation so
//     the user still lands somewhere sensible.
//
// scopedSources is held here and echoed back to /api/chat as allowed_sources on
// the next turn, so once the agent scopes sources the conversation's queries
// honour that scope.
// ---------------------------------------------------------------------------

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'

export interface UiIntent { ui_action: string; [k: string]: unknown }
export type Applier = (intent: UiIntent) => void

// view enum → route. Mirrors AppShell's routes (UI_VIEWS in lib/ui-actions.ts).
const VIEW_PATHS: Record<string, string> = {
  dashboards: '/dashboards', agents: '/agents', reports: '/reports',
  'query-builder': '/query-builder', rules: '/rules', assets: '/assets',
  connectors: '/connectors', settings: '/settings',
}
const BUILDER_PATHS: Record<string, string> = {
  dashboard: '/dashboards', digest: '/reports', alert: '/rules', query: '/query-builder',
}

interface CopilotCtx {
  open: boolean
  setOpen: (v: boolean) => void
  scopedSources: string[]
  setScopedSources: (ids: string[]) => void
  /** Apply one UI-action intent to the main view. */
  applyIntent: (intent: UiIntent) => void
  /** A routed page registers a handler for an action; returns an unregister fn. */
  registerApplier: (action: string, fn: Applier) => () => void
}

const Ctx = createContext<CopilotCtx | null>(null)

const SCOPE_KEY = 'mosaic.copilot.scopedSources'

export function CopilotProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [scopedSources, setScopedSourcesState] = useState<string[]>([])
  const appliers = useRef<Map<string, Set<Applier>>>(new Map())

  // Restore a prior scope selection (per-tab convenience only).
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(SCOPE_KEY)
      if (raw) { const a = JSON.parse(raw); if (Array.isArray(a)) setScopedSourcesState(a.map(String)) }
    } catch { /* storage blocked — fine */ }
  }, [])

  const setScopedSources = useCallback((ids: string[]) => {
    setScopedSourcesState(ids)
    try { sessionStorage.setItem(SCOPE_KEY, JSON.stringify(ids)) } catch { /* ignore */ }
  }, [])

  const registerApplier = useCallback((action: string, fn: Applier) => {
    let set = appliers.current.get(action)
    if (!set) { set = new Set(); appliers.current.set(action, set) }
    set.add(fn)
    return () => { set!.delete(fn) }
  }, [])

  const runAppliers = useCallback((action: string, intent: UiIntent): boolean => {
    const set = appliers.current.get(action)
    if (!set || set.size === 0) return false
    for (const fn of set) { try { fn(intent) } catch { /* a page's handler must not break the bridge */ } }
    return true
  }, [])

  const applyIntent = useCallback((intent: UiIntent) => {
    if (!intent || typeof intent.ui_action !== 'string') return
    switch (intent.ui_action) {
      case 'open_view': {
        const path = VIEW_PATHS[String(intent.view)]
        if (path) router.push(path)
        break
      }
      case 'open_builder': {
        const path = BUILDER_PATHS[String(intent.target)]
        if (path) router.push(path)
        runAppliers('open_builder', intent)
        break
      }
      case 'scope_sources': {
        const ids = Array.isArray(intent.source_ids) ? intent.source_ids.map(String) : []
        setScopedSources(ids)
        runAppliers('scope_sources', intent)
        break
      }
      case 'open_dashboard': {
        // Let the dashboards page handle it in place if it's listening…
        if (!runAppliers('open_dashboard', intent)) {
          // …otherwise navigate: by id → the real detail route, else the list.
          if (intent.dashboard_id) router.push('/dashboards/' + encodeURIComponent(String(intent.dashboard_id)))
          else router.push('/dashboards')
        }
        break
      }
      case 'open_query': {
        const sid = String(intent.source_id || '')
        if (!sid) break
        if (!runAppliers('open_query', intent)) {
          const params = new URLSearchParams({ src: sid, run: '1' })
          if (intent.query) params.set('q', String(intent.query))
          router.push('/query-builder?' + params.toString())
        }
        break
      }
      case 'open_onboard': {
        // Onboarding: stage the NON-SECRET seed, then open Settings → Data sources.
        // The card never carries a credential; TabDataSources reads this seed on
        // mount, opens the matching add-form pre-filled (secret fields blank), and
        // clears it. If storage is blocked the form still opens, just not pre-filled.
        const category = String(intent.category || '')
        if (!category) break
        try {
          sessionStorage.setItem('mosaic.copilot.onboardSeed', JSON.stringify({ category, seed: intent.seed || {}, nonce: Date.now() }))
        } catch { /* storage blocked — fine */ }
        router.push('/settings#data-sources')
        break
      }
      case 'open_connector_builder': {
        // API connector: the card already saved a NON-SECRET draft; stage its id,
        // then open Settings → Data sources → APIs. TabDataSources reads this on
        // mount, opens the AI builder resumed on the draft (credentials blank for
        // the user to enter), and clears it.
        const serviceId = String(intent.service_id || '')
        if (!serviceId) break
        try {
          sessionStorage.setItem('mosaic.copilot.apiBuilderResume', JSON.stringify({ service_id: serviceId, nonce: Date.now() }))
        } catch { /* storage blocked — fine */ }
        router.push('/settings#data-sources')
        break
      }
      case 'apply_filter':
      case 'highlight':
        runAppliers(intent.ui_action, intent)   // purely in-view; no-op if nobody is listening
        break
      default:
        break
    }
  }, [router, runAppliers, setScopedSources])

  const value = useMemo<CopilotCtx>(() => ({
    open, setOpen, scopedSources, setScopedSources, applyIntent, registerApplier,
  }), [open, scopedSources, setScopedSources, applyIntent, registerApplier])

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useCopilot(): CopilotCtx {
  const c = useContext(Ctx)
  if (!c) throw new Error('useCopilot must be used within CopilotProvider')
  return c
}

/** Convenience hook for a routed page to handle an action in place. */
export function useCopilotApplier(action: string, fn: Applier) {
  const { registerApplier } = useCopilot()
  const ref = useRef(fn); ref.current = fn
  useEffect(() => registerApplier(action, (i) => ref.current(i)), [action, registerApplier])
}
