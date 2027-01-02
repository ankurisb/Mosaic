'use client'
// Settings → Data sources → Limits. Mosaic's own guardrails on every data source (lib/source-limits.ts):
// how hard Mosaic pushes a source and how much of it the AI sees. Not the source's limits.
import { useEffect, useMemo, useState } from 'react'
import type { SessionUser } from '@/lib/auth'
import { PageTitle, PageSub, INP, Btn, Alert, Spinner } from './ui'

interface Def { key: string; group: string; label: string; help: string; default: number; min: number; max: number; unit: string; perConnection: boolean; env?: string; env_value?: string | null }
interface Payload { defs: Def[]; base: Record<string, number>; saved: Record<string, string>; effective: Record<string, number> }

const fmt = (n: number) => n.toLocaleString('en-GB')

export default function TabLimits({ user }: { user: SessionUser }) {
  const isAdmin = user.role === 'admin'
  const [data, setData] = useState<Payload | null>(null)
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)

  async function load() {
    const r = await fetch('/api/source-limits'); const j = await r.json()
    if (!r.ok) { setMsg({ kind: 'error', text: j.error || 'Could not load limits' }); return }
    setData(j); setDraft(Object.fromEntries(Object.entries(j.saved as Record<string, string>)))
  }
  useEffect(() => { load() }, [])

  const groups = useMemo(() => {
    const m = new Map<string, Def[]>()
    for (const d of data?.defs || []) { const a = m.get(d.group) || []; a.push(d); m.set(d.group, a) }
    return [...m.entries()]
  }, [data])

  const errors = useMemo(() => {
    const e: Record<string, string> = {}
    for (const d of data?.defs || []) {
      const v = draft[d.key]; if (v == null || v === '') continue
      const n = Number(v)
      if (!Number.isFinite(n) || !Number.isInteger(n)) e[d.key] = 'Whole number'
      else if (n < d.min || n > d.max) e[d.key] = `${fmt(d.min)}–${fmt(d.max)}`
    }
    return e
  }, [draft, data])

  const dirty = useMemo(() => {
    if (!data) return false
    return data.defs.some(d => (draft[d.key] ?? '') !== (data.saved[d.key] ?? ''))
  }, [draft, data])

  async function save() {
    if (!data) return
    setBusy(true); setMsg(null)
    try {
      const values: Record<string, string | null> = {}
      for (const d of data.defs) { const v = draft[d.key] ?? ''; if (v !== (data.saved[d.key] ?? '')) values[d.key] = v === '' ? null : v }
      const r = await fetch('/api/source-limits', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values }) })
      const j = await r.json()
      if (!r.ok || !j.ok) throw new Error(j.error || `Not saved: ${(j.rejected || []).join(', ')}`)
      setMsg({ kind: 'success', text: 'Saved. New values apply within a minute, to every source without its own override.' })
      await load()
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }) }
    finally { setBusy(false) }
  }

  if (!data) return <div style={{ padding: 24 }}><Spinner /></div>

  return (
    <div className="lim">
      <PageTitle>Limits</PageTitle>
      <PageSub>Mosaic&apos;s own guardrails on every data source: how hard it pushes a source, and how much of it the AI sees. They are not the source&apos;s limits. A database connection can override the ones marked &ldquo;per source&rdquo; in its own settings. Leave a box empty to use the default. <a href="/docs/limits" target="_blank" rel="noopener noreferrer" style={{ color: 'var(--blue-t)' }}>How to choose values</a></PageSub>
      {!isAdmin && <Alert variant="info">Only an admin can change these.</Alert>}
      {msg && <Alert variant={msg.kind}>{msg.text}</Alert>}

      {groups.map(([group, defs]) => (
        <section key={group} className="lim-sec">
          <h3>{group}</h3>
          {defs.map(d => {
            const saved = data.saved[d.key]
            const dflt = data.base[d.key]
            const err = errors[d.key]
            return (
              <div key={d.key} className="lim-row">
                <div className="lim-text">
                  <label htmlFor={`lim-${d.key}`} className="lim-label">{d.label}{d.perConnection && <span className="lim-tag">per source</span>}</label>
                  <div className="lim-help">{d.help}</div>
                  <div className="lim-meta">
                    Default {fmt(dflt)} {d.unit}{d.env && d.env_value ? ` (from ${d.env})` : ''} · allowed {fmt(d.min)}–{fmt(d.max)}
                    {saved != null && <> · <strong>in use: {fmt(Number(saved))}</strong></>}
                  </div>
                </div>
                <div className="lim-input">
                  <input id={`lim-${d.key}`} type="number" inputMode="numeric" min={d.min} max={d.max} step={1}
                    value={draft[d.key] ?? ''} placeholder={String(dflt)} disabled={!isAdmin}
                    aria-invalid={!!err} aria-describedby={err ? `lim-err-${d.key}` : undefined}
                    onChange={e => setDraft(p => ({ ...p, [d.key]: e.target.value }))}
                    style={{ ...INP, borderColor: err ? 'var(--red)' : undefined }} />
                  <span className="lim-unit">{d.unit}</span>
                  {err && <div id={`lim-err-${d.key}`} className="lim-err">{err}</div>}
                </div>
              </div>
            )
          })}
        </section>
      ))}

      {isAdmin && (
        <div className="lim-actions">
          <Btn variant="primary" onClick={save} disabled={busy || !dirty || Object.keys(errors).length > 0}>{busy ? 'Saving…' : 'Save'}</Btn>
          <Btn onClick={() => setDraft(Object.fromEntries(Object.entries(data.saved)))} disabled={busy || !dirty}>Discard changes</Btn>
          <Btn onClick={() => setDraft({})} disabled={busy}>Use all defaults</Btn>
        </div>
      )}

      <style>{`
.lim-sec { border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); padding: 4px 16px; margin-bottom: 16px; }
.lim-sec h3 { font-size: var(--fs-sm); font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--text3); margin: 12px 0 4px; }
.lim-row { display: flex; gap: 16px; align-items: flex-start; padding: 12px 0; border-top: 1px solid var(--border); }
.lim-sec h3 + .lim-row { border-top: none; }
.lim-text { flex: 1; min-width: 0; }
.lim-label { font-size: var(--fs-md); font-weight: 600; color: var(--text); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.lim-tag { font-size: var(--fs-xs); font-weight: 500; color: var(--blue-t); background: var(--blue-bg); border-radius: var(--radius-sm); padding: 1px 6px; }
.lim-help { font-size: var(--fs-sm); color: var(--text2); margin-top: 3px; line-height: 1.45; }
.lim-meta { font-size: var(--fs-sm); color: var(--text3); margin-top: 4px; }
.lim-meta strong { color: var(--text); font-weight: 600; }
.lim-input { width: 170px; flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.lim-input input { width: 110px; }
.lim-unit { font-size: var(--fs-sm); color: var(--text3); }
.lim-err { width: 100%; font-size: var(--fs-sm); color: var(--red-t); }
.lim-actions { display: flex; gap: 8px; flex-wrap: wrap; margin: 8px 0 24px; }
@media (max-width: 640px) { .lim-row { flex-direction: column; } .lim-input { width: 100%; } }
`}</style>
    </div>
  )
}
