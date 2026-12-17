'use client'
// components/NavMore.tsx
// Shared "More" toggle for the left nav: Chats / Agents / Dashboards stay visible;
// Digests, Query Builder, Rules and Assets sit behind "More". The open state is
// remembered per browser, and the section opens by itself while the user is on
// one of the tucked-away pages (so the active item is never hidden).

import { useEffect, useState } from 'react'

export const SECONDARY_NAV_PATHS = ['/reports', '/query-builder', '/rules', '/assets']
const KEY = 'mosaic.navMore'

export function useNavMore(pathname: string) {
  const onSecondary = SECONDARY_NAV_PATHS.some(p => pathname.startsWith(p))
  const [open, setOpen] = useState(false)
  useEffect(() => { try { setOpen(localStorage.getItem(KEY) === '1') } catch { /* private mode */ } }, [])
  const toggle = () => setOpen(o => { const n = !o; try { localStorage.setItem(KEY, n ? '1' : '0') } catch {} return n })
  return { open: open || onSecondary, forced: onSecondary, toggle }
}

export function NavMoreToggle({ open, forced, onToggle, compact }: { open: boolean; forced: boolean; onToggle: () => void; compact?: boolean }) {
  if (forced) return null // you're on one of these pages — keep them shown, no toggle needed
  return (
    <button onClick={onToggle} aria-expanded={open}
      style={{ width: '100%', padding: compact ? '11px 10px' : '6px 10px', background: 'none', border: '1px solid transparent', borderRadius: 'var(--radius-sm)', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 9, color: 'var(--nav-muted)', fontSize: compact ? 14 : 12, fontFamily: 'inherit', textAlign: 'left' }}
      onMouseEnter={e => (e.currentTarget.style.background = 'var(--nav-hover)')} onMouseLeave={e => (e.currentTarget.style.background = 'none')}>
      <span style={{ display: 'flex', width: 14, justifyContent: 'center', transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }}>
        <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 5.5L7 9l3.5-3.5"/></svg>
      </span>
      {open ? 'Less' : 'More'}
    </button>
  )
}
