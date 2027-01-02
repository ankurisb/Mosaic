'use client'
// IBM Maximo connection helpers for the managed-server form: read and pin the certificate, and run the setup
// checks (lib/maximo-check) with pass / check / fix and what to do. Values go only to Mosaic's own API;
// nothing here changes Maximo (the checks only send GET requests).
import { useState } from 'react'
import { Btn, Badge, Alert } from './ui'

interface Step { id: string; title: string; status: 'pass' | 'warn' | 'fail' | 'skip'; detail: string; fix?: string }
interface Result { ok: boolean; steps: Step[]; counts?: Record<string, number | string>; recommend?: Record<string, string> }
interface Cert { sha256?: string; subject?: string; issuer?: string; valid_to?: string; self_signed?: boolean; trusted?: boolean; error?: string; busy?: boolean }

const STATUS: Record<Step['status'], { label: string; color: 'green' | 'amber' | 'red' | 'gray' }> = {
  pass: { label: 'Pass', color: 'green' }, warn: { label: 'Check', color: 'amber' }, fail: { label: 'Fix', color: 'red' }, skip: { label: 'Later', color: 'gray' },
}
const card: React.CSSProperties = { fontSize: 'var(--fs-sm)', color: 'var(--text2)', background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '10px 12px' }
const fmt = (h: string) => (h.match(/.{2}/g) || []).join(':')
// The same helpers serve IBM Maximo and AVEVA PI: same trust rules (pin a self-signed certificate), same checks UI.
type Kind = 'maximo' | 'pi' | 'ih' | 'cdf'
const KIND: Record<Kind, { urlKeys: string[]; product: string; short: string; secret: string; file: string }> = {
  maximo: { urlKeys: ['MAXIMO_URL'], product: 'Maximo', short: 'Maximo', secret: 'the API key', file: 'maximo' },
  pi: { urlKeys: ['PI_URL'], product: 'PI Web API', short: 'PI', secret: 'the credentials', file: 'pi' },
  ih: { urlKeys: ['IH_REGION', 'IH_TENANT', 'IH_API_BASE', 'IH_PATH_STYLE'], product: 'the Insights Hub private cloud', short: 'Insights Hub', secret: 'the client secret', file: 'insights-hub' },
  cdf: { urlKeys: ['CDF_CLUSTER', 'CDF_BASE_URL', 'CDF_PROJECT'], product: 'the Cognite cluster', short: 'Cognite / DataMosaix', secret: 'the client secret', file: 'cognite' },
}

async function post(body: Record<string, unknown>) {
  const r = await fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const d = await r.json().catch(() => ({}))
  return { ok: r.ok, d }
}

export function MaximoCertButton({ id, values, onUse, kind = 'maximo' }: { id?: string; values: Record<string, string>; onUse: (sha256: string) => void; kind?: Kind }) {
  const K = KIND[kind]
  const [c, setC] = useState<Cert | null>(null)
  async function read() {
    setC({ busy: true })
    try { const { ok, d } = await post({ action: `${kind}-cert`, id: id || undefined, values: Object.fromEntries(K.urlKeys.map(k => [k, values[k] || ''])) }); setC(ok ? d : { error: d.error || 'Could not read the certificate' }) }
    catch (e) { setC({ error: (e as Error).message }) }
  }
  return (
    <div style={{ marginTop: 8 }}>
      <Btn size="sm" disabled={!!c?.busy} onClick={read}>{c?.busy ? 'Reading…' : 'Read certificate'}</Btn>
      {c?.error && <div style={{ marginTop: 8 }}><Alert variant="error">{c.error}</Alert></div>}
      {c?.sha256 && (
        <div style={{ ...card, marginTop: 8 }}>
          <div>{c.subject}{c.self_signed ? ' (self-signed)' : ''}; issued by {c.issuer}; valid to {c.valid_to}. {c.trusted ? 'Publicly trusted: pinning is optional.' : 'Not publicly trusted: pin it to connect.'}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            <code style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-sm)', wordBreak: 'break-all', color: 'var(--text)' }}>{fmt(c.sha256)}</code>
            <Btn size="sm" variant="primary" onClick={() => onUse(c.sha256!)}>Use this certificate</Btn>
          </div>
          <div style={{ marginTop: 8, color: 'var(--text3)' }}>Check the fingerprint with whoever runs {K.product} before using it. Mosaic sends {K.secret} only to this certificate.</div>
        </div>
      )}
    </div>
  )
}

export default function MaximoChecks({ id, values, site, kind = 'maximo', onApply, catalogId }: { id?: string; values: Record<string, string>; site?: string; kind?: Kind; onApply?: (v: Record<string, string>) => void; catalogId?: string }) {
  const K = KIND[kind]
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<Result | null>(null)
  const [report, setReport] = useState('')
  function download() {
    const blob = new Blob([report], { type: 'text/markdown' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${K.file}-commissioning-${(site || 'site').replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-')}-${new Date().toISOString().slice(0, 10)}.md`
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
  async function run() {
    setBusy(true); setError('')
    try { const { ok, d } = await post({ action: `${kind}-check`, id: id || undefined, values, site, ...(catalogId ? { catalog_id: catalogId } : {}) }); if (ok) { setResult(d.result); setReport(d.report_md || '') } else { setError(d.error || 'Checks failed to run'); setResult(null) } }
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
          {result.steps.map((s, i) => (
            <div key={`${s.id}-${i}`} style={card}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <Badge label={STATUS[s.status].label} color={STATUS[s.status].color} />
                <strong style={{ color: 'var(--text)' }}>{s.title}</strong>
              </div>
              <div style={{ marginTop: 4, wordBreak: 'break-word' }}>{s.detail}</div>
              {s.fix && (s.fix.includes('\n')
                ? <div style={{ marginTop: 4, color: 'var(--text)' }}><strong>What to do:</strong><ul style={{ margin: '4px 0 0', paddingLeft: 18, display: 'grid', gap: 2 }}>{s.fix.split('\n').map((l, i) => <li key={i} style={{ wordBreak: 'break-word' }}>{l}</li>)}</ul></div>
                : <div style={{ marginTop: 4, color: 'var(--text)' }}><strong>What to do:</strong> {s.fix}</div>)}
            </div>
          ))}
          {result.recommend && Object.keys(result.recommend).length > 0 && (
            <div style={card}>
              <strong style={{ color: 'var(--text)' }}>Recommended settings</strong>
              <div style={{ marginTop: 4 }}>{Object.entries(result.recommend).map(([k, v]) => <code key={k} style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-sm)', marginRight: 10, color: 'var(--text)' }}>{k}={v}</code>)}</div>
              {onApply && <div style={{ marginTop: 8 }}><Btn size="sm" variant="primary" onClick={() => { onApply(result.recommend!); setResult(null) }}>Apply, then run the checks again</Btn></div>}
            </div>
          )}
          <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)' }}>{result.ok ? `Ready to connect. Items marked Check can be accepted or fixed later in ${K.short}.` : 'Fix the items marked Fix, then run the checks again.'}</div>
        </div>
      )}
    </div>
  )
}
