// lib/api-path-variants.ts
// Deterministic path recovery for call_api. Live replays showed the model burning
// 3–4 calls per FactoryOS query guessing paths: the connection base is e.g.
// "/api/monitoring", FactoryOS (Django-style) needs a trailing slash, and the SPA
// answers unknown routes with a 200/404 HTML page. Instead of returning that miss
// to the model, call_api retries these canonical variants itself (GET only).

/** Ordered, de-duplicated URL candidates for a GET. The first is the literal request. */
export function callApiUrlVariants(base: string, basePathOnly: string, callerPath: string, query: string): string[] {
  const b = base.replace(/\/$/, '')
  const bp = basePathOnly.replace(/\/$/, '')
  const q = query ? '?' + query : ''
  const cp = callerPath && !callerPath.startsWith('/') ? '/' + callerPath : callerPath
  const paths: string[] = []
  const add = (p: string) => { if (!paths.includes(p)) paths.push(p) }
  add(bp + cp)                                         // as requested
  add(bp + cp + '/')                                   // + trailing slash (Django)
  if (cp && bp && cp.startsWith(bp + '/')) { add(cp); add(cp + '/') }          // caller already included the base path
  if (cp) {                                            // caller gave a group-relative path: /monitoring/x under /api
    const lastSeg = bp.split('/').filter(Boolean).pop() || ''
    if (lastSeg && cp.startsWith('/' + lastSeg + '/')) { const rest = cp.slice(lastSeg.length + 1); add(bp + rest); add(bp + rest + '/') }
    if (!cp.startsWith('/api/') && !bp.startsWith('/api')) { add('/api' + cp); add('/api' + cp + '/') }
    add(cp); add(cp + '/')                             // relative to the service base only
  }
  return paths.map(p => b + p.replace(/\/{2,}/g, '/') + q).filter((u, i, a) => a.indexOf(u) === i)
}

/** A response that is really the SPA fallback / an HTML error page, not data. */
export function looksLikeHtml(text: string): boolean { return /^\s*</.test(text || '') }
