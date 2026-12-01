// Unit tests for the list_operations persisted-cache round-trip (B-lazy).
import { describe, it, expect } from 'vitest'
import { toPersistedOps, parsePersistedOps } from './api-ops-cache'
import type { DiscoverResult } from './api-discover'

const disc: DiscoverResult = {
  source: 'route-map',
  note: 'from Django route map',
  collections: [
    { path: '/api/tool-life/instances', label: 'instances' },
    { path: '/api/cbm/alerts', label: 'alerts' },
  ],
}

describe('api-ops-cache round-trip', () => {
  it('serializes then parses back to the same discovery within TTL', () => {
    const now = 1_000_000
    const raw = JSON.stringify(toPersistedOps(disc, now))
    const back = parsePersistedOps(raw, now + 60_000, 24 * 3600_000)
    expect(back).not.toBeNull()
    expect(back!.source).toBe('route-map')
    expect(back!.note).toBe('from Django route map')
    expect(back!.collections.map(c => c.path)).toEqual(['/api/tool-life/instances', '/api/cbm/alerts'])
  })

  it('drops only path+label (no extra fields leak through)', () => {
    const p = toPersistedOps(disc, 5)
    expect(Object.keys(p.collections[0]).sort()).toEqual(['label', 'path'])
  })

  it('returns null past the TTL', () => {
    const now = 1_000_000
    const raw = JSON.stringify(toPersistedOps(disc, now))
    expect(parsePersistedOps(raw, now + 24 * 3600_000, 24 * 3600_000)).toBeNull()
    expect(parsePersistedOps(raw, now + 24 * 3600_000 + 1, 24 * 3600_000)).toBeNull()
  })

  it('returns null for missing / malformed / wrong-shape blobs', () => {
    expect(parsePersistedOps(null, 1, 1000)).toBeNull()
    expect(parsePersistedOps('', 1, 1000)).toBeNull()
    expect(parsePersistedOps('not json{', 1, 1000)).toBeNull()
    expect(parsePersistedOps(JSON.stringify({ source: 'spec' }), 1, 1000)).toBeNull()        // no collections / at
    expect(parsePersistedOps(JSON.stringify({ collections: [], at: 'x' }), 1, 1000)).toBeNull() // at not a number
  })

  it('accepts an empty-collections blob that is still fresh (a real "nothing here" answer)', () => {
    const raw = JSON.stringify({ source: 'none', at: 10, collections: [] })
    const back = parsePersistedOps(raw, 20, 1000)
    expect(back).not.toBeNull()
    expect(back!.collections).toEqual([])
  })
})
