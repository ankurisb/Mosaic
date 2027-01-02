'use client'
import { useState, useEffect } from 'react'
import { useRouter, usePathname } from 'next/navigation'
import { useNavMore, NavMoreToggle } from '@/components/NavMore'
import type { SessionUser } from '@/lib/auth'
import { UpdateModal } from '@/components/UpdateModal'
import SemanticCoverageBanner from '@/components/SemanticCoverageBanner'
import { useIsMobile } from '@/lib/useIsMobile'

interface Conv { id: string; title: string }

const SECTION_TITLES: Record<string, string> = { '/': 'Chats', '/chats': 'All chats', '/dashboards': 'Dashboards', '/assets': 'Asset Explorer', '/reports': 'Digests', '/query-builder': 'Query Builder', '/rules': 'Rules', '/agents': 'Agents', '/connectors': 'Connectors', '/settings': 'Settings' }

export default function AppShell({ user, children }: { user: SessionUser; children: React.ReactNode }) {
  const router   = useRouter()
  const pathname = usePathname()
  const navMore = useNavMore(pathname || '/')
  const isMobile = useIsMobile()
  const [mobileNav, setMobileNav] = useState(false)
  const [convs, setConvs] = useState<Conv[]>([])
  const [showUserMenu, setShowUserMenu] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  // Version + update status, shown consistently in the nav (not just Settings).
  const [deploy, setDeploy] = useState<{ edition?: string; currentVersion?: string; updateAvailable?: boolean; latestVersion?: string | null; latestReleaseUrl?: string | null; changelog?: { version: string; date: string; sections: Record<string, string[]> }[] }>({})
  const [showUpdate, setShowUpdate] = useState(false)

  useEffect(() => {
    fetch('/api/chats?sort=recent&limit=30')
      .then(r => r.json())
      .then(d => { if (Array.isArray(d.items)) setConvs(d.items) })
      .catch(() => {})
    fetch('/api/deployment').then(r => r.json()).then(setDeploy).catch(() => {})
  }, [])

  async function signOut() {
    await fetch('/api/auth/logout', { method: 'POST' })
    router.push('/login')
  }

  function navBtn(path: string, icon: React.ReactNode, label: string) {
    const active = path === '/' ? (pathname === '/' || pathname.startsWith('/chats')) : pathname.startsWith(path)
    const showCollapsed = collapsed && !isMobile
    return (
      <button onClick={() => { router.push(path); setMobileNav(false) }} title={showCollapsed ? label : undefined}
        style={{ width: '100%', padding: showCollapsed ? '8px 0' : (isMobile ? '11px 12px' : '8px 10px'), background: active ? 'var(--nav-active-bg)' : 'none', border: `1px solid ${active ? 'var(--nav-border)' : 'transparent'}`, borderRadius: 'var(--radius-sm)', cursor: 'pointer', fontSize: isMobile ? 15 : 12, color: active ? 'var(--nav-text-strong)' : 'var(--nav-text)', textAlign: 'left' as const, display: 'flex', alignItems: 'center', justifyContent: showCollapsed ? 'center' : 'flex-start', gap: isMobile ? 11 : 7, fontFamily: 'inherit', transition: 'background .12s', marginBottom: 2 }}
        onMouseEnter={e => { if (!active) e.currentTarget.style.background = 'var(--nav-hover)' }}
        onMouseLeave={e => { if (!active) e.currentTarget.style.background = 'none' }}>
        {icon}{!showCollapsed && label}
      </button>
    )
  }

  const isChat = pathname === '/'

  return (
    <div className="app-vh-shell" style={{ display: 'flex', height: 'var(--app-vh, 100dvh)', overflow: 'hidden', background: 'var(--bg)', position: 'relative' }}>
      {showUpdate && <UpdateModal deploy={deploy} onClose={() => setShowUpdate(false)} />}
      {/* Mobile drawer backdrop */}
      {isMobile && mobileNav && <div onClick={() => setMobileNav(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 99 }} />}
      {/* Sidebar */}
      <div style={isMobile
        ? { position: 'fixed', top: 0, left: 0, bottom: 0, width: 'min(84vw, 320px)', zIndex: 100, transform: mobileNav ? 'translateX(0)' : 'translateX(-100%)', transition: 'transform .25s ease', display: 'flex', flexDirection: 'column', background: 'var(--nav-bg)', borderRight: '1px solid var(--nav-border)', boxShadow: mobileNav ? 'var(--shadow-lg)' : 'none', paddingTop: 'var(--safe-top)', overflow: 'hidden' }
        : { width: collapsed ? 56 : 240, flexShrink: 0, display: 'flex', flexDirection: 'column', background: 'var(--nav-bg)', borderRight: '1px solid var(--nav-border)', transition: 'width .2s ease', overflow: 'hidden' }}>
        {/* Logo — top padding clears the window edge / macOS title bar (Electron app). */}
        <div style={{ padding: '28px 16px 14px', borderBottom: '1px solid var(--nav-border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', minWidth: 0 }}>
          {!collapsed && <span style={{ fontFamily: 'var(--font-serif)', fontSize: 20, color: 'var(--nav-text-strong)', whiteSpace: 'nowrap' }}>Mosaic</span>}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: collapsed ? 'auto' : 0, marginRight: collapsed ? 'auto' : 0 }}>
            {!collapsed && (
              <button onClick={() => router.push('/')} title="New conversation"
                style={{ width: 28, height: 28, borderRadius: 'var(--radius-pill)', border: '1px solid var(--nav-border)', background: 'transparent', cursor: 'pointer', fontSize: 16, color: 'var(--nav-text)', display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1 }}>+</button>
            )}
            <button onClick={() => setCollapsed(s => !s)} title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              style={{ width: 28, height: 28, borderRadius: 'var(--radius-sm)', border: '1px solid var(--nav-border)', background: 'transparent', cursor: 'pointer', color: 'var(--nav-text)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" style={{ transform: collapsed ? 'scaleX(-1)' : 'none', transition: 'transform .2s' }}>
                <rect x="1" y="1" width="12" height="12" rx="2"/>
                <line x1="5" y1="1" x2="5" y2="13"/>
                <path d="M3 5l-1.5 2 1.5 2" strokeWidth="1.2"/>
              </svg>
            </button>
          </div>
        </div>
        {/* Nav */}
        <div style={{ padding: '6px 8px', borderBottom: '1px solid var(--nav-border)' }}>
          {navBtn('/',
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><path d="M12 1H2a1 1 0 00-1 1v7a1 1 0 001 1h1v3l3-3h6a1 1 0 001-1V2a1 1 0 00-1-1z"/></svg>,
            'Chats'
          )}
          {navBtn('/agents',
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><rect x="2.5" y="3" width="9" height="7" rx="1.5"/><path d="M5 1.5v1.5M9 1.5v1.5M1 5.5v2M13 5.5v2M5 12.5h4"/><circle cx="5.5" cy="6.3" r=".7" fill="currentColor" stroke="none"/><circle cx="8.5" cy="6.3" r=".7" fill="currentColor" stroke="none"/></svg>,
            'Agents'
          )}
          {navBtn('/dashboards',
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><rect x="1" y="7" width="4" height="6" rx="1"/><rect x="5.5" y="4" width="4" height="9" rx="1"/><rect x="10" y="1" width="3" height="12" rx="1"/></svg>,
            'Dashboards'
          )}
          {(navMore.open || (collapsed && !isMobile)) && <>
          {navBtn('/reports',
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><path d="M2 1h7l3 3v9a1 1 0 01-1 1H2a1 1 0 01-1-1V2a1 1 0 011-1z"/><path d="M9 1v3h3M4 6h6M4 8.5h6M4 11h4"/></svg>,
            'Digests'
          )}
          {navBtn('/query-builder',
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><rect x="1" y="2" width="12" height="10" rx="1.5"/><path d="M4 5.5l2 2-2 2M8 9.5h2.5"/></svg>,
            'Query Builder'
          )}
          {navBtn('/rules',
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><path d="M2 4h10M2 7h7M2 10h8"/><circle cx="12" cy="10" r="1.5" fill="currentColor" stroke="none"/></svg>,
            'Rules'
          )}
          {navBtn('/assets',
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><circle cx="7" cy="2.5" r="1.5"/><circle cx="2.5" cy="11" r="1.5"/><circle cx="11.5" cy="11" r="1.5"/><path d="M7 4v2.5M7 6.5L3.2 9.8M7 6.5l3.8 3.3"/></svg>,
            'Assets'
          )}
          </>}
          {!(collapsed && !isMobile) && <NavMoreToggle open={navMore.open} forced={navMore.forced} onToggle={navMore.toggle} compact={isMobile} />}
        </div>
        {/* Conversations */}
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px', opacity: isChat || pathname === '/chats' ? 1 : 0.5 }}>
          {!collapsed && convs.map(c => (
            <div key={c.id} onClick={() => { router.push(`/?conv=${c.id}`); setMobileNav(false) }}
              style={{ display: 'flex', alignItems: 'center', padding: isMobile ? '11px 10px' : '8px 10px', borderRadius: 'var(--radius-sm)', cursor: 'pointer', marginBottom: 2, transition: 'background .12s' }}
              onMouseEnter={e => (e.currentTarget.style.background = 'var(--nav-hover)')}
              onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}>
              <span style={{ fontSize: isMobile ? 14.5 : 12, color: 'var(--nav-text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{c.title}</span>
            </div>
          ))}
          {!collapsed && (
            <button onClick={() => { router.push('/chats'); setMobileNav(false) }}
              style={{ display: 'block', width: '100%', textAlign: 'left', padding: '7px 10px', marginTop: 2, background: pathname === '/chats' ? 'var(--nav-active-bg)' : 'none', border: 'none', color: 'var(--nav-muted)', fontSize: 11.5, cursor: 'pointer', fontFamily: 'inherit', borderRadius: 'var(--radius-sm)' }}>
              All chats →
            </button>
          )}
        </div>
        {/* User */}
        <div style={{ borderTop: '1px solid var(--nav-border)', padding: '10px 12px', display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{ position: 'relative', flex: 1 }}>
            <button onClick={() => setShowUserMenu(v => !v)}
              style={{ display: 'flex', alignItems: 'center', gap: 8, background: 'none', border: 'none', cursor: 'pointer', padding: '4px 0', width: '100%' }}>
              <div style={{ width: isMobile ? 34 : 28, height: isMobile ? 34 : 28, borderRadius: '50%', background: 'var(--nav-hover)', border: '1px solid var(--nav-border)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: isMobile ? 13 : 11, fontWeight: 600, color: 'var(--nav-text)', flexShrink: 0 }}>
                {user.name.slice(0,2).toUpperCase()}
              </div>
              <div style={{ textAlign: 'left', overflow: 'hidden', flex: 1 }}>
                <div style={{ fontSize: isMobile ? 15 : 12.5, fontWeight: 500, color: 'var(--nav-text-strong)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user.name}</div>
                <div style={{ fontSize: isMobile ? 13 : 11, color: 'var(--nav-muted)' }}>{user.role}</div>
                {deploy.updateAvailable ? (
                  <button onClick={e => { e.stopPropagation(); setShowUpdate(true) }}
                    title={`Version ${deploy.latestVersion} is available`}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 4, marginTop: 3, padding: '1px 8px', borderRadius: 'var(--radius-pill)', background: 'var(--blue-bg, #eff6ff)', border: '1px solid var(--blue-t)', color: 'var(--blue-t)', fontSize: isMobile ? 12 : 10.5, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', lineHeight: 1.6 }}>
                    <span style={{ width: 5, height: 5, borderRadius: '50%', background: 'var(--blue-t)', display: 'inline-block' }} />
                    Update to v{deploy.latestVersion}
                  </button>
                ) : (
                  <div style={{ fontSize: isMobile ? 13 : 11, color: 'var(--nav-muted)' }}>v{deploy.currentVersion || '—'}</div>
                )}
              </div>
            </button>
            {showUserMenu && (
              <>
                <div onClick={() => setShowUserMenu(false)} style={{ position: 'fixed', inset: 0, zIndex: 40 }} />
                <div style={{ position: 'absolute', bottom: 'calc(100% + 8px)', left: 0, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', boxShadow: 'var(--shadow-lg)', padding: 6, width: isMobile ? 240 : 210, zIndex: 50 }}>
                  <div style={{ padding: '8px 10px', fontSize: isMobile ? 15 : 13, borderBottom: '1px solid var(--border)', marginBottom: 4 }}>
                    <div style={{ fontWeight: 500, color: 'var(--text)', marginBottom: 1 }}>{user.name}</div>
                    <div style={{ fontSize: isMobile ? 13 : 11.5, color: 'var(--text3)' }}>{user.email}</div>
                  </div>
                  {[
                    { label: 'Settings', action: () => { setShowUserMenu(false); router.push('/settings') } },
                    { label: 'Sign out',  action: () => { setShowUserMenu(false); signOut() } },
                  ].map(item => (
                    <button key={item.label} onClick={item.action}
                      style={{ width: '100%', padding: isMobile ? '11px 10px' : '8px 10px', background: 'none', border: 'none', fontSize: isMobile ? 15 : 13, color: 'var(--text2)', cursor: 'pointer', textAlign: 'left' as const, borderRadius: 'var(--radius-sm)', fontFamily: 'inherit' }}
                      onMouseEnter={e => (e.currentTarget.style.background = 'var(--bg3)')}
                      onMouseLeave={e => (e.currentTarget.style.background = 'none')}>
                      {item.label}
                    </button>
                  ))}
                  <div style={{ padding: '7px 10px', borderTop: '1px solid var(--border)', marginTop: 4, fontSize: isMobile ? 12.5 : 11, color: 'var(--text4)' }}>
                    Mosaic{deploy?.currentVersion ? ` v${deploy.currentVersion}` : ''} · ugx.ai
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
      {/* Main content */}
      <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        {isMobile && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 'calc(var(--safe-top) + 8px) 12px 8px', borderBottom: '1px solid var(--border)', background: 'var(--surface)', flexShrink: 0 }}>
            <button onClick={() => setMobileNav(true)} title="Menu" aria-label="Open menu"
              style={{ width: 34, height: 34, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'none', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', color: 'var(--text2)', cursor: 'pointer', flexShrink: 0 }}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M2 4h12M2 8h12M2 12h12"/></svg>
            </button>
            <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--text)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{SECTION_TITLES[pathname] || (pathname.startsWith('/settings') ? 'Settings' : 'Mosaic')}</span>
          </div>
        )}
        <SemanticCoverageBanner role={user.role} />
        {children}
      </div>
    </div>
  )
}
