'use client'
// Guided setup for the managed Litmus Edge connector: three steps, each checked live from the Mosaic server
// (lib/litmus-check) with pass / warn / fail and the exact fix. Ends with a downloadable commissioning report.
// Credentials go only to Mosaic's own API (stored encrypted on save); they are never shown again.
import { useState } from 'react'
import { INP, Btn, Badge, Field, Alert } from './ui'

interface Step { id: string; title: string; status: 'pass' | 'warn' | 'fail' | 'skip'; detail: string; fix?: string; data?: Record<string, unknown> }
interface Result { ok: boolean; steps: Step[]; version?: string; cert?: { sha256: string; sha256_display: string; names: string[]; subject: string; issuer: string; valid_to: string; self_signed: boolean }; devices?: Array<{ name: string; first?: string; last?: string }> }
interface Form { id: string; catalog_id: string; name: string; label: string; values: Record<string, string> }

const STATUS: Record<Step['status'], { label: string; color: 'green' | 'amber' | 'red' | 'gray' }> = {
  pass: { label: 'Pass', color: 'green' }, warn: { label: 'Check', color: 'amber' }, fail: { label: 'Fix', color: 'red' }, skip: { label: 'Skipped', color: 'gray' },
}
const CERT_STEPS = new Set(['address', 'ports', 'certificate'])

export default function LitmusWizard({ form, setForm, onSave, saving, testResult, onCancel }: {
  form: Form; setForm: (f: Form) => void; onSave: () => void; saving: boolean
  testResult: { ok: boolean; tools?: string[]; error?: string } | null; onCancel: () => void
}) {
  const [stage, setStage] = useState<1 | 2 | 3>(1)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<Result | null>(null)
  const [report, setReport] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(!!form.values.LITMUS_TLS_NAME || !!form.values.LITMUS_CA_PEM)
  const v = form.values
  const set = (k: string, val: string) => setForm({ ...form, values: { ...form.values, [k]: val } })
  const editing = !!form.id

  async function check(scope: 'certificate' | 'all') {
    setBusy(true); setError('')
    try {
      const values = scope === 'certificate'
        ? { LITMUS_URL: v.LITMUS_URL || '', LITMUS_TLS_NAME: v.LITMUS_TLS_NAME || '', LITMUS_CERT_SHA256: v.LITMUS_CERT_SHA256 || '', LITMUS_CA_PEM: v.LITMUS_CA_PEM || '' }
        : v
      const r = await fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'litmus-check', id: form.id || undefined, site: form.label, values }) })
      const d = await r.json()
      if (!r.ok) { setError(d.error || `HTTP ${r.status}`); setResult(null) }
      else { setResult(d.result); setReport(d.report_md || '') }
    } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  function downloadReport() {
    const blob = new Blob([report], { type: 'text/markdown' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `litmus-commissioning-${(form.label || 'site').replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-')}-${new Date().toISOString().slice(0, 10)}.md`
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }

  const steps = result?.steps || []
  const shown = stage === 1 ? steps.filter(s => CERT_STEPS.has(s.id)) : steps
  const certStep = steps.find(s => s.id === 'certificate')
  const certOk = !!certStep && certStep.status !== 'fail' && !!result?.cert
  const confirmed = !!v.LITMUS_CERT_SHA256 && !!result?.cert && v.LITMUS_CERT_SHA256.replace(/[^0-9a-f]/gi, '').toUpperCase() === result.cert.sha256
  const stage1Ready = confirmed || (editing && !!certStep && certStep.status !== 'fail')
  const anyFail = steps.some(s => s.status === 'fail')
  const allRun = steps.some(s => s.id === 'data' && s.status !== 'skip')
  const suggestedName = certStep?.status === 'fail' && Array.isArray(certStep.data?.names) ? (certStep.data!.names as string[]).find(n => !/^[\d.:]+$/.test(n)) : undefined

  const card: React.CSSProperties = { background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '10px 12px', fontSize: 'var(--fs-sm)', color: 'var(--text2)' }

  return (
    <div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
        {(['Litmus Edge & certificate', 'Credentials & checks', 'Connect'] as const).map((t, i) => (
          <Badge key={t} label={`${i + 1}. ${t}`} color={stage === i + 1 ? 'blue' : stage > i + 1 ? 'green' : 'gray'} />
        ))}
      </div>

      {stage === 1 && (<>
        <Field label="Name"><input style={INP} value={form.label} onChange={e => setForm({ ...form, label: e.target.value })} placeholder="e.g. Pune plant (Litmus Edge)" /></Field>
        <Field label="Litmus Edge URL *" hint="HTTPS address of Litmus Edge, e.g. https://le-pune-01.plant.local">
          <input style={INP} value={v.LITMUS_URL || ''} onChange={e => set('LITMUS_URL', e.target.value)} placeholder="https://le-pune-01.plant.local" />
        </Field>
        <div style={{ marginBottom: 12 }}><Btn size="sm" variant="ghost" onClick={() => setShowAdvanced(!showAdvanced)}>{showAdvanced ? 'Hide' : 'Show'} certificate options</Btn></div>
        {showAdvanced && (<>
          <Field label="Name on the certificate" hint="Only when the URL is an IP address the certificate does not cover. Mosaic connects using this name and maps it to the URL's address.">
            <input style={INP} value={v.LITMUS_TLS_NAME || ''} onChange={e => set('LITMUS_TLS_NAME', e.target.value)} placeholder="le-pune-01" />
          </Field>
          <Field label="Company root CA (PEM)" hint="Only if Litmus Edge has a company-CA certificate and does not send the full chain.">
            <textarea style={{ ...INP, minHeight: 80, fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-xs)' }} value={v.LITMUS_CA_PEM || ''} onChange={e => set('LITMUS_CA_PEM', e.target.value)} placeholder="-----BEGIN CERTIFICATE-----" />
          </Field>
        </>)}
        <Btn variant="primary" disabled={busy || !v.LITMUS_URL} onClick={() => check('certificate')}>{busy ? 'Checking…' : 'Check address and certificate'}</Btn>
        {result?.cert && certOk && (
          <div style={{ ...card, marginTop: 12 }}>
            <div><strong style={{ color: 'var(--text)' }}>Certificate</strong>: issued to {result.cert.names.join(', ') || result.cert.subject}; {result.cert.self_signed ? 'self-signed' : `issued by ${result.cert.issuer}`}; valid to {result.cert.valid_to}</div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
              <code style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-sm)', wordBreak: 'break-all', color: 'var(--text)' }}>SHA-256 {result.cert.sha256_display}</code>
              {confirmed ? <Badge label="Confirmed" color="green" /> : <Btn size="sm" variant="primary" onClick={() => set('LITMUS_CERT_SHA256', result.cert!.sha256)}>Use this certificate</Btn>}
            </div>
            <div style={{ marginTop: 8, color: 'var(--text3)' }}>Compare this fingerprint with the one shown on Litmus Edge, or confirm it with the site's Litmus administrator, before using it. Mosaic stops if it ever changes.</div>
          </div>
        )}
      </>)}

      {stage === 2 && (<>
        <Field label={`API client ID (OAuth 2.0)${editing ? '' : ' *'}`} hint="Litmus Edge → System → Access Control → Tokens → Add API Credentials → OAuth 2.0 Client, group Viewers only.">
          <input style={INP} value={v.LITMUS_CLIENT_ID || ''} onChange={e => set('LITMUS_CLIENT_ID', e.target.value)} placeholder={editing ? 'Leave blank to keep existing' : ''} />
        </Field>
        <Field label={`API client secret${editing ? '' : ' *'}`}><input style={INP} type="password" value={v.LITMUS_CLIENT_SECRET || ''} onChange={e => set('LITMUS_CLIENT_SECRET', e.target.value)} placeholder={editing ? 'Leave blank to keep existing' : ''} /></Field>
        <Field label="DataHub user (history)" hint="DataHub → DB Users, READ on tsdata. Leave blank for live values only.">
          <input style={INP} value={v.LITMUS_DB_USER || ''} onChange={e => set('LITMUS_DB_USER', e.target.value)} placeholder={editing ? 'Leave blank to keep existing' : 'mosaic_ro'} />
        </Field>
        <Field label="DataHub password"><input style={INP} type="password" value={v.LITMUS_DB_PASSWORD || ''} onChange={e => set('LITMUS_DB_PASSWORD', e.target.value)} placeholder={editing ? 'Leave blank to keep existing' : ''} /></Field>
        <Field label="NATS token (optional, live topics)"><input style={INP} type="password" value={v.LITMUS_NATS_TOKEN || ''} onChange={e => set('LITMUS_NATS_TOKEN', e.target.value)} placeholder={editing ? 'Leave blank to keep existing' : 'optional'} /></Field>
        <Btn variant="primary" disabled={busy || (!editing && (!v.LITMUS_CLIENT_ID || !v.LITMUS_CLIENT_SECRET))} onClick={() => check('all')}>{busy ? 'Running checks…' : 'Run all checks'}</Btn>
      </>)}

      {error && <div style={{ marginTop: 12 }}><Alert variant="error">{error}</Alert></div>}

      {stage !== 3 && shown.length > 0 && (
        <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {shown.map(s => (
            <div key={s.id} style={card}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <Badge label={STATUS[s.status].label} color={STATUS[s.status].color} />
                <strong style={{ color: 'var(--text)' }}>{s.title}</strong>
              </div>
              <div style={{ marginTop: 4, wordBreak: 'break-word' }}>{s.detail}</div>
              {s.fix && <div style={{ marginTop: 4, color: 'var(--text)' }}><strong>What to do:</strong> {s.fix}</div>}
              {s.id === 'certificate' && suggestedName && (
                <div style={{ marginTop: 6 }}><Btn size="sm" onClick={() => { setShowAdvanced(true); set('LITMUS_TLS_NAME', suggestedName) }}>Use the name {suggestedName}</Btn></div>
              )}
            </div>
          ))}
        </div>
      )}

      {stage === 2 && result?.devices && result.devices.length > 0 && (
        <div style={{ ...card, marginTop: 8, overflowX: 'auto' }}>
          <strong style={{ color: 'var(--text)' }}>Devices</strong>
          <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 6, fontSize: 'var(--fs-sm)' }}>
            <thead><tr>{['Device', 'History from', 'Latest'].map(h => <th key={h} style={{ textAlign: 'left', padding: '4px 6px', color: 'var(--text3)', fontWeight: 500, borderBottom: '1px solid var(--border)' }}>{h}</th>)}</tr></thead>
            <tbody>{result.devices.map(d => (
              <tr key={d.name}><td style={{ padding: '4px 6px', color: 'var(--text)' }}>{d.name}</td><td style={{ padding: '4px 6px' }}>{d.first || '—'}</td><td style={{ padding: '4px 6px' }}>{d.last || '—'}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}

      {stage === 3 && (
        <div style={{ ...card }}>
          <div style={{ color: 'var(--text)' }}><strong>Ready to connect {form.label || 'Litmus Edge'}</strong></div>
          <div style={{ marginTop: 6 }}>Mosaic will start Litmus's official MCP server next to itself (no web UI, no published ports, read-only file system), give it only this Litmus Edge's confirmed certificate to trust, and pre-approve the 26 read-only tools. Credentials are stored encrypted and added to each request by Mosaic.</div>
          {result?.version && <div style={{ marginTop: 6 }}>Litmus Edge {result.version}{result.devices ? `, ${result.devices.length} device${result.devices.length === 1 ? '' : 's'}` : ''}.</div>}
          <div style={{ marginTop: 6 }}>After connecting: for OEE and downtime, press Machine tags on the connection to map (which tag is the counter, state and reason per machine).</div>
        </div>
      )}
      {stage === 3 && testResult && (
        <div style={{ marginTop: 10 }}>{testResult.ok ? <Alert variant="success">Connected: {testResult.tools?.length || 0} tools available.</Alert> : <Alert variant="error">Started, but the connection test failed: {testResult.error}</Alert>}</div>
      )}

      <div style={{ display: 'flex', gap: 10, marginTop: 16, flexWrap: 'wrap' }}>
        {stage > 1 && <Btn onClick={() => setStage((stage - 1) as 1 | 2)}>Back</Btn>}
        {stage === 1 && <Btn variant="primary" disabled={!stage1Ready || !form.label} onClick={() => { setStage(2); setResult(null) }}>Next: credentials</Btn>}
        {stage === 2 && <Btn variant="primary" disabled={!allRun || anyFail} onClick={() => setStage(3)}>Next: connect</Btn>}
        {stage === 3 && <Btn variant="primary" disabled={saving} onClick={onSave}>{saving ? (editing ? 'Updating…' : 'Provisioning…') : (editing ? 'Update & restart' : 'Provision & connect')}</Btn>}
        {report && stage >= 2 && <Btn onClick={downloadReport}>Download commissioning report</Btn>}
        <Btn variant="ghost" onClick={onCancel}>Cancel</Btn>
      </div>
      {stage === 2 && allRun && anyFail && <div style={{ marginTop: 8, fontSize: 'var(--fs-sm)', color: 'var(--text3)' }}>Fix the items marked Fix, then run the checks again. Items marked Check can be accepted.</div>}
    </div>
  )
}
