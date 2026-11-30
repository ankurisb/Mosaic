import { describe, it, expect } from 'vitest'
import { buildApiCatalog, isPinnedApiConn, type ApiConnRow } from './chat-catalog'

// --- fixtures -------------------------------------------------------------

/** Minimal connection; label/description left unset so endpoint lines stay
 *  predictable (no label note, no description suffix). */
function conn(partial: Partial<ApiConnRow> & { id: string }): ApiConnRow {
  return {
    service_id: null,
    service_label: null,
    base_path: null,
    label: null,
    description: null,
    ...partial,
  }
}

/** Build `count` connections for one service, with sequential ids/base_paths. */
function serviceConns(serviceId: string, serviceLabel: string, count: number, prefix = serviceId): ApiConnRow[] {
  return Array.from({ length: count }, (_, i) =>
    conn({
      id: `${prefix}-${i}`,
      service_id: serviceId,
      service_label: serviceLabel,
      base_path: `/${prefix}/path${i}`,
    }),
  )
}

const noPins = { pinnedSet: new Set<string>() }

// --- isPinnedApiConn ------------------------------------------------------

describe('isPinnedApiConn', () => {
  const c = conn({ id: 'c1', service_id: 'svcA' })

  it('false when the pinned set is empty', () => {
    expect(isPinnedApiConn(c, new Set())).toBe(false)
  })

  it('true when the connection id is in the set', () => {
    expect(isPinnedApiConn(c, new Set(['c1']))).toBe(true)
  })

  it('true when the service_id is in the set', () => {
    expect(isPinnedApiConn(c, new Set(['svcA']))).toBe(true)
  })

  it('false when neither id nor service_id is in the set', () => {
    expect(isPinnedApiConn(c, new Set(['other', 'svcZ']))).toBe(false)
  })

  it('false when service_id is null and id not pinned', () => {
    expect(isPinnedApiConn(conn({ id: 'x' }), new Set(['svcA']))).toBe(false)
  })
})

// --- buildApiCatalog: empty ----------------------------------------------

describe('buildApiCatalog — empty input', () => {
  it('returns an empty string for no connections', () => {
    expect(buildApiCatalog([], noPins)).toBe('')
  })
})

// --- buildApiCatalog: small catalog, no pins (no-regression) -------------

describe('buildApiCatalog — small catalog, no pins (full render)', () => {
  const conns = [
    ...serviceConns('svcA', 'Service A', 2),
    ...serviceConns('svcB', 'Service B', 3),
  ]
  const out = buildApiCatalog(conns, noPins)

  it('renders a ### header per service', () => {
    expect(out).toContain('### Service A')
    expect(out).toContain('### Service B')
  })

  it('renders one full endpoint line per connection', () => {
    expect(out).toContain('  - id:"svcA-0" | /svcA/path0 (call any method + sub-path under this base)')
    expect(out).toContain('  - id:"svcA-1" | /svcA/path1 (call any method + sub-path under this base)')
    expect(out).toContain('  - id:"svcB-0" | /svcB/path0 (call any method + sub-path under this base)')
    expect(out).toContain('  - id:"svcB-2" | /svcB/path2 (call any method + sub-path under this base)')
  })

  it('has no collapsed "— N endpoints" summary', () => {
    // Note: the constant catalog header mentions list_endpoints(...) as an
    // explanation, so we assert against the collapsed-summary shape itself,
    // which only appears per-service when a service is collapsed.
    expect(out).not.toContain('endpoints (e.g.')
    expect(out).not.toContain('Call list_endpoints({service_id:')
  })
})

// --- buildApiCatalog: large catalog, unpinned collapses ------------------

describe('buildApiCatalog — large catalog collapses unpinned services', () => {
  // 90 connections > default threshold of 80, split across 3 services.
  const conns = [
    ...serviceConns('svcA', 'Service A', 30),
    ...serviceConns('svcB', 'Service B', 30),
    ...serviceConns('svcC', 'Service C', 30),
  ]
  const out = buildApiCatalog(conns, noPins)

  it('collapses each unpinned service to a single "— N endpoints" summary', () => {
    expect(out).toContain('### Service A — 30 endpoints (e.g. ')
    expect(out).toContain('### Service B — 30 endpoints (e.g. ')
    expect(out).toContain('### Service C — 30 endpoints (e.g. ')
  })

  it('names the list_endpoints drill-in tool with the service id', () => {
    expect(out).toContain('list_endpoints({service_id:"svcA"})')
    expect(out).toContain('list_endpoints({service_id:"svcB"})')
    expect(out).toContain('list_endpoints({service_id:"svcC"})')
  })

  it('shows up to 4 example base_paths with an ellipsis for the rest', () => {
    expect(out).toContain('(e.g. /svcA/path0, /svcA/path1, /svcA/path2, /svcA/path3, …)')
  })

  it('does not emit the individual endpoint id lines for collapsed services', () => {
    expect(out).not.toContain('  - id:"svcA-0"')
    expect(out).not.toContain('  - id:"svcB-15"')
    expect(out).not.toContain('  - id:"svcC-29"')
  })

  it('also collapses when forced by a low threshold on a small catalog', () => {
    const few = [...serviceConns('svcA', 'Service A', 2), ...serviceConns('svcB', 'Service B', 2)]
    const forced = buildApiCatalog(few, { pinnedSet: new Set(), threshold: 2 })
    expect(forced).toContain('### Service A — 2 endpoints (e.g. ')
    expect(forced).toContain('list_endpoints({service_id:"svcA"})')
    expect(forced).not.toContain('  - id:"svcA-0"')
  })
})

// --- buildApiCatalog: pinned service stays full in a large catalog -------

describe('buildApiCatalog — pinned service stays full in a large catalog', () => {
  const conns = [
    ...serviceConns('svcA', 'Service A', 30),
    ...serviceConns('svcB', 'Service B', 30),
    ...serviceConns('svcC', 'Service C', 30),
  ]

  it('renders the service full when its service_id is pinned, others collapse', () => {
    const out = buildApiCatalog(conns, { pinnedSet: new Set(['svcB']) })
    // Pinned service B: full endpoint lines present, no collapse summary.
    expect(out).toContain('  - id:"svcB-0" | /svcB/path0 (call any method + sub-path under this base)')
    expect(out).toContain('  - id:"svcB-29" | /svcB/path29 (call any method + sub-path under this base)')
    expect(out).not.toContain('### Service B — 30 endpoints')
    // Unpinned services A and C still collapse.
    expect(out).toContain('### Service A — 30 endpoints (e.g. ')
    expect(out).toContain('### Service C — 30 endpoints (e.g. ')
    expect(out).not.toContain('  - id:"svcA-0"')
  })

  it('renders the service full when one of its connection ids is pinned', () => {
    const out = buildApiCatalog(conns, { pinnedSet: new Set(['svcB-5']) })
    expect(out).toContain('  - id:"svcB-0" | /svcB/path0 (call any method + sub-path under this base)')
    expect(out).toContain('  - id:"svcB-5" | /svcB/path5 (call any method + sub-path under this base)')
    expect(out).not.toContain('### Service B — 30 endpoints')
    expect(out).toContain('### Service A — 30 endpoints (e.g. ')
  })
})

// --- buildApiCatalog: field gloss only for pinned connections ------------

describe('buildApiCatalog — fieldGloss only appended for pinned connections', () => {
  const GLOSS = '\n    known fields: id, name, qty'

  it('appends the gloss for a pinned connection and omits it for an unpinned one (small catalog)', () => {
    const conns = [
      conn({ id: 'svcA-0', service_id: 'svcA', service_label: 'Service A', base_path: '/a0', fieldGloss: GLOSS }),
      conn({ id: 'svcB-0', service_id: 'svcB', service_label: 'Service B', base_path: '/b0', fieldGloss: GLOSS }),
    ]
    // Pin connection svcA-0 only. Small catalog (2 <= 80) so both render full,
    // but gloss is a per-connection, pinned-only decoration.
    const out = buildApiCatalog(conns, { pinnedSet: new Set(['svcA-0']) })

    const lineA = '  - id:"svcA-0" | /a0 (call any method + sub-path under this base)' + GLOSS
    expect(out).toContain(lineA)

    // The unpinned connection line must appear WITHOUT the gloss suffix.
    const lineBbare = '  - id:"svcB-0" | /b0 (call any method + sub-path under this base)'
    expect(out).toContain(lineBbare)
    expect(out).not.toContain(lineBbare + GLOSS)
  })

  it('does not append any gloss when nothing is pinned', () => {
    const conns = [
      conn({ id: 'svcA-0', service_id: 'svcA', service_label: 'Service A', base_path: '/a0', fieldGloss: GLOSS }),
    ]
    const out = buildApiCatalog(conns, noPins)
    expect(out).not.toContain(GLOSS)
  })
})

// --- buildApiCatalog: determinism and ordering ---------------------------

describe('buildApiCatalog — determinism and first-seen ordering', () => {
  it('preserves first-seen service order even when connections are interleaved', () => {
    const conns = [
      conn({ id: 'b-0', service_id: 'svcB', service_label: 'Service B', base_path: '/b0' }),
      conn({ id: 'a-0', service_id: 'svcA', service_label: 'Service A', base_path: '/a0' }),
      conn({ id: 'b-1', service_id: 'svcB', service_label: 'Service B', base_path: '/b1' }),
      conn({ id: 'c-0', service_id: 'svcC', service_label: 'Service C', base_path: '/c0' }),
    ]
    const out = buildApiCatalog(conns, noPins)
    // Service B seen first, then A, then C.
    expect(out.indexOf('### Service B')).toBeLessThan(out.indexOf('### Service A'))
    expect(out.indexOf('### Service A')).toBeLessThan(out.indexOf('### Service C'))
  })

  it('preserves connection input order within a service', () => {
    const conns = [
      conn({ id: 'a-1', service_id: 'svcA', service_label: 'Service A', base_path: '/a1' }),
      conn({ id: 'a-0', service_id: 'svcA', service_label: 'Service A', base_path: '/a0' }),
    ]
    const out = buildApiCatalog(conns, noPins)
    expect(out.indexOf('id:"a-1"')).toBeLessThan(out.indexOf('id:"a-0"'))
  })

  it('returns an identical string when called twice with the same input', () => {
    const conns = [
      ...serviceConns('svcA', 'Service A', 30),
      ...serviceConns('svcB', 'Service B', 30),
      ...serviceConns('svcC', 'Service C', 30),
    ]
    const opts = { pinnedSet: new Set(['svcB']) }
    expect(buildApiCatalog(conns, opts)).toBe(buildApiCatalog(conns, opts))
  })
})
