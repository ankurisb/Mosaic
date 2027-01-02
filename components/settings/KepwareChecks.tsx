'use client'
// PTC Kepware connection helpers for the managed-server form: read and confirm the Configuration API certificate,
// and run the setup checks (lib/kepware-check) with pass / warn / fail and the fix in Kepware's own menu names.
// Values go only to Mosaic's own API; nothing here changes Kepware.
import { useState } from 'react'
import { Btn, Badge, Alert } from './ui'

interface Step { id: string; title: string; status: 'pass' | 'warn' | 'fail' | 'skip'; detail: string; fix?: string }
interface Result { ok: boolean; steps: Step[]; inventory?: { channels: number; devices: number; tags: number; drivers: string[] } }
interface Cert { sha256?: string; subject?: string; valid_to?: string; self_signed?: boolean; error?: string; busy?: boolean }

const STATUS: Record<Step['status'], { label: string; color: 'green' | 'amber' | 'red' | 'gray' }> = {
  pass: { label: 'Pass', color: 'green' }, warn: { label: 'Check', color: 'amber' }, fail: { label: 'Fix', color: 'red' }, skip: { label: 'Later', color: 'gray' },
}
const card: React.CSSProperties = { fontSize: 'var(--fs-sm)', color: 'var(--text2)', background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '10px 12px' }
const fmt = (h: string) => (h.match(/.{2}/g) || []).join(':')

async function post(body: Record<string, unknown>) {
  const r = await fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const d = await r.json().catch(() => ({}))
  return { ok: r.ok, d }
}

export function KepwareCertButton({ id, values, onUse }: { id?: string; values: Record<string, string>; onUse: (sha256: string) => void }) {
  const [c, setC] = useState<Cert | null>(null)
  async function read() {
    setC({ busy: true })
    try { const { ok, d } = await post({ action: 'kepware-cert', id: id || undefined, values: { KEPWARE_CONFIG_URL: values.KEPWARE_CONFIG_URL || '' } }); setC(ok ? d : { error: d.error || 'Could not read the certificate' }) }
    catch (e) { setC({ error: (e as Error).message }) }
  }
  return (
    <div style={{ marginTop: 8 }}>
      <Btn size="sm" disabled={!!c?.busy} onClick={read}>{c?.busy ? 'Reading…' : 'Read certificate'}</Btn>
      {c?.error && <div style={{ marginTop: 8 }}><Alert variant="error">{c.error}</Alert></div>}
      {c?.sha256 && (
        <div style={{ ...card, marginTop: 8 }}>
          <div>{c.subject}{c.self_signed ? ' (self-signed)' : ''}; valid to {c.valid_to}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            <code style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-sm)', wordBreak: 'break-all', color: 'var(--text)' }}>{fmt(c.sha256)}</code>
            <Btn size="sm" variant="primary" onClick={() => onUse(c.sha256!)}>Use this certificate</Btn>
          </div>
          <div style={{ marginTop: 8, color: 'var(--text3)' }}>Check it against the Configuration API certificate on the Kepware server before using it. Mosaic sends the login only to this certificate.</div>
        </div>
      )}
    </div>
  )
}

export default function KepwareChecks({ id, values, site }: { id?: string; values: Record<string, string>; site?: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<Result | null>(null)
  const [report, setReport] = useState('')
  function download() {
    const blob = new Blob([report], { type: 'text/markdown' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `kepware-commissioning-${(site || 'site').replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-')}-${new Date().toISOString().slice(0, 10)}.md`
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
  async function run() {
    setBusy(true); setError('')
    try { const { ok, d } = await post({ action: 'kepware-check', id: id || undefined, values, site }); if (ok) { setResult(d.result); setReport(d.report_md || '') } else { setError(d.error || 'Checks failed to run'); setResult(null) } }
    catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  return (
    <div style={{ marginTop: 4, marginBottom: 12 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Btn onClick={run} disabled={busy}>{busy ? 'Running checks…' : 'Run setup checks'}</Btn>
        {report && <Btn onClick={download}>Download commissioning record</Btn>}
      </div>
      {error && <div style={{ marginTop: 10 }}><Alert variant="error">{error}</Alert></div>}
      {result && (
        <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {result.inventory && <div style={card}><strong style={{ color: 'var(--text)' }}>Kepware project</strong>: {result.inventory.channels} channels, {result.inventory.devices} devices, {result.inventory.tags.toLocaleString()} tags. Drivers: {result.inventory.drivers.join(', ') || 'none'}.</div>}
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
          <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)' }}>{result.ok ? 'Ready to connect. Items marked Check can be accepted; device findings can be fixed later in Kepware.' : 'Fix the connection items marked Fix, then run the checks again.'}</div>
        </div>
      )}
    </div>
  )
}
