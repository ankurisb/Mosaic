import { useState, useEffect } from 'react'
import { PageTitle, PageSub, Alert, Spinner } from './ui'
import { SURFACES, type Surface } from '@/lib/surfaces'

// Launch metadata per surface. Access is decided server-side; this only
// describes how to present and open each interface the user is allowed.
// `external` opens in a new tab; otherwise we navigate in-place (the no-login
// handshake endpoints redirect the current window).
const META: Record<Surface, { label: string; desc: string; href: string; external?: boolean }> = {
  n8n:      { label: 'Workflow Automation', desc: 'Build and run automation workflows (n8n).',        href: '/api/authz/n8n-login' },
  superset: { label: 'Analytics',           desc: 'Explore and build dashboards (Superset).',         href: '/api/authz/superset-login' },
  airbyte:  { label: 'Data Pipelines',      desc: 'Manage third-party connector syncs.',              href: '/settings#data-sources' },
  ciso:     { label: 'Compliance',          desc: 'Governance, risk & compliance (CISO Assistant).',  href: process.env.NEXT_PUBLIC_CISO_URL || '', external: true },
}

// Map a health status to a dot colour + human label.
type Health = 'ok' | 'degraded' | 'error' | 'unconfigured' | 'unknown'
const DOT: Record<Health, { color: string; title: string }> = {
  ok:           { color: 'var(--green-t)', title: 'Reachable' },
  degraded:     { color: 'var(--amber-t)', title: 'Degraded' },
  error:        { color: 'var(--red-t)', title: 'Unreachable' },
  unconfigured: { color: 'var(--border2)', title: 'Not configured' },
  unknown:      { color: 'var(--border2)', title: 'Status unknown' },
}

export default function TabInterfaces() {
  const [surfaces, setSurfaces] = useState<string[] | null>(null)
  const [isAdmin, setIsAdmin] = useState(false)
  const [health, setHealth] = useState<Record<string, Health>>({})
  const [error, setError] = useState('')

  useEffect(() => {
    fetch('/api/authz/surfaces')
      .then(r => r.ok ? r.json() : Promise.reject(new Error('Failed to load access')))
      .then(d => { setSurfaces(Array.isArray(d.surfaces) ? d.surfaces : []); setIsAdmin(!!d.isAdmin) })
      .catch(e => { setError(e.message); setSurfaces([]) })
  }, [])

  // Health is best-effort — the dot silently stays "unknown" if this fails, so
  // a health hiccup never blocks launching a tool.
  useEffect(() => {
    fetch('/api/health')
      .then(r => r.ok ? r.json() : Promise.reject())
      .then(d => {
        const svc = d.services || {}
        const next: Record<string, Health> = {}
        for (const s of SURFACES) next[s] = (svc[s]?.status as Health) || 'unknown'
        setHealth(next)
      })
      .catch(() => {/* leave as unknown */})
  }, [])

  // Break-glass link to the raw Airbyte portal. Admin-only. Fallback for when
  // the in-Mosaic wrapper can't do something; deliberately NOT customer-facing
  // Airbyte's own UI. For a self-hosted/bundled instance this is the local proxy;
  // for Airbyte Cloud it's cloud.airbyte.com. We resolve it from the configured
  // instance so the link doesn't dead-end at localhost:8000 for a Cloud user.
  const [airbytePortalUrl, setAirbytePortalUrl] = useState<string | null>(null)
  useEffect(() => {
    fetch('/api/airbyte?action=list')
      .then(r => r.ok ? r.json() : null)
      .then(d => {
        const inst = (d?.instances || []).find((i: { active?: number }) => i.active) || d?.instances?.[0]
        if (!inst) { setAirbytePortalUrl(null); return }
        // Prefer the browser-facing URL resolved server-side (/api/airbyte list
        // now returns `browserUrl`), which maps a bundled abctl instance to its
        // Caddy TLS front door (…:8446) so Airbyte's Secure cookie is kept on a
        // real domain. Fall back to the legacy client-side derivation below for
        // older backends that don't return browserUrl yet.
        if (inst.browserUrl) { setAirbytePortalUrl(inst.browserUrl); return }
        // The stored URL is what the Mosaic SERVER uses to reach Airbyte, which for
        // a bundled abctl instance is an internal host (host.docker.internal /
        // localhost / airbyte-proxy) the BROWSER cannot reach. Rewrite such internal
        // hosts to the current browser host on Airbyte's port so the portal opens.
        let portal: string
        if (/(^|\.)airbyte\.com/i.test(inst.url)) {
          portal = 'https://cloud.airbyte.com'
        } else if (/host\.docker\.internal|localhost|127\.0\.0\.1|airbyte-proxy|airbyte-abctl/i.test(inst.url)) {
          // bundled/internal -> reach it on the current host at Airbyte's port
          const m = inst.url.match(/:(\d+)/)
          const port = m ? m[1] : '8000'
          const host = typeof window !== 'undefined' ? window.location.hostname : 'localhost'
          portal = `http://${host}:${port}`
        } else {
          portal = inst.url // genuine BYO external URL the browser can reach
        }
        setAirbytePortalUrl(portal)
      })
      .catch(() => setAirbytePortalUrl(null))
  }, [])

  function open(href: string, external?: boolean) {
    if (external) window.open(href, '_blank', 'noopener')
    else window.location.href = href
  }

  // Surfaces the user is allowed to see. CISO is an optional bring-your-own
  // integration (not bundled) — only show its row when a browser-facing CISO URL
  // is actually configured (NEXT_PUBLIC_CISO_URL). Without one there's no valid
  // portal to open, so we hide the row rather than present a dead link. (Backend
  // reachability alone isn't enough: a leftover bundled container may be up with
  // no public URL to send the browser to.)
  const cisoConfigured = !!(META.ciso.href && /^https?:\/\//.test(META.ciso.href))
  // Superset ("Analytics") is optional/Enterprise. In editions without it (e.g.
  // desktop, which uses Mosaic's own built-in dashboards), /api/health reports it
  // 'unconfigured' — hide the row entirely rather than show a dead Analytics tool,
  // so the desktop edition carries no Superset reference. Same pattern as CISO.
  // Airbyte ("Data Pipelines") is admin-only here. Unlike n8n/Superset it has no
  // per-user SSO handshake (Airbyte Community can't federate), and both of its
  // entry points are admin-gated — the raw portal link (showPortal requires
  // isAdmin) and the Data Sources settings tab (adminOnly) — so a non-admin's
  // "Open" would dead-end. Hide the row for non-admins rather than present a dead
  // link; pipeline setup is an admin task. (Revisit if a non-admin pipelines view
  // is added.)
  const accessible = SURFACES.filter(s => (surfaces || []).includes(s))
    .filter(s => !(s === 'ciso' && !cisoConfigured))
    .filter(s => !(s === 'superset' && health.superset === 'unconfigured'))
    .filter(s => !(s === 'airbyte' && !isAdmin))

  return (
    <div className="fade-in">
      <PageTitle>Connected tools</PageTitle>
      <PageSub>Interfaces you can access. Each opens without a separate login.</PageSub>

      {error && <Alert variant="error">{error}</Alert>}

      {surfaces === null ? (
        <div style={{ padding: 28, textAlign: 'center' }}><Spinner size={18} /></div>
      ) : accessible.length === 0 ? (
        <Alert variant="info">You don&apos;t currently have access to any connected tools. An admin can grant access under Users.</Alert>
      ) : (
        <div style={{
          marginTop: 12,
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius)',
          boxShadow: 'var(--shadow)',
          overflow: 'hidden',
        }}>
          {accessible.map((s, i) => {
            const m = META[s]
            const st = health[s] || 'unknown'
            const dot = DOT[st]
            const showPortal = s === 'airbyte' && isAdmin && !!airbytePortalUrl
            return (
              <div
                key={s}
                onClick={() => open(m.href, m.external)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 14,
                  padding: '14px 18px',
                  borderTop: i > 0 ? '1px solid var(--border)' : 'none',
                  cursor: 'pointer',
                  transition: 'background .12s',
                }}
                onMouseEnter={e => (e.currentTarget.style.background = 'var(--bg)')}
                onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
              >
                {/* status dot */}
                <span
                  title={dot.title}
                  style={{ width: 9, height: 9, borderRadius: '50%', background: dot.color, flexShrink: 0, boxShadow: st === 'ok' ? `0 0 0 3px color-mix(in srgb, ${dot.color} 18%, transparent)` : 'none' }}
                />

                {/* label + description */}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 'var(--fs-lg)', fontWeight: 500, color: 'var(--text)' }}>{m.label}</div>
                  <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{m.desc}</div>
                </div>

                {/* admin-only Airbyte portal link — stops row navigation */}
                {showPortal && (
                  <a
                    href={airbytePortalUrl || '#'}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={e => e.stopPropagation()}
                    title="Open the connector engine portal (admin fallback)"
                    style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', textDecoration: 'none', whiteSpace: 'nowrap', padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border)' }}
                  >
                    Portal ↗
                  </a>
                )}

                {/* open affordance */}
                <span style={{ fontSize: 'var(--fs-md)', color: 'var(--text3)', whiteSpace: 'nowrap' }}>
                  Open{m.external ? ' ↗' : ' →'}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
