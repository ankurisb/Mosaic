'use client'
// "Limits for this source" in a database connection's form: overrides of the per-source limits
// (Settings → Data sources → Limits). Empty = use the global value, shown as the placeholder.
import { useEffect, useState } from 'react'
import { INP } from './ui'

interface Def { key: string; label: string; help: string; min: number; max: number; unit: string; perConnection: boolean }

export default function ConnLimits({ value, onChange }: { value: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const [defs, setDefs] = useState<Def[]>([])
  const [global, setGlobal] = useState<Record<string, number>>({})
  const overridden = Object.values(value || {}).filter(v => v !== '' && v != null).length
  const [open, setOpen] = useState(overridden > 0)
  useEffect(() => {
    fetch('/api/source-limits').then(r => r.ok ? r.json() : null).then(j => {
      if (!j) return
      setDefs((j.defs as Def[]).filter(d => d.perConnection)); setGlobal(j.effective || {})
    }).catch(() => {})
  }, [])
  if (!defs.length) return null
  return (
    <div className="cl">
      <button type="button" className="cl-head" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span>{open ? '▾' : '▸'} Limits for this source</span>
        <span className="cl-sum">{overridden ? `${overridden} overridden` : 'using the global limits'}</span>
      </button>
      {open && (
        <div className="cl-body">
          <div className="cl-note">Leave empty to use the global value (Settings → Data sources → Limits). Set one here to give this source more or less room, e.g. more parallel queries for a large warehouse, or more tables for a wide lakehouse.</div>
          <div className="cl-grid">
            {defs.map(d => {
              const v = value?.[d.key] ?? ''
              const n = Number(v)
              const bad = v !== '' && (!Number.isInteger(n) || n < d.min || n > d.max)
              return (
                <label key={d.key} className="cl-f" title={d.help}>
                  <span className="cl-l">{d.label}</span>
                  <span className="cl-in">
                    <input type="number" min={d.min} max={d.max} step={1} value={v} placeholder={global[d.key] != null ? String(global[d.key]) : ''}
                      aria-invalid={bad} onChange={e => onChange({ ...(value || {}), [d.key]: e.target.value })}
                      style={{ ...INP, borderColor: bad ? 'var(--red)' : undefined }} />
                    <span className="cl-u">{d.unit}</span>
                  </span>
                  {bad && <span className="cl-e">{d.min}–{d.max}</span>}
                </label>
              )
            })}
          </div>
        </div>
      )}
      <style>{`
.cl { border: 1px solid var(--border); border-radius: var(--radius); margin: 12px 0 4px; background: var(--surface); }
.cl-head { width: 100%; display: flex; justify-content: space-between; gap: 8px; align-items: center; background: none; border: none; padding: 10px 12px; font-size: var(--fs-md); font-weight: 600; color: var(--text); cursor: pointer; text-align: left; }
.cl-sum { font-weight: 400; font-size: var(--fs-sm); color: var(--text3); }
.cl-body { padding: 0 12px 12px; }
.cl-note { font-size: var(--fs-sm); color: var(--text2); margin-bottom: 10px; line-height: 1.45; }
.cl-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px 14px; }
.cl-f { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.cl-l { font-size: var(--fs-sm); font-weight: 500; color: var(--text2); }
.cl-in { display: flex; align-items: center; gap: 6px; }
.cl-u { font-size: var(--fs-sm); color: var(--text3); }
.cl-e { font-size: var(--fs-xs); color: var(--red-t); }
`}</style>
    </div>
  )
}
