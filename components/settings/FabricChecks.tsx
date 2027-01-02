'use client'
// Microsoft Fabric / Azure SQL (Entra service principal) setup checks for the database form (lib/fabric-check).
// Values go only to Mosaic's own API; the checks read metadata and permissions and change nothing in Fabric.
// On a saved connection, blank fields (the secret) keep the stored values.
import { useState } from 'react'
import { Btn, Badge, Alert } from './ui'

interface Step { id: string; title: string; status: 'pass' | 'warn' | 'fail' | 'skip'; detail: string; fix?: string }
interface Result { ok: boolean; kind: string; steps: Step[]; tables?: string[]; workspaces?: string[] }

const STATUS: Record<Step['status'], { label: string; color: 'green' | 'amber' | 'red' | 'gray' }> = {
  pass: { label: 'Pass', color: 'green' }, warn: { label: 'Check', color: 'amber' }, fail: { label: 'Fix', color: 'red' }, skip: { label: 'Later', color: 'gray' },
}
const card: React.CSSProperties = { fontSize: 'var(--fs-sm)', color: 'var(--text2)', background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '10px 12px' }

export default function FabricChecks({ id, values }: { id?: string | null; values: Record<string, unknown> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<Result | null>(null)
  const [report, setReport] = useState('')
  async function run() {
    setBusy(true); setError('')
    try {
      const v = { host: values.host, port: values.port, database_name: values.database_name, username: values.username, password: values.password, tenant_id: values.tenant_id, label: values.label }
      const r = await fetch('/api/connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'fabric-check', id: id || undefined, values: v }) })
      const d = await r.json().catch(() => ({}))
      if (r.ok) { setResult(d.result); setReport(d.report_md || '') } else { setError(d.error || 'Checks failed to run'); setResult(null) }
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  function download() {
    const blob = new Blob([report], { type: 'text/markdown' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `fabric-check-${String(values.label || 'connection').replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-')}-${new Date().toISOString().slice(0, 10)}.md`
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
  return (
    <div style={{ marginTop: 4, marginBottom: 12 }}>
      <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginBottom: 8 }}>
        Checks the address, network, Entra sign-in, access to the lakehouse or warehouse, the tables Mosaic can see, that the app can only read, and which workspaces it can see. <a href="/docs/fabric" target="_blank" rel="noreferrer" style={{ color: 'var(--blue-t)' }}>Fabric setup guide</a>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Btn onClick={run} disabled={busy}>{busy ? 'Running checks…' : 'Run setup checks'}</Btn>
        {report && <Btn onClick={download}>Download check record</Btn>}
      </div>
      {error && <div style={{ marginTop: 10 }}><Alert variant="error">{error}</Alert></div>}
      {result && (
        <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {result.steps.map((s, i) => (
            <div key={`${s.id}-${i}`} style={card}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <Badge label={STATUS[s.status].label} color={STATUS[s.status].color} />
                <strong style={{ color: 'var(--text)' }}>{s.title}</strong>
              </div>
              <div style={{ marginTop: 4, wordBreak: 'break-word' }}>{s.detail}</div>
              {s.fix && <div style={{ marginTop: 4, color: 'var(--text)' }}><strong>What to do:</strong> {s.fix}</div>}
            </div>
          ))}
          <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)' }}>{result.ok ? 'Ready. Items marked Check can be accepted or fixed later in Fabric.' : 'Fix the items marked Fix, then run the checks again.'}</div>
        </div>
      )}
    </div>
  )
}
