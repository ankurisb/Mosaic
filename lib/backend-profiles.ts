// lib/backend-profiles.ts
// Backend profiles: per-backend knowledge kept as DATA (lib/backend-profiles/*.json),
// never as code. A profile says how to recognise a backend from its discovered
// routes, and which GET routes must never be called because they write (some
// legacy APIs recompute and store data on a GET). Report data mappings for a
// backend live beside its profile. A new backend version (e.g. FactoryOS v2) is a
// new JSON file; no code changes.
import factoryosV1 from './backend-profiles/factoryos-v1.json'
import factoryosV1Mapping from './backend-profiles/factoryos-v1.mapping.json'

export interface BlockedGet { path: string; reason: string }
export interface BackendProfile {
  id: string
  name: string
  notes?: string
  detect: { all_of: string[] }
  blocked_get: BlockedGet[]
}

export const PROFILES: BackendProfile[] = [factoryosV1 as BackendProfile]

/** Compare paths with every {param} treated alike and slashes trimmed. */
function shape(p: string): string {
  return '/' + String(p || '').split('?')[0].replace(/\{[^}/]*\}/g, '{p}').replace(/^\/+|\/+$/g, '')
}

/** The profile whose detection routes are all present among the discovered paths. */
export function detectProfile(paths: string[]): BackendProfile | undefined {
  const have = new Set(paths.map(shape))
  return PROFILES.find(pr => pr.detect.all_of.length > 0 && pr.detect.all_of.every(d => have.has(shape(d))))
}

/** A template like /api/x/{id}/y as a regex that matches a concrete request path,
 *  with any prefix (the base URL may already carry /api) and an optional trailing slash. */
function templateRegex(template: string): RegExp {
  // A leading "api" segment is dropped: the base URL often carries it already,
  // and any prefix is allowed below.
  const body = template.replace(/^\/+|\/+$/g, '').replace(/^api\//i, '').split('/').map(seg =>
    /^\{[^}]*\}$/.test(seg) ? '[^/?#]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/')
  return new RegExp(`(?:^|/)${body}/?$`, 'i')
}

// Path words that mark a GET as a write in loosely-built APIs. Matched as whole
// hyphen/underscore/slash-separated tokens, so "runtime-report" or "address" never match.
const WRITE_TOKENS = new Set([
  'add', 'create', 'update', 'edit', 'delete', 'remove', 'upload', 'assign', 'unassign', 'reassign',
  'reset', 'sync', 'recompute', 'recalculate', 'regenerate', 'trigger', 'approve', 'reject', 'submit', 'toggle',
])

/** True when a route's own words say it changes data (used to keep it out of the catalogue). */
export function looksLikeWriteRoute(path: string): boolean {
  const words = String(path || '').split('?')[0].split('/')
    .filter(s => s && !/^\{.*\}$/.test(s) && !/^<.*>$/.test(s))
    .flatMap(s => s.toLowerCase().split(/[-_]/))
  return words.some(w => WRITE_TOKENS.has(w))
}

/**
 * Why a GET to this path must not be sent, or null if it is fine. Checks every
 * profile's explicit block list, then the generic write-word rule. Enforced in
 * the API client, so every caller (chat, reports, agents) is covered.
 */
export function blockedGetReason(path: string): string | null {
  const p = '/' + String(path || '').split('?')[0].replace(/^\/+/, '')
  for (const pr of PROFILES) {
    for (const b of pr.blocked_get) {
      if (templateRegex(b.path).test(p)) return `${pr.name}: ${b.reason}`
    }
  }
  if (looksLikeWriteRoute(p)) return 'The path names a write action (for example update, delete, upload, assign or sync), so Mosaic does not send it as a read.'
  return null
}

// Report data mappings that also name the columns of unlabelled rows (see DatasetSpec.columns).
const MAPPINGS: Array<{ name: string; datasets: Record<string, { request: { path: string }; columns?: string[]; columns_note?: string }> }> = [
  { name: (factoryosV1 as BackendProfile).name, datasets: (factoryosV1Mapping as { datasets: Record<string, { request: { path: string }; columns?: string[]; columns_note?: string }> }).datasets },
]

/**
 * Column names for an endpoint whose rows are unlabelled lists (FactoryOS reporting endpoints), from the same
 * backend mapping Digests use, so chat and agents read position [15] as setup time exactly as a Digest does.
 * Null when the path is not one of them.
 */
export function fieldGuide(path: string): { backend: string; columns: Record<string, string>; note?: string } | null {
  const p = '/' + String(path || '').split('?')[0].replace(/^\/+/, '')
  for (const m of MAPPINGS) {
    for (const ds of Object.values(m.datasets)) {
      if (!ds.columns?.length || !templateRegex(ds.request.path).test(p)) continue
      return { backend: m.name, columns: Object.fromEntries(ds.columns.map((c, i) => [`[${i}]`, c])), ...(ds.columns_note ? { note: ds.columns_note } : {}) }
    }
  }
  return null
}
