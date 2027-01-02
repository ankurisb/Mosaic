'use client'
import { useState, useEffect, useCallback, useRef } from 'react'
import { PageTitle, PageSub, Btn, StatusDot, Spinner } from './ui'
import { safeJson } from '@/lib/fetch'

interface Svc { id: string; label: string; category: string; status: string; latencyMs: number | null; message?: string; url?: string; publicUrl?: string }
interface Data { services: Svc[]; summary: { healthy: number; degraded: number; down: number; total: number } }

interface LogEntry {
  time: string
  level: string
  service: string
  msg: string
  err?: string
  [key: string]: unknown
}

const CAT: Record<string, string> = { infrastructure: 'Infrastructure', database: 'Databases', api: 'External APIs', api_service: 'API Services' }

const LEVEL_COLOR: Record<string, string> = {
  info:  'var(--text3)',
  warn:  'var(--amber-t)',
  error: 'var(--red-t)',
  fatal: 'var(--red-t)',
  debug: 'var(--text4)',
  trace: 'var(--text4)',
}

interface BackupStatus {
  status: 'ok' | 'running' | 'error' | 'unknown'
  last_backup_at: string | null
  last_archive: string | null
  archive_size?: string
  total_archives?: number
  duration_seconds?: number
  error: string | null
  schedule_hours: number | null
}

export default function TabMonitor() {
  const [data,        setData]        = useState<Data | null>(null)
  const [loading,     setLoading]     = useState(true)
  const [last,        setLast]        = useState('')
  const [backup,      setBackup]      = useState<BackupStatus | null>(null)
  const [logs,        setLogs]        = useState<LogEntry[]>([])
  const [logsLoading, setLogsLoading] = useState(false)
  const [levelFilter, setLevelFilter] = useState('all')
  const [svcFilter,   setSvcFilter]   = useState('all')
  const [sinceFilter, setSinceFilter] = useState('1h')
  const [linesLimit,  setLinesLimit]  = useState('200')
  const [services,    setServices]    = useState<string[]>([])
  const [autoScroll,  setAutoScroll]  = useState(true)
  const [logNote,     setLogNote]     = useState('')
  const logEndRef = useRef<HTMLDivElement>(null)
  const logBoxRef = useRef<HTMLDivElement>(null)

  // Client-side browser-reachability of each tool's PUBLIC url. The server probe
  // only proves a tool is up internally; this probes from the viewer's browser to
  // catch "healthy server-side but the port isn't open to me" — the exact gap that
  // makes a tool 'won't open'. We use a no-cors fetch with a short timeout: a
  // resolved promise means the port answered (reachable); a thrown/timeout means
  // the browser could not reach it. Keyed by service id -> 'ok' | 'unreachable'.
  const [reach, setReach] = useState<Record<string, 'ok' | 'unreachable'>>({})
  const probeReachability = useCallback(async (services: Svc[]) => {
    const targets = services.filter(s => s.publicUrl)
    const out: Record<string, 'ok' | 'unreachable'> = {}
    await Promise.all(targets.map(async (s) => {
      try {
        const ctrl = new AbortController()
        const t = setTimeout(() => ctrl.abort(), 4000)
        // no-cors: we can't read the response, but a successful network round-trip
        // (vs a connection error) tells us the port is reachable from this browser.
        await fetch(s.publicUrl as string, { mode: 'no-cors', signal: ctrl.signal, cache: 'no-store' })
        clearTimeout(t)
        out[s.id] = 'ok'
      } catch {
        out[s.id] = 'unreachable'
      }
    }))
    setReach(out)
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [monRes, bakRes] = await Promise.all([
        fetch('/api/monitor'),
        fetch('/api/backup'),
      ])
      if (monRes.ok) {
        const d = await monRes.json() as Data
        setData(d); setLast(new Date().toLocaleTimeString())
        probeReachability(d.services)
      }
      if (bakRes.ok) { setBackup(await bakRes.json()) }
    }
    finally { setLoading(false) }
  }, [probeReachability])

  const loadLogs = useCallback(async () => {
    setLogsLoading(true)
    try {
      const params = new URLSearchParams({ lines: linesLimit, level: levelFilter, service: svcFilter, since: sinceFilter })
      const r = await fetch(`/api/logs?${params}`)
      const { data: d } = await safeJson<{ entries?: unknown[]; services?: string[]; note?: string }>(r)
      if (d) {
        setLogs(d.entries as typeof logs || [])
        setServices(d.services || [])
        setLogNote(d.note || '')
      }
    } finally { setLogsLoading(false) }
  }, [levelFilter, svcFilter, sinceFilter, linesLimit])

  useEffect(() => { load() }, [load])
  useEffect(() => { loadLogs() }, [loadLogs])

  // Auto-scroll to bottom when new logs arrive
  useEffect(() => {
    if (autoScroll && logEndRef.current) {
      logEndRef.current.scrollIntoView({ behavior: 'smooth' })
    }
  }, [logs, autoScroll])

  // Detect manual scroll up to pause auto-scroll
  function handleLogScroll() {
    const box = logBoxRef.current
    if (!box) return
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40
    setAutoScroll(atBottom)
  }

  function formatTime(iso: string) {
    try { return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) }
    catch { return iso }
  }

  const byCat = data ? data.services.reduce((a, s) => { if (!a[s.category]) a[s.category] = []; a[s.category].push(s); return a }, {} as Record<string, Svc[]>) : {}

  const sel: React.CSSProperties = {
    background: 'var(--bg)', border: '1px solid var(--border2)', borderRadius: 'var(--radius-sm)',
    padding: '4px 8px', fontSize: 'var(--fs-sm)', color: 'var(--text)', fontFamily: 'inherit', cursor: 'pointer',
  }

  return (
    <div className="fade-in">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
        <PageTitle>Monitoring</PageTitle>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {loading && <Spinner />}
          {last && <span style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)' }}>checked {last}</span>}
          <Btn size="sm" onClick={load}>Refresh</Btn>
        </div>
      </div>
      <PageSub>Live health status of all connected services.</PageSub>

      {/* Watchdog link — works even when Mosaic is down */}
      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginBottom: 20, padding: '8px 12px', background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }}>
        <svg width="13" height="13" viewBox="0 0 13 13" fill="none" stroke="var(--text3)" strokeWidth="1.4"><circle cx="6.5" cy="6.5" r="5.5"/><path d="M4 6.5l1.5 1.5L9 5"/></svg>
        <span style={{ fontSize: 'var(--fs-sm)', color: 'var(--text2)' }}>If Mosaic won't load, open the</span>
        {/* Point at the CURRENT host's watchdog port, not hardcoded localhost —
            on a remote/hosted box localhost would resolve to the viewer's own
            machine. The watchdog listens on :3099 of the box; works as long as
            that port is reachable (open it in the host firewall/SG for remote use). */}
        <a href={`//${typeof window !== 'undefined' ? window.location.hostname : 'localhost'}:3099`} target="_blank" rel="noopener noreferrer" style={{ fontSize: 'var(--fs-sm)', color: 'var(--blue-t)', fontWeight: 500 }}>System Watchdog</a>
        <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--text3)' }}>— works independently on port 3099</span>
      </div>
      {data && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 12, marginBottom: 24 }}>
          {[
            { label: 'Healthy',  value: data.summary.healthy,  color: 'var(--green-t)' },
            { label: 'Degraded', value: data.summary.degraded, color: 'var(--amber-t)' },
            { label: 'Down',     value: data.summary.down,     color: 'var(--red-t)' },
            { label: 'Total',    value: data.summary.total,    color: 'var(--text)' },
          ].map(c => (
            <div key={c.label} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', boxShadow: 'var(--shadow)', padding: '16px 18px' }}>
              <div style={{ fontSize: 'var(--fs-3xl)', fontWeight: 600, color: c.color, lineHeight: 1 }}>{c.value}</div>
              <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 4 }}>{c.label}</div>
            </div>
          ))}
        </div>
      )}

      {/* Service rows */}
      {loading && !data ? (
        <div style={{ display: 'flex', justifyContent: 'center', padding: 60 }}><Spinner size={24} /></div>
      ) : (
        Object.entries(CAT).map(([cat, label]) => {
          const svcs = byCat[cat] || []; if (!svcs.length) return null
          return (
            <div key={cat} style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 'var(--fs-xs)', fontWeight: 600, color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: '.08em', marginBottom: 8 }}>{label}</div>
              <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', boxShadow: 'var(--shadow)', overflow: 'hidden' }}>
                {svcs.map((s, i) => (
                  <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '13px 18px', borderBottom: i < svcs.length - 1 ? '1px solid var(--border)' : 'none' }}>
                    <StatusDot status={s.status} />
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: 'var(--fs-md)', fontWeight: 500, color: 'var(--text)', display: 'flex', alignItems: 'center', gap: 6 }}>
                        {s.label}
                        {(s.publicUrl || s.url) && (
                          // Prefer the browser-reachable publicUrl (e.g. the real
                          // hostname:8445 for Superset) over the server-internal url
                          // (superset:8088) which a browser can't open.
                          <a href={s.publicUrl || s.url} target="_blank" rel="noopener noreferrer"
                            style={{ fontSize: 'var(--fs-xs)', color: 'var(--text3)', textDecoration: 'none', opacity: .7, lineHeight: 1 }}
                            title={`Open ${s.label}`}>↗</a>
                        )}
                      </div>
                      {s.message && <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text3)', marginTop: 1 }}>{s.message}</div>}
                      {reach[s.id] === 'unreachable' && (
                        // Healthy on the server, but THIS browser can't reach the
                        // public port — the tool will fail to open for users here.
                        <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--amber-t)', marginTop: 2, display: 'flex', alignItems: 'center', gap: 4 }}>
                          <span>⚠</span>
                          <span>Running, but not reachable from your browser — open inbound port {(s.publicUrl || '').match(/:(\d+)/)?.[1] || '?'} on the server.</span>
                        </div>
                      )}
                    </div>
                    <span style={{ fontSize: 'var(--fs-sm)', fontWeight: 500, color: s.status === 'healthy' ? 'var(--green-t)' : s.status === 'degraded' ? 'var(--amber-t)' : 'var(--red-t)' }}>{s.status}</span>
                    <div style={{ textAlign: 'right', minWidth: 54 }}>
                      <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text2)' }}>{s.latencyMs != null ? `${s.latencyMs}ms` : '--'}</div>
                    </div>
                    <div style={{ width: 64, height: 4, background: 'var(--bg3)', borderRadius: 99, overflow: 'hidden', flexShrink: 0 }}>
                      {s.latencyMs != null && <div style={{ height: '100%', borderRadius: 99, width: `${Math.min(100, s.latencyMs / 10)}%`, background: s.latencyMs > 500 ? 'var(--red)' : s.latencyMs > 200 ? 'var(--amber)' : 'var(--green)', transition: 'width .3s' }} />}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )
        })
      )}

      {/* ── Backup status ────────────────────────────────────────────── */}
      <div style={{ marginBottom: 24 }}>
        <div style={{ fontSize: 'var(--fs-xs)', fontWeight: 600, color: 'var(--text3)', textTransform: 'uppercase' as const, letterSpacing: '.08em', marginBottom: 8 }}>Backup</div>
        <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '13px 18px' }}>
            <StatusDot status={!backup ? 'healthy' : backup.status === 'ok' ? 'healthy' : backup.status === 'running' ? 'degraded' : backup.status === 'unknown' ? 'degraded' : 'down'} />
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 'var(--fs-md)', fontWeight: 500, color: 'var(--text)' }}>Automated backup</div>
              <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text3)', marginTop: 1 }}>
                {!backup ? 'Loading...'
                  : backup.status === 'ok' && backup.last_backup_at
                    ? `Last backup: ${new Date(backup.last_backup_at).toLocaleString()} · ${backup.last_archive} (${backup.archive_size ?? '?'}) · ${backup.total_archives ?? 0} archive(s) stored`
                    : backup.status === 'running' ? 'Backup in progress...'
                    : backup.status === 'unknown' ? 'Backup sidecar not running — run docker compose up -d to start it'
                    : backup.error ?? 'Unknown error'}
              </div>
            </div>
            <span style={{ fontSize: 'var(--fs-sm)', fontWeight: 500, color: !backup || backup.status === 'ok' ? 'var(--green-t)' : backup.status === 'running' ? 'var(--amber-t)' : 'var(--red-t)' }}>
              {!backup ? '—' : backup.status === 'ok' ? 'ok' : backup.status === 'running' ? 'running' : backup.status === 'unknown' ? 'not configured' : 'error'}
            </span>
            <div style={{ textAlign: 'right' as const, minWidth: 80, fontSize: 'var(--fs-xs)', color: 'var(--text3)' }}>
              {backup?.schedule_hours ? `every ${backup.schedule_hours}h` : '—'}
            </div>
          </div>
        </div>
      </div>

      {/* ── Server Logs ─────────────────────────────────────────────── */}
      <div style={{ marginTop: 32, marginBottom: 8 }}>
        {/* Header row */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
          <div style={{ fontSize: 'var(--fs-xs)', fontWeight: 600, color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: '.08em' }}>
            Server logs {logs.length > 0 && <span style={{ fontWeight: 400, textTransform: 'none', marginLeft: 4 }}>({logs.length} entries)</span>}
          </div>
          <Btn size="sm" onClick={loadLogs}>Refresh</Btn>
        </div>
        {/* Controls row */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
          <select value={sinceFilter} onChange={e => setSinceFilter(e.target.value)} style={sel}>
            <option value="15m">Last 15 min</option>
            <option value="1h">Last 1 hour</option>
            <option value="6h">Last 6 hours</option>
            <option value="24h">Last 24 hours</option>
            <option value="all">All time</option>
          </select>
          <select value={linesLimit} onChange={e => setLinesLimit(e.target.value)} style={sel}>
            <option value="100">100 lines</option>
            <option value="200">200 lines</option>
            <option value="500">500 lines</option>
          </select>
          <select value={levelFilter} onChange={e => setLevelFilter(e.target.value)} style={sel}>
            <option value="all">All levels</option>
            <option value="warn">Warn +</option>
            <option value="error">Errors only</option>
          </select>
          {services.length > 0 && (
            <select value={svcFilter} onChange={e => setSvcFilter(e.target.value)} style={sel}>
              <option value="all">All services</option>
              {services.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          )}
        </div>
      </div>

      <div
        ref={logBoxRef}
        onScroll={handleLogScroll}
        style={{
          background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 'var(--radius)',
          height: 360, overflowY: 'auto',
          padding: '10px 0',
        }}
      >
        {logsLoading && logs.length === 0 ? (
          <div style={{ display: 'flex', justifyContent: 'center', padding: 40 }}><Spinner size={16} /></div>
        ) : logNote ? (
          <div style={{ padding: '16px 16px', color: 'var(--text3)', fontSize: 'var(--fs-sm)', fontFamily: 'inherit' }}>{logNote}</div>
        ) : logs.length === 0 ? (
          <div style={{ padding: '16px 16px', color: 'var(--text3)', fontSize: 'var(--fs-sm)', fontFamily: 'inherit' }}>No log entries found.</div>
        ) : (
          logs.map((entry, i) => (
            <div
              key={i}
              style={{
                display: 'flex', alignItems: 'baseline', gap: 10, padding: '3px 14px',
                background: entry.level === 'error' || entry.level === 'fatal' ? 'rgba(220,38,38,.04)' :
                            entry.level === 'warn' ? 'rgba(217,119,6,.04)' : 'transparent',
              }}
            >
              <span style={{ color: 'var(--text4)', flexShrink: 0, minWidth: 54, fontSize: 'var(--fs-xs)', fontFamily: 'var(--font-mono)' }}>{formatTime(entry.time)}</span>
              <span style={{ color: LEVEL_COLOR[entry.level] || 'var(--text3)', flexShrink: 0, minWidth: 38, textTransform: 'uppercase', fontWeight: 600, fontSize: 'var(--fs-2xs)', fontFamily: 'var(--font-sans)' }}>{entry.level}</span>
              <span style={{ color: 'var(--text4)', flexShrink: 0, minWidth: 80, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'var(--fs-xs)', fontFamily: 'var(--font-sans)' }}>{entry.service}</span>
              <span style={{ color: 'var(--text)', flex: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 'var(--fs-sm)', fontFamily: 'var(--font-sans)' }}>
                {entry.msg}
                {entry.requestId && <span style={{ color: 'var(--text4)', marginLeft: 8, fontSize: 'var(--fs-2xs)', fontFamily: 'var(--font-mono)' }}>#{entry.requestId}</span>}
                {entry.err && <span style={{ color: 'var(--red-t)', marginLeft: 6, fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-xs)' }}>{String(entry.err)}</span>}
              </span>
            </div>
          ))
        )}
        <div ref={logEndRef} />
      </div>

      {/* Auto-scroll indicator */}
      {!autoScroll && (
        <div style={{ marginTop: 6, display: 'flex', justifyContent: 'flex-end' }}>
          <button
            onClick={() => { setAutoScroll(true); logEndRef.current?.scrollIntoView({ behavior: 'smooth' }) }}
            style={{ background: 'none', border: '1px solid var(--border2)', borderRadius: 'var(--radius-pill)', padding: '3px 10px', fontSize: 'var(--fs-xs)', color: 'var(--text3)', cursor: 'pointer', fontFamily: 'inherit' }}
          >
            Scroll to bottom
          </button>
        </div>
      )}
    </div>
  )
}
