'use client'

import { useState, useEffect, useCallback } from 'react'

// Chart types the create-dashboard engine supports (must match VizType).
const VIZ_TYPES: { value: string; label: string; needsDim: boolean }[] = [
  { value: 'bar',   label: 'Bar',   needsDim: true },
  { value: 'line',  label: 'Line',  needsDim: true },
  { value: 'donut', label: 'Donut', needsDim: true },
  { value: 'table', label: 'Table', needsDim: false },
  { value: 'kpi',   label: 'KPI (single number)', needsDim: false },
  { value: 'gauge', label: 'Gauge', needsDim: false },
]

/**
 * Build a Superset dashboard from the query the user just ran. Live-validates the
 * chart spec against the real result columns (via /api/superset/validate-dashboard)
 * as the user picks fields, so errors like "dimension and value are the same" or
 * "value column isn't numeric" show HERE, before anything is pushed to Superset.
 */
export function BuildDashboardPanel({ connectionLabel, sql, columns, onClose, onBuilt }: {
  connectionLabel: string
  sql: string
  columns: string[]
  onClose: () => void
  onBuilt: (msg: string) => void
}) {
  const [mode, setMode]     = useState<'new' | 'existing'>('new')
  const [title, setTitle]   = useState('')
  const [targetId, setTargetId] = useState<number | ''>('')  // Superset dashboard id to add to
  const [existing, setExisting] = useState<{ supersetId: number; name: string }[]>([])
  const [vizType, setViz]   = useState('bar')
  const [dimension, setDim] = useState(columns[0] || '')
  const [value, setValue]   = useState(columns[1] || columns[0] || '')
  const [tableCols, setTableCols] = useState<string[]>(columns)

  const [validation, setValidation] = useState<{ valid: boolean; errors: string[]; warnings: string[] } | null>(null)
  const [validating, setValidating] = useState(false)
  const [building, setBuilding]     = useState(false)
  const [buildError, setBuildError] = useState('')

  const viz = VIZ_TYPES.find(v => v.value === vizType)!

  // Load the user's existing query-built dashboards (to offer "add to existing").
  useEffect(() => {
    fetch('/api/dashboards').then(r => r.ok ? r.json() : { dashboards: [] }).then(d => {
      const rows = (d.dashboards || [])
        .filter((x: { source_kind?: string; superset_dashboard_id?: number }) => x.source_kind === 'superset_query' && x.superset_dashboard_id != null)
        .map((x: { superset_dashboard_id: number; name: string }) => ({ supersetId: x.superset_dashboard_id, name: x.name }))
      setExisting(rows)
    }).catch(() => {})
  }, [])

  const chartSpec = useCallback(() => {
    if (vizType === 'table') return { vizType, columns: tableCols }
    if (vizType === 'kpi' || vizType === 'gauge') return { vizType, value }
    return { vizType, dimension, value }
  }, [vizType, dimension, value, tableCols])

  // Live validation, debounced, whenever the spec changes.
  useEffect(() => {
    let cancelled = false
    const t = setTimeout(async () => {
      setValidating(true)
      try {
        const res = await fetch('/api/superset/validate-dashboard', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ connectionLabel, sql, chart: chartSpec() }),
        })
        const data = await res.json()
        if (!cancelled) setValidation({ valid: !!data.valid, errors: data.errors || [], warnings: data.warnings || [] })
      } catch {
        if (!cancelled) setValidation(null)
      } finally {
        if (!cancelled) setValidating(false)
      }
    }, 350)
    return () => { cancelled = true; clearTimeout(t) }
  }, [connectionLabel, sql, chartSpec])

  async function build() {
    const addingToExisting = mode === 'existing'
    if (addingToExisting ? !targetId : !title.trim()) return
    if (!validation?.valid) return
    setBuilding(true); setBuildError('')
    try {
      const payload: Record<string, unknown> = { connectionLabel, sql, chartName: (title.trim() || 'Chart'), chart: chartSpec() }
      if (addingToExisting) { payload.targetDashboardId = targetId }
      else { payload.dashboardTitle = title.trim() }
      const res = await fetch('/api/superset/create-dashboard', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await res.json()
      if (!res.ok || !data.ok) {
        setBuildError(data.error || `Build failed (HTTP ${res.status})`)
        return
      }
      onBuilt(addingToExisting
        ? `Chart added to "${existing.find(e => e.supersetId === targetId)?.name || 'dashboard'}".`
        : `Dashboard "${title.trim()}" built in Superset.`)
      onClose()
    } catch (e) {
      setBuildError(e instanceof Error ? e.message : 'Build failed')
    } finally {
      setBuilding(false)
    }
  }

  const canBuild = !!validation?.valid && (mode === 'existing' ? !!targetId : !!title.trim()) && !building

  const field = (label: string, node: React.ReactNode) => (
    <div style={{ marginBottom: 12 }}>
      <div style={{ fontSize: 'var(--fs-xs)', fontWeight: 500, color: 'var(--text2)', marginBottom: 5 }}>{label}</div>
      {node}
    </div>
  )
  const selStyle: React.CSSProperties = { width: '100%', background: 'var(--bg)', border: '1px solid var(--border2)', borderRadius: 'var(--radius-sm)', padding: '7px 10px', fontSize: 'var(--fs-md)', color: 'var(--text)', fontFamily: 'inherit', outline: 'none' }

  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 24 }}>
      <div onClick={e => e.stopPropagation()} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', boxShadow: 'var(--shadow-md)', width: 'min(480px, 100%)', maxHeight: '86vh', overflow: 'auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 20px', borderBottom: '1px solid var(--border)' }}>
          <div style={{ fontSize: 'var(--fs-lg)', fontWeight: 600, color: 'var(--text)', fontFamily: 'var(--font-serif)' }}>Build dashboard</div>
          <button onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text3)', fontSize: 'var(--fs-2xl)', lineHeight: 1, padding: 4 }}>&times;</button>
        </div>

        <div style={{ padding: 20 }}>
          <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginBottom: 16, lineHeight: 1.6 }}>
            Builds a Superset dashboard from this query on <b style={{ color: 'var(--text2)' }}>{connectionLabel}</b>. The result columns are: {columns.join(', ')}.
          </div>

          {/* New dashboard vs add to an existing one (multi-chart). Only offer the
              toggle when there IS an existing query-built dashboard to add to. */}
          {existing.length > 0 && (
            <div style={{ display: 'flex', gap: 6, marginBottom: 14, background: 'var(--bg3)', borderRadius: 'var(--radius-sm)', padding: 3 }}>
              {(['new', 'existing'] as const).map(m => (
                <button key={m} onClick={() => setMode(m)}
                  style={{ flex: 1, padding: '6px 0', borderRadius: 'var(--radius-sm)', border: 'none', background: mode === m ? 'var(--surface)' : 'transparent', color: mode === m ? 'var(--text)' : 'var(--text3)', fontSize: 'var(--fs-sm)', fontWeight: mode === m ? 600 : 500, cursor: 'pointer', fontFamily: 'inherit', boxShadow: mode === m ? 'var(--shadow)' : 'none' }}>
                  {m === 'new' ? 'New dashboard' : 'Add to existing'}
                </button>
              ))}
            </div>
          )}

          {mode === 'existing' ? (
            field('Add this chart to', (
              <select value={targetId} onChange={e => setTargetId(e.target.value ? Number(e.target.value) : '')} style={selStyle}>
                <option value="">Select a dashboard…</option>
                {existing.map(d => <option key={d.supersetId} value={d.supersetId}>{d.name}</option>)}
              </select>
            ))
          ) : (
            field('Dashboard title', (
              <input value={title} onChange={e => setTitle(e.target.value)} placeholder="e.g. Avg temperature by machine" style={selStyle} />
            ))
          )}

          {/* When adding to an existing dashboard, still let the user name this chart. */}
          {mode === 'existing' && field('Chart name', (
            <input value={title} onChange={e => setTitle(e.target.value)} placeholder="e.g. Peak temperature" style={selStyle} />
          ))}

          {field('Chart type', (
            <select value={vizType} onChange={e => setViz(e.target.value)} style={selStyle}>
              {VIZ_TYPES.map(v => <option key={v.value} value={v.value}>{v.label}</option>)}
            </select>
          ))}

          {vizType === 'table' ? (
            field('Columns to show', (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {columns.map(c => {
                  const on = tableCols.includes(c)
                  return (
                    <button key={c} onClick={() => setTableCols(on ? tableCols.filter(x => x !== c) : [...tableCols, c])}
                      style={{ fontSize: 'var(--fs-sm)', padding: '4px 10px', borderRadius: 'var(--radius-pill)', border: '1px solid var(--border2)', background: on ? 'var(--bg3)' : 'var(--bg)', color: on ? 'var(--text)' : 'var(--text3)', cursor: 'pointer', fontFamily: 'inherit' }}>{c}</button>
                  )
                })}
              </div>
            ))
          ) : (
            <>
              {viz.needsDim && field('Category (x-axis)', (
                <select value={dimension} onChange={e => setDim(e.target.value)} style={selStyle}>
                  {columns.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              ))}
              {field(viz.needsDim ? 'Value (numeric)' : 'Value', (
                <select value={value} onChange={e => setValue(e.target.value)} style={selStyle}>
                  {columns.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              ))}
            </>
          )}

          {/* Live validation feedback */}
          <div style={{ minHeight: 20, marginTop: 4 }}>
            {validating && <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text3)' }}>Checking…</div>}
            {!validating && validation && validation.errors.map((e, i) => (
              <div key={'e' + i} style={{ fontSize: 'var(--fs-xs)', color: 'var(--red-t)', display: 'flex', gap: 6, alignItems: 'flex-start', marginTop: 3 }}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" style={{ flexShrink: 0, marginTop: 1 }}><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
                {e}
              </div>
            ))}
            {!validating && validation && validation.warnings.map((w, i) => (
              <div key={'w' + i} style={{ fontSize: 'var(--fs-xs)', color: 'var(--amber)', display: 'flex', gap: 6, alignItems: 'flex-start', marginTop: 3 }}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" style={{ flexShrink: 0, marginTop: 1 }}><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
                {w}
              </div>
            ))}
            {!validating && validation?.valid && validation.errors.length === 0 && (
              <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--green-t)', display: 'flex', gap: 6, alignItems: 'center', marginTop: 3 }}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"><polyline points="20 6 9 17 4 12"/></svg>
                Ready to build
              </div>
            )}
          </div>

          {buildError && <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--red-t)', background: 'var(--red-bg, rgba(220,38,38,.06))', borderRadius: 'var(--radius-sm)', padding: '8px 12px', marginTop: 8 }}>{buildError}</div>}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
            <button onClick={onClose} style={{ padding: '8px 16px', borderRadius: 'var(--radius-pill)', border: '1px solid var(--border2)', background: 'var(--bg)', color: 'var(--text2)', fontSize: 'var(--fs-md)', cursor: 'pointer', fontFamily: 'inherit' }}>Cancel</button>
            <button onClick={build} disabled={!canBuild}
              style={{ padding: '8px 18px', borderRadius: 'var(--radius-pill)', border: 'none', background: !canBuild ? 'var(--bg3)' : 'var(--accent-bg)', color: !canBuild ? 'var(--text4)' : 'var(--accent-fg)', fontSize: 'var(--fs-md)', fontWeight: 500, cursor: !canBuild ? 'default' : 'pointer', fontFamily: 'inherit' }}>
              {building ? 'Building…' : (mode === 'existing' ? 'Add chart' : 'Build in Superset')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
