'use client'
// Answer reliability (admin): how often answers could not get the data they needed, split into wrong requests
// (Mosaic asked a source the wrong way and corrected itself or not) and source failures (timeouts, refusals,
// servers down). Failed answers can be exported as draft cases for the chat release gate (evals/chat).
import { useState, useEffect, useCallback } from 'react'
import { PageTitle, PageSub, Btn, Spinner, Card, Alert, SectionLabel } from './ui'

interface Day { date: string; turns: number; with_tools: number; failed: number; usage_errors: number; source_errors: number; breaker_stops: number; failed_rate: number }
interface Worst { id: string; conversation_id: string; created_at: string; question: string; reasons: string[]; calls: number; source_errors: number; usage_errors: number }
interface Data { days: number; totals: { answers: number; with_tools: number; failed: number; usage_errors: number; source_errors: number; breaker_stops: number }; series: Day[]; alert: { on: boolean; message?: string }; worst: Worst[] }

const pct = (x: number) => `${Math.round(x * 100)}%`
const TH: React.CSSProperties = { textAlign: 'left', padding: '6px 10px', fontSize: 'var(--fs-xs)', color: 'var(--text3)', fontWeight: 600, borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap' }
const TD: React.CSSProperties = { padding: '6px 10px', fontSize: 'var(--fs-sm)', color: 'var(--text2)', borderBottom: '1px solid var(--border)', verticalAlign: 'top' }

export default function TabReliability() {
  const [d, setD] = useState<Data | null>(null)
  const [err, setErr] = useState('')
  const [days, setDays] = useState(17)
  const load = useCallback(async () => {
    setErr('')
    try { const r = await fetch(`/api/reliability?days=${days}`); const j = await r.json(); if (!r.ok) throw new Error(j.error || r.statusText); setD(j) }
    catch (e) { setErr((e as Error).message) }
  }, [days])
  useEffect(() => { load() }, [load])
  const maxRate = Math.max(0.05, ...(d?.series || []).map(s => s.failed_rate))
  return (
    <div>
      <PageTitle>Answer reliability</PageTitle>
      <PageSub>How often answers could not get the data they needed. A wrong request is Mosaic asking a source the wrong way (usually corrected in the same answer); a source error is the source failing (timeout, refused, down).</PageSub>
      {err && <Alert variant="error">{err}</Alert>}
      {!d && !err && <Spinner />}
      {d && <>
        {d.alert.on && <Alert variant="warning">{d.alert.message}</Alert>}
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', margin: '12px 0' }}>
          {[
            ['Answers that used data', String(d.totals.with_tools)],
            ['Could not get everything', `${d.totals.failed} (${d.totals.with_tools ? pct(d.totals.failed / d.totals.with_tools) : '0%'})`],
            ['Wrong requests', String(d.totals.usage_errors)],
            ['Source errors', String(d.totals.source_errors)],
            ['Stopped after repeats', String(d.totals.breaker_stops)],
          ].map(([k, v]) => (
            <Card key={k} style={{ minWidth: 120, flex: '1 1 120px' }}>
              <div style={{ padding: '10px 12px' }}>
                <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text3)' }}>{k}</div>
                <div style={{ fontSize: 'var(--fs-2xl)', fontWeight: 600, color: 'var(--text)', marginTop: 2 }}>{v}</div>
              </div>
            </Card>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
          <SectionLabel>By day (last {d.days} days)</SectionLabel>
          <span style={{ flex: 1 }} />
          {[7, 17, 30].map(n => <Btn key={n} size="sm" variant={n === days ? 'primary' : 'secondary'} onClick={() => setDays(n)}>{n} days</Btn>)}
          <Btn size="sm" onClick={() => { window.location.href = `/api/reliability?days=${days}&format=cases` }} title="Failed answers as draft cases for the chat release gate (fill in the right answers before use)">Export failed answers as test cases</Btn>
        </div>
        <Card>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr><th style={TH}>Day</th><th style={TH}>Answers with data</th><th style={TH}>Could not get everything</th><th style={TH}>Wrong requests</th><th style={TH}>Source errors</th><th style={TH}>Stops</th></tr></thead>
              <tbody>
                {d.series.length === 0 && <tr><td style={TD} colSpan={6}>No answers in this period.</td></tr>}
                {d.series.slice().reverse().map(s => (
                  <tr key={s.date}>
                    <td style={TD}>{s.date}</td><td style={TD}>{s.with_tools}</td>
                    <td style={TD}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <div style={{ width: 80, height: 6, background: 'var(--bg3)', borderRadius: 'var(--radius-pill)', overflow: 'hidden' }}>
                          <div style={{ width: `${Math.round((s.failed_rate / maxRate) * 100)}%`, height: '100%', background: s.failed_rate > 0.1 ? 'var(--amber)' : 'var(--blue)' }} />
                        </div>
                        {s.failed} ({pct(s.failed_rate)})
                      </div>
                    </td>
                    <td style={TD}>{s.usage_errors}</td><td style={TD}>{s.source_errors}</td><td style={TD}>{s.breaker_stops}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
        <div style={{ marginTop: 18 }}><SectionLabel>Answers that could not get everything</SectionLabel></div>
        <Card>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr><th style={TH}>When</th><th style={TH}>Question</th><th style={TH}>What went wrong</th><th style={TH}></th></tr></thead>
              <tbody>
                {d.worst.length === 0 && <tr><td style={TD} colSpan={4}>None in this period.</td></tr>}
                {d.worst.map(w => (
                  <tr key={w.id}>
                    <td style={{ ...TD, whiteSpace: 'nowrap' }}>{w.created_at.slice(0, 16)}</td>
                    <td style={{ ...TD, minWidth: 0, maxWidth: 420 }}>{w.question || '(no question)'}</td>
                    <td style={TD}>{w.reasons.join('; ')}</td>
                    <td style={TD}><a href={`/?conv=${encodeURIComponent(w.conversation_id)}`} style={{ color: 'var(--blue-t)' }}>Open</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </>}
    </div>
  )
}
