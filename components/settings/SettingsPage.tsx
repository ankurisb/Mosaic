'use client'
import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import type { SessionUser } from '@/lib/auth'
import { useIsMobile } from '@/lib/useIsMobile'
import { UpdateModal } from '@/components/UpdateModal'
import TabKeys from './TabKeys'
import TabAiProvider from './TabAiProvider'
import TabAuth from './TabAuth'
import TabUsers from './TabUsers'
import TabUsage from './TabUsage'
import TabMonitor from './TabMonitor'
import TabDataSources from './TabDataSources'
import TabAbout from './TabAbout'
import TabRcaWorkflows from './TabRcaWorkflows'
import TabAnalytics from './TabAnalytics'
import TabMetrics from './TabMetrics'
import TabIntegrations from './TabIntegrations'
import TabGuardrails from './TabGuardrails'
import TabSetup from './TabSetup'
import TabDeveloperAPI from './TabDeveloperAPI'
import TabAudit from './TabAudit'
import TabDataRetention from './TabDataRetention'
import TabSupport from './TabSupport'
import TabTransparency from './TabTransparency'
import TabReliability from './TabReliability'
import TabBackup from './TabBackup'
import TabInterfaces from './TabInterfaces'
import TabAccount from './TabAccount'
import TabMemory from './TabMemory'
import TabCustomization from './TabCustomization'
import { APP_VERSION } from '@/lib/version'

const ALL_TABS = [
  // Regular users only see settings relevant to them: their own account
  // (Password), their own consumption (Usage analytics — the API scopes
  // non-admins to their own user_id), the tools they can launch (Connected
  // tools), RCA workflows, and About. Everything else is an admin concern.
  // NOTE: backends already enforce admin server-side (403) — this filter is
  // UX, so users aren't shown controls that would just reject them.
  { id: 'setup',         label: 'Setup',                adminOnly: true  },
  { id: 'account',       label: 'Password',             adminOnly: false },
  { id: 'customization', label: 'Customization',        adminOnly: false },
  { id: 'ai-provider',   label: 'AI Provider',          adminOnly: true  },
  { id: 'keys',          label: 'API keys',             adminOnly: true  },
  { id: 'auth',          label: 'Authentication',       adminOnly: true, enterpriseOnly: true  },
  { id: 'users',         label: 'Users',                adminOnly: true, enterpriseOnly: true  },
  { id: 'usage',         label: 'Usage analytics',      adminOnly: false },
  { id: 'memory',        label: 'Memory',               adminOnly: false },
  { id: 'system-health', label: 'System health',        adminOnly: true  },
  { id: 'data-sources',  label: 'Data sources',         adminOnly: true  },
  { id: 'interfaces',    label: 'Connected tools',      adminOnly: false },
  { id: 'rca-workflows', label: 'RCA workflows',        adminOnly: false },
  { id: 'analytics',     label: 'Analysis capabilities',adminOnly: true  },
  { id: 'metrics',       label: 'Business definitions', adminOnly: true  },
  { id: 'guardrails',    label: 'Guardrails',           adminOnly: true, enterpriseOnly: true  },
  { id: 'notifications', label: 'Notifications',        adminOnly: true  },
  { id: 'developer-api', label: 'Developer API',        adminOnly: true, enterpriseOnly: true  },
  { id: 'audit',         label: 'Audit trail',          adminOnly: true, enterpriseOnly: true  },
  { id: 'transparency',  label: 'AI Decision Log',      adminOnly: true, enterpriseOnly: true  },
  { id: 'reliability',   label: 'Answer reliability',   adminOnly: true  },
  { id: 'data-retention',label: 'Data retention',       adminOnly: true, enterpriseOnly: true  },
  { id: 'backup',        label: 'Backup & restore',     adminOnly: true, enterpriseOnly: true  },
  { id: 'support',       label: 'Remote support',       adminOnly: true, enterpriseOnly: true  },
  { id: 'about',         label: 'About',                adminOnly: false },
]

// The menu in six sections instead of one list of 25. A section folds shut; the one holding the open page
// starts open, and what you open or close is remembered (per browser). Sections with no visible page
// (e.g. for a non-admin) are not shown.
const TAB_GROUPS: Array<{ id: string; label: string; tabs: string[] }> = [
  { id: 'you',    label: 'Your account',       tabs: ['account', 'customization', 'memory'] },
  { id: 'org',    label: 'Organisation',       tabs: ['setup', 'users', 'auth', 'notifications'] },
  { id: 'data',   label: 'Data & AI',          tabs: ['data-sources', 'interfaces', 'ai-provider', 'metrics', 'analytics', 'rca-workflows'] },
  { id: 'trust',  label: 'Trust & compliance', tabs: ['guardrails', 'reliability', 'transparency', 'audit', 'data-retention'] },
  { id: 'dev',    label: 'Developers',         tabs: ['keys', 'developer-api'] },
  { id: 'system', label: 'System',             tabs: ['system-health', 'usage', 'backup', 'support', 'about'] },
]
const GROUP_OF: Record<string, string> = Object.fromEntries(TAB_GROUPS.flatMap(g => g.tabs.map(t => [t, g.id])))
const GROUPS_KEY = 'mosaic.settings.openGroups'

function TabIcon({ id }: { id: string }) {
  const p = { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' as const }
  switch (id) {
    case 'setup':        return <svg {...p}><path d="M2 4h10M2 7h6M2 10h8"/><circle cx="11" cy="10" r="2" fill="none"/><path d="M12.5 11.5l1.5 1.5"/></svg>
    case 'account':      return <svg {...p}><rect x="2.5" y="6" width="9" height="6.5" rx="1.5"/><path d="M4.5 6V4.2a2.5 2.5 0 015 0V6"/><circle cx="7" cy="9" r="1"/><path d="M7 9.8v1.4"/></svg>
    case 'developer-api':return <svg {...p}><path d="M4 5l-3 2 3 2M10 5l3 2-3 2M7 3l-1 8"/></svg>
    case 'audit':        return <svg {...p}><path d="M2 4h10M2 7h7M2 10h5"/><path d="M11 8l1.5 1.5L15 7"/></svg>
    case 'reliability':  return <svg {...p}><path d="M2 11l3-4 2.5 2L12 3"/><path d="M9.5 3H12v2.5"/></svg>
    case 'transparency': return <svg {...p}><circle cx="7" cy="7" r="5.5"/><path d="M7 4v3l2 1.5"/><path d="M4.5 10.5l-2 2"/></svg>
    case 'ai-provider':  return <svg {...p}><rect x="3.5" y="3.5" width="7" height="7" rx="1.2"/><path d="M5.5 1.5v2M8.5 1.5v2M5.5 10.5v2M8.5 10.5v2M1.5 5.5h2M1.5 8.5h2M10.5 5.5h2M10.5 8.5h2"/></svg>
    case 'keys':         return <svg {...p}><circle cx="5.5" cy="5.5" r="2.5"/><path d="M7.5 7.5l4 4M9.5 9.5l1.5-1.5"/></svg>
    case 'auth':         return <svg {...p}><rect x="2" y="6" width="10" height="7" rx="1.5"/><path d="M4 6V4a3 3 0 016 0v2"/></svg>
    case 'users':        return <svg {...p}><circle cx="5" cy="4" r="2"/><path d="M1 12c0-2.2 1.8-4 4-4s4 1.8 4 4"/><circle cx="11" cy="5" r="1.5"/><path d="M11 8.5c1.4 0 2.5.9 2.5 2"/></svg>
    case 'usage':        return <svg {...p}><rect x="1" y="7" width="3" height="6" rx="0.5"/><rect x="5.5" y="4" width="3" height="9" rx="0.5"/><rect x="10" y="1" width="3" height="12" rx="0.5"/></svg>
    case 'system-health':      return <svg {...p}><rect x="1" y="2" width="12" height="8" rx="1.5"/><path d="M4 13h6M7 10v3"/><path d="M3 6l2 2 2-3 2 2 1.5-1.5"/></svg>
    case 'data-sources': return <svg {...p}><ellipse cx="7" cy="4" rx="5" ry="2"/><path d="M2 4v6c0 1.1 2.2 2 5 2s5-.9 5-2V4"/><path d="M2 7c0 1.1 2.2 2 5 2s5-.9 5-2"/></svg>
    case 'interfaces':   return <svg {...p}><rect x="1.5" y="1.5" width="4.5" height="4.5" rx="1"/><rect x="8" y="1.5" width="4.5" height="4.5" rx="1"/><rect x="1.5" y="8" width="4.5" height="4.5" rx="1"/><rect x="8" y="8" width="4.5" height="4.5" rx="1"/></svg>
    case 'query-runner': return <svg {...p}><rect x="1" y="2" width="12" height="10" rx="1.5"/><path d="M4 5.5l2 2-2 2M8 9.5h2.5" strokeLinejoin="round"/></svg>
    case 'apis':         return <svg {...p}><rect x="1" y="4" width="12" height="6" rx="1.5"/><path d="M3.5 7h2M8.5 7h2"/></svg>
    case 'files':        return <svg {...p}><path d="M2 3h4l1.5 2H12a1 1 0 011 1v5a1 1 0 01-1 1H2a1 1 0 01-1-1V4a1 1 0 011-1z"/></svg>
    case 'analytics':    return <svg {...p}><polyline points="2,12 7,6 11,10 14,4 18,8"/><line x1="2" y1="12" x2="18" y2="12" opacity={0.3}/><circle cx="14" cy="4" r="1.5" fill="currentColor" stroke="none"/></svg>
    case 'metrics':      return <svg {...p}><path d="M3 3v14h14"/><path d="M6 12l3-4 3 2 4-6" /></svg>
    case 'rca-workflows':return <svg {...p}><rect x="1" y="1" width="4" height="3" rx="1"/><rect x="1" y="10" width="4" height="3" rx="1"/><rect x="9" y="5.5" width="4" height="3" rx="1"/><line x1="3" y1="4" x2="3" y2="10"/><line x1="3" y1="7" x2="9" y2="7"/></svg>
    case 'notifications': return <svg {...p}><circle cx="3" cy="7" r="1.5"/><circle cx="11" cy="3" r="1.5"/><circle cx="11" cy="11" r="1.5"/><path d="M4.5 7h2l2-4M4.5 7h2l2 4"/></svg>
    case 'guardrails':   return <svg {...p}><path d="M7 1l5 2v4c0 2.5-2 4.5-5 6C4 11.5 2 9.5 2 7V3l5-2z"/><path d="M5 7l1.5 1.5L9 5"/></svg>
    case 'data-retention': return <svg {...p}><circle cx="7" cy="7" r="5.5"/><path d="M7 4v3.5l2 1.5"/><path d="M2 7h1M12 7h1M7 2v1M7 12v1"/></svg>
    case 'support':      return <svg {...p}><path d="M7 1l3 2v4c0 2-1.5 3.5-3 4.5C4.5 10.5 3 9 3 7V3l3-2z"/><path d="M5 7l1.5 1.5L9 5"/></svg>
    case 'backup':       return <svg {...p}><path d="M7 1v8M4 6l3 3 3-3"/><path d="M2 10v2a1 1 0 001 1h8a1 1 0 001-1v-2"/></svg>
    case 'about':        return <svg {...p}><circle cx="7" cy="7" r="5.5"/><path d="M7 6.5v4M7 4.5v.5"/></svg>
    case 'memory':       return <svg {...p}><path d="M4.5 2.5h5a1 1 0 011 1v9l-3.5-2-3.5 2v-9a1 1 0 011-1z"/></svg>
    case 'customization':return <svg {...p}><circle cx="7" cy="7" r="5.5"/><circle cx="4.7" cy="5.5" r="0.9" fill="currentColor" stroke="none"/><circle cx="7" cy="4.4" r="0.9" fill="currentColor" stroke="none"/><circle cx="9.3" cy="5.5" r="0.9" fill="currentColor" stroke="none"/><path d="M7 12.5c1 0 1.3-1 .8-1.7-.4-.6-.1-1.3.7-1.3h.5"/></svg>
    default:             return null
  }
}

// Admin tabs an auditor may open read-only. Remote support is excluded (it
// grants live access to the box, not something to inspect).
const AUDITOR_HIDDEN_TABS = new Set(['support'])

export default function SettingsPage({ user: sessionUser }: { user: SessionUser }) {
  const router = useRouter()
  // Auditor: read-only inspection (lib/roles.ts). The admin tabs render in their
  // admin view so the configuration is visible; every change they attempt is
  // refused server-side (middleware.ts), and the banner below says so. Users tab
  // gets the real role so it hides invite and per-user actions.
  const isAuditor = sessionUser.role === 'auditor'
  const user: SessionUser = isAuditor ? { ...sessionUser, role: 'admin' } : sessionUser
  const canSeeTab = (t: { id: string; adminOnly: boolean }) =>
    !t.adminOnly || sessionUser.role === 'admin' || (isAuditor && !AUDITOR_HIDDEN_TABS.has(t.id))
  // Edition gates enterprise-only tabs out of Personal (single-user local app):
  // Users/Auth/Audit etc. can't function on a localhost, one-person install.
  const [edition, setEdition] = useState<string>('enterprise')
  const [showUpdate, setShowUpdate] = useState(false)
  const isMobile = useIsMobile()
  const [mobileNav, setMobileNav] = useState(false)
  const [deploy, setDeploy] = useState<{ edition?: string; currentVersion?: string; updateAvailable?: boolean; latestVersion?: string | null; changelog?: { version: string; date: string; sections: Record<string, string[]> }[] }>({})
  const TABS = ALL_TABS.filter(t =>
    canSeeTab(t) &&
    !(edition === 'personal' && t.enterpriseOnly)
  )
  const validTabIds = TABS.map(t => t.id)

  const [tab, setTab] = useState(user.role === 'admin' ? 'setup' : 'keys')
  // Which menu sections are open (remembered in this browser; opening a page opens its section).
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set())
  useEffect(() => { try { const v = JSON.parse(localStorage.getItem(GROUPS_KEY) || '[]'); if (Array.isArray(v)) setOpenGroups(prev => new Set([...prev, ...v.map(String)])) } catch { /* storage unavailable */ } }, [])
  // Arriving on a page opens its section (it can still be closed).
  useEffect(() => { const g = GROUP_OF[tab]; if (g) setOpenGroups(prev => prev.has(g) ? prev : new Set([...prev, g])) }, [tab])
  const toggleGroup = (id: string) => setOpenGroups(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    try { localStorage.setItem(GROUPS_KEY, JSON.stringify([...next])) } catch { /* storage unavailable */ }
    return next
  })

  // Update check: /api/deployment already compares the running version against
  // the latest GitHub release (via GITHUB_TOKEN). We only surface the result —
  // the operator decides when to upgrade; Mosaic never forces or auto-applies an
  // update. When one is available we show a subtle link to the release.
  const [update, setUpdate] = useState<{ available: boolean; latest: string | null; url: string | null }>({ available: false, latest: null, url: null })
  useEffect(() => {
    fetch('/api/deployment')
      .then(r => r.ok ? r.json() : null)
      .then(d => {
        if (!d) return
        setDeploy(d)
        if (d.edition) setEdition(d.edition)
        if (d.updateAvailable) setUpdate({ available: true, latest: d.latestVersion || null, url: d.latestReleaseUrl || null })
      })
      .catch(() => {})
  }, [])

  // If the current tab got filtered out (e.g. edition resolved to personal after a
  // deep-link to an enterprise-only tab), fall back to a valid one.
  useEffect(() => {
    if (!validTabIds.includes(tab)) setTab(validTabIds[0] || 'account')
  }, [edition])

  // Sync from URL hash after mount (SSR-safe — no window access during SSR)
  useEffect(() => {
    const hash = window.location.hash.replace('#', '')
    if (validTabIds.includes(hash)) setTab(hash)
  }, [])

  // Listen for hash changes so TabSetup action buttons can navigate here
  useEffect(() => {
    function onHashChange() {
      const hash = window.location.hash.replace('#', '')
      const ids = ALL_TABS.filter(canSeeTab).map(t => t.id)
      if (ids.includes(hash)) setTab(hash)
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  function navigateTab(id: string) {
    setTab(id)
    window.location.hash = id
    if (isMobile) setMobileNav(false)
  }

  return (
    <div style={{ display: 'flex', height: 'var(--app-vh, 100dvh)', overflow: 'hidden', background: 'var(--bg)', position: 'relative' }}>
      {showUpdate && <UpdateModal deploy={deploy} onClose={() => setShowUpdate(false)} />}
      {isMobile && mobileNav && <div onClick={() => setMobileNav(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 99 }} />}

      {/* Sidebar */}
      <div style={isMobile
        ? { position: 'fixed', top: 0, left: 0, bottom: 0, width: 'min(84vw, 320px)', zIndex: 100, transform: mobileNav ? 'translateX(0)' : 'translateX(-100%)', transition: 'transform .25s ease', display: 'flex', flexDirection: 'column', background: 'var(--surface)', borderRight: '1px solid var(--border)', boxShadow: mobileNav ? 'var(--shadow-lg)' : 'none', paddingTop: 'var(--safe-top)' }
        : { width: 240, flexShrink: 0, display: 'flex', flexDirection: 'column', background: 'var(--surface)', borderRight: '1px solid var(--border)' }}>

        {/* Logo — top padding clears the window edge / macOS title bar (Electron app). */}
        <div style={{ padding: '28px 16px 14px', borderBottom: '1px solid var(--border)' }}>
          <div style={{ marginBottom: 2 }}>
            <span style={{ fontFamily: 'var(--font-serif)', fontSize: 'var(--fs-2xl)', color: 'var(--text)' }}>Mosaic</span>
          </div>
          <button onClick={() => router.push('/')} style={{ background: 'none', border: 'none', fontSize: 'var(--fs-sm)', color: 'var(--text3)', cursor: 'pointer', padding: 0, fontFamily: 'inherit', display: 'flex', alignItems: 'center', gap: 6 }}>
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M9 2L4 7l5 5"/></svg>
            Back to chat
          </button>
        </div>

        {/* Nav */}
        <div style={{ flex: 1, padding: '8px 8px', overflowY: 'auto' }}>
          {TAB_GROUPS.map(g => {
            const items = g.tabs.map(id => TABS.find(t => t.id === id)).filter((t): t is (typeof TABS)[number] => !!t)
            if (!items.length) return null
            const open = openGroups.has(g.id)
            return (
              <div key={g.id} style={{ marginBottom: 4 }}>
                <button onClick={() => toggleGroup(g.id)} aria-expanded={open}
                  style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 8, padding: isMobile ? '12px 10px 8px' : '9px 10px 5px', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', color: 'var(--text3)', fontSize: 'var(--fs-xs)', fontWeight: 600, letterSpacing: '.06em', textTransform: 'uppercase', textAlign: 'left' }}>
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .12s', flexShrink: 0 }}><path d="M3.5 2l3 3-3 3"/></svg>
                  <span style={{ flex: 1 }}>{g.label}</span>
                  {!open && <span style={{ fontWeight: 500, letterSpacing: 0, color: 'var(--text4)' }}>{items.length}</span>}
                </button>
                {open && items.map(t => (
            <button key={t.id} onClick={() => navigateTab(t.id)} aria-current={tab === t.id ? 'page' : undefined}
              style={{ width: '100%', padding: isMobile ? '12px 12px' : '9px 12px', background: tab === t.id ? 'var(--bg3)' : 'transparent', border: `1px solid ${tab === t.id ? 'var(--border2)' : 'transparent'}`, borderRadius: 'var(--radius-sm)', cursor: 'pointer', fontSize: 'var(--fs-md)', color: tab === t.id ? 'var(--text)' : 'var(--text2)', textAlign: 'left', display: 'flex', alignItems: 'center', gap: isMobile ? 11 : 9, fontFamily: 'inherit', marginBottom: 1, transition: 'background .12s' }}
              onMouseEnter={e => { if (tab !== t.id) e.currentTarget.style.background = 'var(--bg3)' }}
              onMouseLeave={e => { if (tab !== t.id) e.currentTarget.style.background = 'transparent' }}>
              <span style={{ width: 18, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, color: tab === t.id ? 'var(--text)' : 'var(--text3)' }}><TabIcon id={t.id} /></span>
              {t.label}
            </button>
                ))}
              </div>
            )
          })}
          {/* Any page not placed in a section still appears (a new page added without a section). */}
          {TABS.filter(t => !GROUP_OF[t.id]).map(t => (
            <button key={t.id} onClick={() => navigateTab(t.id)}
              style={{ width: '100%', padding: isMobile ? '12px 12px' : '9px 12px', background: tab === t.id ? 'var(--bg3)' : 'transparent', border: `1px solid ${tab === t.id ? 'var(--border2)' : 'transparent'}`, borderRadius: 'var(--radius-sm)', cursor: 'pointer', fontSize: 'var(--fs-md)', color: tab === t.id ? 'var(--text)' : 'var(--text2)', textAlign: 'left', display: 'flex', alignItems: 'center', gap: isMobile ? 11 : 9, fontFamily: 'inherit', marginBottom: 1 }}>
              <span style={{ width: 18, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}><TabIcon id={t.id} /></span>
              {t.label}
            </button>
          ))}
        </div>

        {/* User + theme */}
        <div style={{ borderTop: '1px solid var(--border)', padding: '10px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ flex: 1, overflow: 'hidden' }}>
            <div style={{ fontSize: 'var(--fs-md)', fontWeight: 500, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user.name}</div>
            <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user.email}</div>
            <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text4)', marginTop: 2, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span>v{deploy?.currentVersion || APP_VERSION}</span>
              {update.available && (
                <button
                  onClick={() => setShowUpdate(true)}
                  title={update.latest ? `Version ${update.latest} is available` : 'A new version is available'}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--blue-t)', background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontWeight: 600 }}
                >
                  <span style={{ width: 5, height: 5, borderRadius: '50%', background: 'var(--blue-t)', display: 'inline-block' }} />
                  {update.latest ? `v${update.latest} available` : 'update available'}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Content */}
      <div style={{ flex: 1, overflowY: 'auto', background: 'var(--bg)', minWidth: 0 }}>
        {isMobile && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 'calc(var(--safe-top) + 8px) 12px 8px', borderBottom: '1px solid var(--border)', background: 'var(--surface)', position: 'sticky', top: 0, zIndex: 10 }}>
            <button onClick={() => setMobileNav(true)} title="Settings menu" aria-label="Open settings menu"
              style={{ width: 34, height: 34, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'none', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', color: 'var(--text2)', cursor: 'pointer', flexShrink: 0 }}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M2 4h12M2 8h12M2 12h12"/></svg>
            </button>
            <span style={{ fontSize: 'var(--fs-lg)', fontWeight: 600, color: 'var(--text)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{TABS.find(t => t.id === tab)?.label || 'Settings'}</span>
          </div>
        )}
        <div style={{ maxWidth: tab === 'analytics' ? 1100 : (tab === 'users' ? 1000 : 820), margin: '0 auto', padding: isMobile ? '18px 16px calc(24px + var(--safe-bottom))' : '40px 40px' }}>
          {isAuditor && (
            <div role="status" style={{ marginBottom: 20, padding: '10px 14px', borderRadius: 'var(--radius-sm)', background: 'var(--amber-bg)', color: 'var(--amber-t)', fontSize: 'var(--fs-md)', lineHeight: 1.5 }}>
              <strong>Read-only auditor access.</strong> You can inspect every setting here; changes are refused. Secrets are never shown.
            </div>
          )}
          {tab === 'setup'        && <TabSetup user={user} onNavigate={navigateTab} />}
          {tab === 'developer-api'&& <TabDeveloperAPI user={user} />}
          {tab === 'audit'        && <TabAudit user={user} />}
          {tab === 'transparency' && <TabTransparency />}
          {tab === 'reliability' && <TabReliability />}
          {tab === 'ai-provider'  && <TabAiProvider user={user} />}
          {tab === 'keys'         && <TabKeys user={user} />}
          {tab === 'auth'      && <TabAuth user={user} />}
          {tab === 'users'     && <TabUsers user={sessionUser} />}
          {tab === 'usage'     && <TabUsage user={user} />}
          {tab === 'memory'    && <TabMemory />}
          {tab === 'system-health' && <TabMonitor />}
          {tab === 'data-sources'  && <TabDataSources user={user} />}
          {tab === 'interfaces'    && <TabInterfaces />}
          {tab === 'account'       && <TabAccount user={user} />}
          {tab === 'customization' && <TabCustomization user={user} />}
          {tab === 'about'         && <TabAbout />}
          {tab === 'rca-workflows' && <TabRcaWorkflows user={user} />}
        {tab === 'analytics' && <TabAnalytics />}
        {tab === 'metrics' && <TabMetrics />}
          {tab === 'notifications' && <TabIntegrations user={user} />}
          {tab === 'guardrails' && <TabGuardrails user={user} />}
          {tab === 'data-retention' && <TabDataRetention user={user} />}
          {tab === 'backup'         && <TabBackup />}
          {tab === 'support'        && <TabSupport user={user} />}
        </div>
      </div>
    </div>
  )
}
