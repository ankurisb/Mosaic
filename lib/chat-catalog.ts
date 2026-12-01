// lib/chat-catalog.ts
// Pure, unit-testable formatting of the model-facing API source catalog.
//
// The API catalog sits in the chat system prompt on every turn. Listing every
// connection ("endpoint group") makes the always-on footprint grow linearly with
// endpoint count, which overflows context at scale (thousands of endpoints across a
// few large services). This builds a HIERARCHICAL catalog whose size scales with the
// number of SERVICES, not endpoints:
//   - Pinned services always render FULL (every endpoint, + pre-resolved field hints).
//   - Small catalogs (<= threshold connections) render every service full — no
//     regression for ordinary single-source installs.
//   - In a large catalog, an UNPINNED service collapses to a one-line summary that
//     names the drill-in tool (list_endpoints) so the model can expand it on demand.
//
// Field-hint resolution (a DB call) stays in the caller; this module only formats, so
// it is a pure function of its inputs and deterministic for a stable prompt cache.

export interface ApiConnRow {
  id: string
  service_id?: string | null
  service_label?: string | null
  base_path?: string | null
  label?: string | null
  description?: string | null
  /** Pre-resolved "\n    known fields: …" block for a pinned connection; '' otherwise. */
  fieldGloss?: string
}

export interface BuildApiCatalogOpts {
  /** Connection ids and/or service ids that are pinned/selected for this chat. */
  pinnedSet: Set<string>
  /** Collapse unpinned services only when total connections exceed this (default 80). */
  threshold?: number
}

const CATALOG_HEADER =
  '\n\n## APIs (call_api tool — use exact id)\n' +
  '(Field dictionaries show for pinned/selected sources. A service shown as "— N endpoints" is collapsed: ' +
  'call list_endpoints({service_id:"…"}) to get its endpoint ids, then call_api with one. ' +
  'If you are unsure of the exact sub-path under a connection\'s base_path, call list_operations({service_id:"…"}) ' +
  'to get the service\'s REAL callable GET paths before call_api — do not guess paths that 404.)\n'

export function isPinnedApiConn(c: ApiConnRow, pinnedSet: Set<string>): boolean {
  if (pinnedSet.size === 0) return false
  if (pinnedSet.has(String(c.id))) return true
  return c.service_id != null && pinnedSet.has(String(c.service_id))
}

function endpointLine(c: ApiConnRow, pinned: boolean): string {
  const rawDesc = String(c.description || '').trim()
  const label = String(c.label || '').trim()
  const basePath = String(c.base_path || '')
  const labelNote = label && label.toLowerCase() !== basePath.toLowerCase() ? ` (${label})` : ''
  const desc = rawDesc && rawDesc.toLowerCase() !== label.toLowerCase() ? ` -- ${rawDesc.slice(0, 50)}` : ''
  const line = `  - id:"${c.id}" | ${basePath}${labelNote}${desc} (call any method + sub-path under this base)`
  return line + (pinned ? (c.fieldGloss || '') : '')
}

/**
 * Format the API catalog. Returns '' when there are no connections. Preserves the
 * input order of services (first-seen) and connections, so the result is stable.
 */
export function buildApiCatalog(conns: ApiConnRow[], opts: BuildApiCatalogOpts): string {
  if (!conns.length) return ''
  const threshold = opts.threshold ?? 80
  const { pinnedSet } = opts
  const collapseUnpinned = conns.length > threshold

  // Group by service, preserving first-seen order.
  const order: string[] = []
  const groups = new Map<string, ApiConnRow[]>()
  for (const c of conns) {
    const svc = String(c.service_label || 'Unknown')
    if (!groups.has(svc)) { groups.set(svc, []); order.push(svc) }
    groups.get(svc)!.push(c)
  }

  const blocks = order.map(svcLabel => {
    const svcConns = groups.get(svcLabel)!
    const first = svcConns[0]
    const isSap = svcLabel.startsWith('SAP')
    const isV4 = !!(first && String(first.base_path || '').includes('odata4'))
    const svcHint = isSap ? ` [OData ${isV4 ? 'V4' : 'V2'} — use $filter, $select, $top, $format=json]` : ''
    const svcPinned = svcConns.some(c => isPinnedApiConn(c, pinnedSet))

    // Full render: small catalog, or this service is pinned (focused work).
    if (!collapseUnpinned || svcPinned) {
      const lines = svcConns.map(c => endpointLine(c, isPinnedApiConn(c, pinnedSet))).join('\n')
      return `### ${svcLabel}${svcHint}\n${lines}`
    }

    // Collapsed summary for an unpinned service in a large catalog.
    const svcId = first && first.service_id != null ? String(first.service_id) : ''
    const examples = svcConns.slice(0, 4).map(c => c.base_path).filter(Boolean).join(', ')
    const more = svcConns.length > 4 ? ', …' : ''
    const drill = svcId ? ` Call list_endpoints({service_id:"${svcId}"}) for all ids.` : ''
    return `### ${svcLabel}${svcHint} — ${svcConns.length} endpoints (e.g. ${examples}${more}).${drill}`
  })

  return CATALOG_HEADER + blocks.join('\n')
}
