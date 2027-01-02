'use client'
// components/AllChatsPage.tsx
// /chats — every chat the user has, built for ~10k chats: server-side full-text search
// (titles + message text, ranked, with a highlighted snippet), filters, sort, infinite
// scroll (keyset pages of 50), and bulk Move / Export / Delete. The sidebar only keeps
// a short recent list and links here.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import AppShell from '@/components/AppShell'
import PageHeader, { hbtnSecondary } from '@/components/PageHeader'
import { useIsMobile } from '@/lib/useIsMobile'
import type { SessionUser } from '@/lib/auth'

interface Row {
  id: string; title: string; folder_id: string | null; folder_name: string | null
  created_at: string; updated_at: string; message_count: number; has_chart: number; has_research: number
  snippet?: string
}
interface Folder { id: string; name: string; count?: number }
type Sort = 'relevance' | 'recent' | 'oldest' | 'az'

const fmtWhen = (s: string) => {
  const t = Date.parse(String(s).replace(' ', 'T') + (String(s).includes('Z') || String(s).includes('+') ? '' : 'Z'))
  if (isNaN(t)) return s
  const d = new Date(t), now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  return sameDay ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' })
}

/** Render "[[match]]" markers from the server as <mark>. */
function Snippet({ text }: { text: string }) {
  const parts = text.split(/(\[\[[\s\S]*?\]\])/g)
  return <>{parts.map((p, i) => p.startsWith('[[') && p.endsWith(']]')
    ? <mark key={i} style={{ background: 'var(--yellow-bg, var(--bg3))', color: 'var(--text)', padding: '0 1px', borderRadius: 2 }}>{p.slice(2, -2)}</mark>
    : <span key={i}>{p}</span>)}</>
}

export default function AllChatsPage({ user }: { user: SessionUser }) {
  const router = useRouter()
  const sp = useSearchParams()
  const isMobile = useIsMobile()
  const [q, setQ] = useState(sp.get('q') || '')
  const [debQ, setDebQ] = useState(q)
  const [folder, setFolder] = useState(sp.get('folder') || '')
  const [from, setFrom] = useState(''); const [to, setTo] = useState('')
  const [chart, setChart] = useState(false); const [research, setResearch] = useState(false)
  const [sort, setSort] = useState<Sort>((sp.get('q') ? 'relevance' : 'recent'))
  const [rows, setRows] = useState<Row[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [folders, setFolders] = useState<Folder[]>([])
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [moveOpen, setMoveOpen] = useState(false)
  const [notice, setNotice] = useState('')
  const reqId = useRef(0)
  const endRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => { const t = setTimeout(() => setDebQ(q.trim()), 250); return () => clearTimeout(t) }, [q])
  useEffect(() => { if (debQ && sort !== 'relevance' && sort === 'recent' && !sp.get('sort')) setSort('relevance'); if (!debQ && sort === 'relevance') setSort('recent') }, [debQ]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { fetch('/api/folders').then(r => r.json()).then(d => { if (Array.isArray(d.folders)) setFolders(d.folders) }).catch(() => {}) }, [])

  const params = useMemo(() => {
    const u = new URLSearchParams()
    if (debQ) u.set('q', debQ)
    if (folder) u.set('folder', folder)
    if (from) u.set('from', from)
    if (to) u.set('to', to)
    if (chart) u.set('chart', '1')
    if (research) u.set('research', '1')
    u.set('sort', sort)
    return u.toString()
  }, [debQ, folder, from, to, chart, research, sort])

  // First page whenever the query/filters change (stale responses are dropped).
  useEffect(() => {
    const id = ++reqId.current
    setLoading(true); setError(''); setSel(new Set())
    fetch(`/api/chats?${params}`).then(r => r.json()).then(d => {
      if (id !== reqId.current) return
      if (d.error) { setError(d.error); setRows([]); setCursor(null); return }
      setRows(d.items || []); setCursor(d.next_cursor || null)
    }).catch(() => { if (id === reqId.current) setError('Could not load chats') })
      .finally(() => { if (id === reqId.current) setLoading(false) })
  }, [params])

  const loadMore = useCallback(() => {
    if (!cursor || loading) return
    const id = reqId.current
    setLoading(true)
    fetch(`/api/chats?${params}&cursor=${encodeURIComponent(cursor)}`).then(r => r.json()).then(d => {
      if (id !== reqId.current) return
      setRows(prev => { const have = new Set(prev.map(r => r.id)); return [...prev, ...(d.items || []).filter((r: Row) => !have.has(r.id))] })
      setCursor(d.next_cursor || null)
    }).catch(() => {}).finally(() => { if (id === reqId.current) setLoading(false) })
  }, [cursor, loading, params])

  useEffect(() => {
    const el = endRef.current
    if (!el || !cursor) return
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) loadMore() }, { rootMargin: '400px' })
    io.observe(el); return () => io.disconnect()
  }, [cursor, loadMore])

  const allSelected = rows.length > 0 && rows.every(r => sel.has(r.id))
  const toggle = (id: string) => setSel(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })
  const toggleAll = () => setSel(allSelected ? new Set() : new Set(rows.map(r => r.id)))
  const filtersOn = !!(folder || from || to || chart || research)

  async function bulk(action: 'move' | 'delete' | 'export', extra: Record<string, unknown> = {}) {
    const ids = [...sel]; if (!ids.length) return
    setBusy(action); setNotice('')
    try {
      const res = await fetch('/api/chats/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ids, ...extra }) })
      if (action === 'export') {
        if (!res.ok) throw new Error('Export failed')
        const blob = await res.blob()
        const name = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'mosaic-chats.md'
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove()
        setTimeout(() => URL.revokeObjectURL(a.href), 4000)
        setNotice(`Exported ${ids.length > 500 ? 500 : ids.length} chat${ids.length === 1 ? '' : 's'}.`)
      } else {
        const d = await res.json()
        if (!res.ok) throw new Error(d.error || 'Failed')
        if (action === 'delete') { setRows(r => r.filter(x => !sel.has(x.id))); setNotice(`Deleted ${d.deleted} chat${d.deleted === 1 ? '' : 's'}.`) }
        if (action === 'move') {
          const fid = (extra.folder_id as string | null) || null
          const fname = fid ? folders.find(f => f.id === fid)?.name || null : null
          setRows(r => folder ? r.filter(x => !sel.has(x.id)) : r.map(x => sel.has(x.id) ? { ...x, folder_id: fid, folder_name: fname } : x))
          setNotice(`Moved ${d.moved} chat${d.moved === 1 ? '' : 's'} ${fname ? `to ${fname}` : 'out of folders'}.`)
          fetch('/api/folders').then(r => r.json()).then(d2 => { if (Array.isArray(d2.folders)) setFolders(d2.folders) }).catch(() => {})
        }
        setSel(new Set())
      }
    } catch (e) { setNotice(e instanceof Error ? e.message : 'Something went wrong') }
    finally { setBusy(''); setConfirmDelete(false); setMoveOpen(false) }
  }

  const ctl: React.CSSProperties = { height: 34, padding: '0 10px', background: 'var(--surface)', border: '1px solid var(--border2)', borderRadius: 'var(--radius-sm)', color: 'var(--text)', fontSize: 'var(--fs-lg)', fontFamily: 'inherit', flexShrink: 0 }
  const chip = (on: boolean): React.CSSProperties => ({ ...ctl, cursor: 'pointer', background: on ? 'var(--accent-bg)' : 'var(--surface)', color: on ? 'var(--accent-fg)' : 'var(--text2)', borderColor: on ? 'var(--accent-bg)' : 'var(--border2)', fontWeight: on ? 600 : 500 })
  const open = (id: string) => router.push(`/?conv=${encodeURIComponent(id)}`)

  return (
    <AppShell user={user}>
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: 'var(--bg)' }}>
        {!isMobile && <PageHeader title="All chats" subtitle="Search every conversation by title or what was said, filter, and act on many at once." />}

        {/* Search + filters */}
        <div style={{ padding: isMobile ? '12px 16px' : '14px 24px', borderBottom: '1px solid var(--border)', background: 'var(--surface)', display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <div style={{ position: 'relative', flex: '1 1 260px', minWidth: 0 }}>
            <svg width="14" height="14" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text4)' }}><circle cx="5" cy="5" r="3.5"/><path d="M8 8l2.5 2.5"/></svg>
            <input autoFocus={!isMobile} value={q} onChange={e => setQ(e.target.value)} placeholder="Search titles and messages…" aria-label="Search chats"
              style={{ ...ctl, width: '100%', paddingLeft: 30, boxSizing: 'border-box', background: 'var(--bg)' }} />
          </div>
          <div className="ac-filters" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: isMobile ? 'nowrap' : 'wrap', overflowX: isMobile ? 'auto' : 'visible', width: isMobile ? '100%' : 'auto', paddingBottom: isMobile ? 2 : 0, WebkitOverflowScrolling: 'touch' }}>
          <select value={folder} onChange={e => setFolder(e.target.value)} aria-label="Folder" style={{ ...ctl, cursor: 'pointer' }}>
            <option value="">All folders</option>
            <option value="none">Not in a folder</option>
            {folders.map(f => <option key={f.id} value={f.id}>{f.name}{f.count != null ? ` (${f.count})` : ''}</option>)}
          </select>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <input type="date" value={from} onChange={e => setFrom(e.target.value)} aria-label="From date" style={{ ...ctl, padding: '0 6px' }} />
            <span style={{ color: 'var(--text4)', fontSize: 'var(--fs-sm)' }}>–</span>
            <input type="date" value={to} onChange={e => setTo(e.target.value)} aria-label="To date" style={{ ...ctl, padding: '0 6px' }} />
          </div>
          <button onClick={() => setChart(v => !v)} aria-pressed={chart} style={chip(chart)}>Has charts</button>
          <button onClick={() => setResearch(v => !v)} aria-pressed={research} style={chip(research)}>Deep Research</button>
          <select value={sort} onChange={e => setSort(e.target.value as Sort)} aria-label="Sort" style={{ ...ctl, cursor: 'pointer' }}>
            {debQ && <option value="relevance">Best match</option>}
            <option value="recent">Most recent</option>
            <option value="oldest">Oldest</option>
            <option value="az">Title A–Z</option>
          </select>
          {filtersOn && <button onClick={() => { setFolder(''); setFrom(''); setTo(''); setChart(false); setResearch(false) }} style={{ ...ctl, cursor: 'pointer', border: 'none', background: 'none', color: 'var(--text3)' }}>Clear filters</button>}
          </div>
        </div>

        {/* Bulk bar */}
        {sel.size > 0 && (
          <div style={{ padding: isMobile ? '8px 16px' : '8px 24px', borderBottom: '1px solid var(--border)', background: 'var(--bg3)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', position: 'relative' }}>
            <span style={{ fontSize: 'var(--fs-md)', fontWeight: 600, color: 'var(--text)' }}>{sel.size} selected</span>
            <div style={{ position: 'relative' }}>
              <button disabled={!!busy} onClick={() => setMoveOpen(o => !o)} style={hbtnSecondary}>Move to…</button>
              {moveOpen && (
                <>
                  <div onClick={() => setMoveOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 40 }} />
                  <div role="menu" style={{ position: 'absolute', top: 'calc(100% + 4px)', left: 0, zIndex: 41, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', boxShadow: 'var(--shadow-lg)', padding: 4, minWidth: 200, maxHeight: 300, overflowY: 'auto' }}>
                    {folders.map(f => <button key={f.id} onClick={() => bulk('move', { folder_id: f.id })} style={menuItem}>{f.name}</button>)}
                    {folders.length > 0 && <div style={{ borderTop: '1px solid var(--border)', margin: '4px 0' }} />}
                    <button onClick={() => bulk('move', { folder_id: null })} style={menuItem}>Remove from folder</button>
                  </div>
                </>
              )}
            </div>
            <button disabled={!!busy} onClick={() => bulk('export', { format: 'md' })} style={hbtnSecondary}>{busy === 'export' ? 'Exporting…' : 'Export'}</button>
            {!confirmDelete
              ? <button disabled={!!busy} onClick={() => setConfirmDelete(true)} style={{ ...hbtnSecondary, color: 'var(--red)' }}>Delete</button>
              : <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--fs-md)', color: 'var(--text)' }}>
                  Delete {sel.size} chat{sel.size === 1 ? '' : 's'} and their files? This can't be undone.
                  <button disabled={!!busy} onClick={() => bulk('delete')} style={{ ...hbtnSecondary, background: 'var(--red)', color: 'var(--accent-fg)', borderColor: 'var(--red)' }}>{busy === 'delete' ? 'Deleting…' : 'Delete'}</button>
                  <button onClick={() => setConfirmDelete(false)} style={hbtnSecondary}>Cancel</button>
                </span>}
            <button onClick={() => setSel(new Set())} style={{ ...hbtnSecondary, border: 'none', background: 'none', color: 'var(--text3)' }}>Clear</button>
          </div>
        )}
        {notice && <div role="status" style={{ padding: isMobile ? '8px 16px' : '8px 24px', fontSize: 'var(--fs-sm)', color: 'var(--text2)', borderBottom: '1px solid var(--border)' }}>{notice}</div>}

        {/* List */}
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
          {!isMobile && rows.length > 0 && (
            <div style={{ display: 'grid', gridTemplateColumns: '36px minmax(0,1fr) 160px 110px 80px', gap: 8, padding: '8px 24px', fontSize: 'var(--fs-xs)', textTransform: 'uppercase', letterSpacing: '.05em', color: 'var(--text4)', borderBottom: '1px solid var(--border)', position: 'sticky', top: 0, background: 'var(--bg)', zIndex: 1 }}>
              <input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="Select all loaded chats" />
              <span>Chat</span><span>Folder</span><span>Last activity</span><span style={{ textAlign: 'right' }}>Messages</span>
            </div>
          )}
          {rows.map(r => (
            <div key={r.id} style={{ display: isMobile ? 'flex' : 'grid', gridTemplateColumns: '36px minmax(0,1fr) 160px 110px 80px', gap: isMobile ? 10 : 8, alignItems: isMobile ? 'flex-start' : 'center', padding: isMobile ? '12px 16px' : '10px 24px', borderBottom: '1px solid var(--border)', background: sel.has(r.id) ? 'var(--bg3)' : 'transparent' }}>
              <input type="checkbox" checked={sel.has(r.id)} onChange={() => toggle(r.id)} aria-label={`Select ${r.title}`} style={{ marginTop: isMobile ? 3 : 0, width: 16, height: 16 }} />
              <button onClick={() => open(r.id)} style={{ minWidth: 0, flex: 1, textAlign: 'left', background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', color: 'inherit' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <span style={{ fontSize: 'var(--fs-lg)', fontWeight: 600, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.title}</span>
                  {!!r.has_chart && <span title="Has charts" style={tag}>chart</span>}
                  {!!r.has_research && <span title="Deep Research" style={tag}>research</span>}
                </div>
                {r.snippet && <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 3, lineHeight: 1.45, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}><Snippet text={r.snippet} /></div>}
                {isMobile && <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text4)', marginTop: 4 }}>{fmtWhen(r.updated_at)} · {r.message_count} msg{r.message_count === 1 ? '' : 's'}{r.folder_name ? ` · ${r.folder_name}` : ''}</div>}
              </button>
              {!isMobile && <>
                <span style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.folder_name || '—'}</span>
                <span style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)' }}>{fmtWhen(r.updated_at)}</span>
                <span style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', textAlign: 'right' }}>{r.message_count}</span>
              </>}
            </div>
          ))}
          {!loading && !error && rows.length === 0 && (
            <div style={{ padding: 40, textAlign: 'center', color: 'var(--text3)', fontSize: 'var(--fs-lg)' }}>
              {debQ ? <>No chats match “{debQ}”{filtersOn ? ' with these filters' : ''}.</> : filtersOn ? 'No chats match these filters.' : 'No chats yet.'}
            </div>
          )}
          {error && <div style={{ padding: 24, color: 'var(--red)', fontSize: 'var(--fs-md)' }}>{error}</div>}
          <div ref={endRef} style={{ padding: 16, textAlign: 'center', fontSize: 'var(--fs-sm)', color: 'var(--text4)' }}>
            {loading ? 'Loading…' : cursor ? <button onClick={loadMore} style={hbtnSecondary}>Load more</button> : rows.length > 0 ? `${rows.length} chat${rows.length === 1 ? '' : 's'}` : ''}
          </div>
        </div>
      </div>
    </AppShell>
  )
}

const menuItem: React.CSSProperties = { display: 'block', width: '100%', textAlign: 'left', padding: '7px 10px', background: 'none', border: 'none', fontSize: 'var(--fs-md)', color: 'var(--text2)', cursor: 'pointer', borderRadius: 'var(--radius-sm)', fontFamily: 'inherit' }
const tag: React.CSSProperties = { fontSize: 'var(--fs-2xs)', fontWeight: 600, padding: '1px 6px', borderRadius: 'var(--radius-pill)', background: 'var(--bg3)', color: 'var(--text3)', flexShrink: 0, textTransform: 'uppercase', letterSpacing: '.04em' }
