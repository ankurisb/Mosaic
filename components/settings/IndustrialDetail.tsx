'use client'
// The detail view behind an industrial connector card: every connection of that connector, and for the one
// selected, what it connects to, the connector Mosaic runs (its address, container, image, state), its saved
// settings (secret values are never sent to the browser, only whether they are set), its tools with their
// access decision, and recent calls.
import ConnectorLogo from './ConnectorLogo'
import { useEffect, useState } from 'react'
import { Btn, Badge, Alert, Spinner } from './ui'

interface Conn { id: string; label: string; catalog_id?: string | null; enabled?: number | boolean; created_at?: string }
interface Details {
  connection: { id: string; label: string; enabled: boolean; connector: string | null; created_at: string; updated_at: string; policy_state: string | null; drift_pending: boolean; protocol_version: string | null }
  targets: Array<{ label: string; address: string }>
  connector: { endpoint: string; transport: string; auth: string; container: string | null; image: string | null; port: number | null; memory_mb: number | null; read_only_fs: boolean | null }
  status: { exists?: boolean; running?: boolean; status?: string; started_at?: string; error?: string } | null
  settings: Array<{ key: string; label: string; secret: boolean; set: boolean; value: string | null; value_label?: string | null; default?: string | null }>
  tools: Array<{ name: string; cls: string; description: string; decision: string }>
  tools_checked_at: string | null
  usage: { last_call_at?: string | null; last_tool?: string | null; calls_7d?: number; failures_7d?: number; top_tools_7d?: Array<{ tool: string; calls: number }>; last_failure?: { at: string; tool: string; error: string; args?: string | null } | null }
}

export const IDT_CSS = `
.idt-overlay{position:fixed;inset:0;z-index:60;background:var(--overlay);display:flex;justify-content:flex-end}
.idt-panel{width:min(720px,100%);height:100%;background:var(--surface);border-left:1px solid var(--border);display:flex;flex-direction:column;box-shadow:var(--shadow-lg)}
.idt-top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;padding:18px 22px;border-bottom:1px solid var(--border)}
.idt-titlewrap{display:flex;align-items:center;gap:12px;min-width:0}
.idt-kicker{font-size: var(--fs-xs);letter-spacing:.05em;text-transform:uppercase;color:var(--text3)}
.idt-h{margin:2px 0 0;font-size: var(--fs-xl);font-weight:600;color:var(--text)}
.idt-topactions{display:flex;align-items:center;gap:12px;flex:none}
.idt-x{border:0;background:none;color:var(--text3);font-size: var(--fs-2xl);line-height:1;cursor:pointer;padding:2px 4px}
.idt-x:hover{color:var(--text)}
.idt-body{padding:18px 22px 28px;overflow:auto;display:flex;flex-direction:column;gap:14px;min-height:0}
.idt-tabs{display:flex;flex-wrap:wrap;gap:6px}
.idt-tab{border:1px solid var(--border);background:var(--surface2);color:var(--text2);border-radius:var(--radius);padding:6px 10px;font:inherit;font-size: var(--fs-sm);cursor:pointer}
.idt-tab.on{background:var(--surface);color:var(--text);border-color:var(--accent);font-weight:600}
.idt-row{display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap}
.idt-name{font-size: var(--fs-lg);font-weight:600;color:var(--text)}
.idt-meta,.idt-muted{font-size: var(--fs-sm);color:var(--text3);margin:0}
.idt-badges{display:flex;gap:6px;flex-wrap:wrap}
.idt-actions{display:flex;gap:8px;flex-wrap:wrap}
.idt-sec{border-top:1px solid var(--border);padding-top:12px;display:flex;flex-direction:column;gap:8px}
.idt-sec h3{margin:0;font-size: var(--fs-sm);letter-spacing:.05em;text-transform:uppercase;color:var(--text3);font-weight:600}
.idt-sechead{display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap}
.idt-dl{margin:0;display:flex;flex-direction:column;gap:6px}
.idt-dl>div{display:grid;grid-template-columns:minmax(120px,200px) 1fr;gap:12px;font-size: var(--fs-sm)}
.idt-dl dt{color:var(--text3)}
.idt-dl dd{margin:0;color:var(--text);min-width:0;overflow-wrap:anywhere}
.idt-dl code,.idt-tname code{font-family:var(--font-mono);font-size: var(--fs-sm);background:var(--bg3);padding:1px 5px;border-radius:var(--radius-sm)}
.idt-wrap{word-break:break-all}
.idt-copy{border:0;background:none;color:var(--blue-t);font:inherit;font-size: var(--fs-xs);cursor:pointer;padding:0 2px}
.idt-link{font-size: var(--fs-sm);font-weight:600;color:var(--blue-t);text-decoration:none}
.idt-filter{width:100%;box-sizing:border-box;padding:6px 9px;border:1px solid var(--border);border-radius:var(--radius);background:var(--surface);color:var(--text);font:inherit;font-size: var(--fs-sm)}
.idt-tools{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.idt-tools li{padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius);background:var(--surface2)}
.idt-tname{display:flex;justify-content:space-between;gap:8px;align-items:center}
.idt-tdesc{margin-top:4px;font-size: var(--fs-sm);line-height:1.45;color:var(--text2)}
@media (max-width:640px){.idt-dl>div{grid-template-columns:1fr;gap:2px}.idt-top{padding:14px 16px}.idt-body{padding:14px 16px 24px}}
`

const DECISION: Record<string, { label: string; color: 'green' | 'amber' | 'gray' | 'red' }> = {
  allow: { label: 'Allowed', color: 'green' }, confirm: { label: 'Needs approval', color: 'amber' }, block: { label: 'Blocked', color: 'gray' },
}
const when = (t?: string | null) => {
  if (!t) return '—'
  const d = new Date(String(t).includes('T') ? t : String(t).replace(' ', 'T') + 'Z')
  return isNaN(+d) ? String(t) : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

export default function IndustrialDetail({ logoId, title, guide, conns, managerReady, onClose, onConnect, onEdit, onToolAccess }: {
  logoId?: string; title: string; guide: string; conns: Conn[]; managerReady: boolean
  onClose: () => void; onConnect: () => void; onEdit: (id: string) => void; onToolAccess: (id: string) => void
}) {
  const [sel, setSel] = useState<string | null>(conns[0]?.id || null)
  const [d, setD] = useState<Details | null>(null)
  const [err, setErr] = useState('')
  const [loading, setLoading] = useState(false)
  const [test, setTest] = useState<{ busy: boolean; ok?: boolean; text?: string } | null>(null)
  const [toolFilter, setToolFilter] = useState('')

  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k)
  }, [onClose])
  useEffect(() => {
    if (!sel) { setD(null); return }
    setLoading(true); setErr(''); setTest(null)
    fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'details', id: sel }) })
      .then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Could not load the connection'); setD(j) })
      .catch(e => { setErr((e as Error).message); setD(null) })
      .finally(() => setLoading(false))
  }, [sel])

  async function runTest() {
    if (!sel) return
    setTest({ busy: true })
    try {
      const j = await (await fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'test', id: sel }) })).json()
      setTest(j.ok ? { busy: false, ok: true, text: `Connected. The connector answered with ${Array.isArray(j.tools) ? j.tools.length : 0} tools.` } : { busy: false, ok: false, text: j.error || 'The connector did not answer.' })
    } catch (e) { setTest({ busy: false, ok: false, text: (e as Error).message }) }
  }

  const copy = (t: string) => { try { void navigator.clipboard.writeText(t) } catch { /* clipboard unavailable */ } }
  const counts = d ? { allow: d.tools.filter(t => t.decision === 'allow').length, confirm: d.tools.filter(t => t.decision === 'confirm').length } : null
  const shownTools = d ? d.tools.filter(t => !toolFilter || t.name.toLowerCase().includes(toolFilter.toLowerCase()) || t.description.toLowerCase().includes(toolFilter.toLowerCase())) : []

  return (
    <div className="idt-overlay" role="dialog" aria-modal="true" aria-label={`${title} connections`} onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="idt-panel">
        <div className="idt-top">
          <div className="idt-titlewrap">
          {logoId && <ConnectorLogo id={logoId} name={title} height={32} />}
          <div style={{ minWidth: 0 }}>
            <div className="idt-kicker">Industrial connector</div>
            <h2 className="idt-h">{title}</h2>
          </div>
          </div>
          <div className="idt-topactions">
            <a className="idt-link" href={`/docs/${guide}`} target="_blank" rel="noopener noreferrer">Guide</a>
            <Btn size="sm" variant="primary" onClick={onConnect} disabled={!managerReady}>Connect another</Btn>
            <button className="idt-x" onClick={onClose} aria-label="Close">×</button>
          </div>
        </div>

        {conns.length === 0 ? (
          <div className="idt-body"><Alert variant="info">No {title} connection yet. Press Connect another to set one up, or open the guide to see what the site needs to prepare.</Alert></div>
        ) : (
          <div className="idt-body">
            {conns.length > 1 && (
              <div className="idt-tabs" role="tablist">
                {conns.map(c => (
                  <button key={c.id} role="tab" aria-selected={sel === c.id} className={`idt-tab${sel === c.id ? ' on' : ''}`} onClick={() => setSel(c.id)}>{c.label}</button>
                ))}
              </div>
            )}
            {loading && <Spinner />}
            {err && <Alert variant="error">{err}</Alert>}
            {d && !loading && (
              <>
                <div className="idt-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="idt-name">{d.connection.label}</div>
                    <div className="idt-meta">Added {when(d.connection.created_at)} · changed {when(d.connection.updated_at)}{d.connection.protocol_version ? ` · MCP ${d.connection.protocol_version}` : ''}</div>
                  </div>
                  <div className="idt-badges">
                    {!d.connection.enabled && <Badge label="Disabled" color="gray" />}
                    {d.status?.error ? <Badge label="State unknown" color="gray" />
                      : d.status ? <Badge label={d.status.running ? 'Running' : d.status.exists === false ? 'Not found' : (d.status.status || 'Stopped')} color={d.status.running ? 'green' : 'red'} /> : null}
                    {d.connection.drift_pending && <Badge label="Tools changed: review" color="amber" />}
                    {d.connection.policy_state === 'pending' && <Badge label="Tools not reviewed" color="amber" />}
                  </div>
                </div>
                <div className="idt-actions">
                  <Btn size="sm" onClick={runTest} disabled={test?.busy}>{test?.busy ? 'Testing…' : 'Test connection'}</Btn>
                  <Btn size="sm" onClick={() => onEdit(d.connection.id)}>Edit settings</Btn>
                  <Btn size="sm" onClick={() => onToolAccess(d.connection.id)}>Tool access</Btn>
                </div>
                {test && !test.busy && <Alert variant={test.ok ? 'success' : 'error'}>{test.text}</Alert>}

                <section className="idt-sec">
                  <h3>Connects to</h3>
                  {d.targets.length ? (
                    <dl className="idt-dl">{d.targets.map(t => (<div key={t.label}><dt>{t.label}</dt><dd><code>{t.address}</code> <button className="idt-copy" onClick={() => copy(t.address)}>Copy</button></dd></div>))}</dl>
                  ) : <p className="idt-muted">No address saved.</p>}
                </section>

                <section className="idt-sec">
                  <h3>The connector Mosaic runs</h3>
                  <dl className="idt-dl">
                    <div><dt>Mosaic reaches it at</dt><dd><code>{d.connector.endpoint}</code> <button className="idt-copy" onClick={() => copy(d.connector.endpoint)}>Copy</button></dd></div>
                    <div><dt>Protocol</dt><dd>MCP over {d.connector.transport === 'sse' ? 'SSE' : 'streamable HTTP'} · {d.connector.auth}</dd></div>
                    {d.connector.container && <div><dt>Container</dt><dd><code>{d.connector.container}</code>{d.status?.started_at && d.status.running ? ` · running since ${when(d.status.started_at)}` : ''}</dd></div>}
                    {d.connector.image && <div><dt>Image</dt><dd><code className="idt-wrap">{d.connector.image}</code></dd></div>}
                    {d.connector.memory_mb != null && <div><dt>Limits</dt><dd>{d.connector.memory_mb} MB memory · 1 CPU · {d.connector.read_only_fs ? 'read-only filesystem' : 'writable filesystem'} · no host ports · no Linux capabilities</dd></div>}
                  </dl>
                  <p className="idt-muted">The connector runs on Mosaic&apos;s private container network. Nothing outside it can reach this address.</p>
                </section>

                <section className="idt-sec">
                  <h3>Settings</h3>
                  <dl className="idt-dl">
                    {d.settings.filter(f => f.set || f.default).map(f => (
                      <div key={f.key}><dt>{f.label}</dt><dd>{f.secret ? <span className="idt-muted">Set (hidden)</span>
                        : f.set ? (f.value_label ? <>{f.value_label} <span className="idt-muted">({f.value})</span></> : <code className="idt-wrap">{f.value}</code>)
                        : <span className="idt-muted">Default: {f.default}</span>}</dd></div>
                    ))}
                  </dl>
                  {d.settings.some(f => !f.set && !f.default) && <p className="idt-muted">Not set: {d.settings.filter(f => !f.set && !f.default).map(f => f.label).join(', ')}.</p>}
                </section>

                <section className="idt-sec">
                  <div className="idt-sechead">
                    <h3>Tools ({d.tools.length})</h3>
                    {counts && <span className="idt-muted">{counts.allow} allowed · {counts.confirm} need approval · {d.tools.length - counts.allow - counts.confirm} blocked{d.tools_checked_at ? ` · listed ${when(d.tools_checked_at)}` : ''}</span>}
                  </div>
                  {d.tools.length > 8 && <input className="idt-filter" value={toolFilter} onChange={e => setToolFilter(e.target.value)} placeholder="Filter tools…" aria-label="Filter tools" />}
                  {d.tools.length === 0 ? <p className="idt-muted">Not listed yet. Press Test connection, then Tool access.</p> : (
                    <ul className="idt-tools">
                      {shownTools.map(t => (
                        <li key={t.name}>
                          <div className="idt-tname"><code>{t.name}</code><Badge label={DECISION[t.decision]?.label || t.decision} color={DECISION[t.decision]?.color || 'gray'} /></div>
                          {t.description && <div className="idt-tdesc">{t.description}</div>}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section className="idt-sec">
                  <h3>Activity</h3>
                  <dl className="idt-dl">
                    <div><dt>Last 7 days</dt><dd>{d.usage.calls_7d ?? 0} calls{d.usage.failures_7d ? `, ${d.usage.failures_7d} failed` : ''}{d.usage.top_tools_7d?.length ? ` · most used: ${d.usage.top_tools_7d.map(t => `${t.tool} (${t.calls})`).join(', ')}` : ''}</dd></div>
                    <div><dt>Last call</dt><dd>{d.usage.last_call_at ? `${when(d.usage.last_call_at)} · ${d.usage.last_tool}` : 'none yet'}</dd></div>
                    {d.usage.last_failure && <div><dt>Last failure</dt><dd>{when(d.usage.last_failure.at)} · {d.usage.last_failure.tool}{d.usage.last_failure.error ? `: ${d.usage.last_failure.error}` : ''}{d.usage.last_failure.args ? <> <code className="idt-wrap">{d.usage.last_failure.args}</code></> : null}</dd></div>}
                  </dl>
                </section>
              </>
            )}
          </div>
        )}
      </div>
      <style>{IDT_CSS}</style>
    </div>
  )
}

// Microsoft Fabric (and Azure SQL / Synapse) connections are database connections signed in as an Entra service
// principal. The detail view shows what each one reads and how, and runs the same setup checks as the form.
interface DbConn { id: string; label: string; host: string; port: number; database_name: string; username: string; auth_mode?: string | null; tenant_id?: string | null; read_only?: boolean | number; description?: string | null; created_at?: string }
interface FabricStep { id: string; title: string; status: string; detail: string; fix?: string }

export function FabricDetail({ conns, onClose, onConnect, onEdit }: { conns: DbConn[]; onClose: () => void; onConnect: () => void; onEdit: (id: string) => void }) {
  const [sel, setSel] = useState<string | null>(conns[0]?.id || null)
  const [checks, setChecks] = useState<{ busy: boolean; steps?: FabricStep[]; error?: string; summary?: string } | null>(null)
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k) }, [onClose])
  useEffect(() => { setChecks(null) }, [sel])
  const c = conns.find(x => x.id === sel) || null
  const sqlHost = c?.host || ''
  const workspaceId = /^[a-z0-9]{26}-([a-z0-9]{26})\./.exec(sqlHost)?.[1] || null
  async function run() {
    if (!c) return
    setChecks({ busy: true })
    try {
      const r = await fetch('/api/connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'fabric-check', id: c.id, values: {} }) })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error || 'Checks failed to run')
      setChecks({ busy: false, steps: j.result?.steps || [], summary: j.result?.summary })
    } catch (e) { setChecks({ busy: false, error: (e as Error).message }) }
  }
  const copy = (t: string) => { try { void navigator.clipboard.writeText(t) } catch { /* clipboard unavailable */ } }
  const STATUS: Record<string, { label: string; color: 'green' | 'amber' | 'red' | 'gray' }> = { pass: { label: 'Pass', color: 'green' }, warn: { label: 'Check', color: 'amber' }, fail: { label: 'Fix', color: 'red' }, skip: { label: 'Skipped', color: 'gray' } }
  return (
    <div className="idt-overlay" role="dialog" aria-modal="true" aria-label="Microsoft Fabric connections" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="idt-panel">
        <div className="idt-top">
          <div className="idt-titlewrap">
            <ConnectorLogo id="fabric" name="Microsoft Fabric" height={32} />
            <div style={{ minWidth: 0 }}>
              <div className="idt-kicker">Data platform</div>
              <h2 className="idt-h">Microsoft Fabric</h2>
            </div>
          </div>
          <div className="idt-topactions">
            <a className="idt-link" href="/docs/fabric" target="_blank" rel="noopener noreferrer">Guide</a>
            <Btn size="sm" variant="primary" onClick={onConnect}>Connect another</Btn>
            <button className="idt-x" onClick={onClose} aria-label="Close">×</button>
          </div>
        </div>
        <div className="idt-body">
          {conns.length === 0 ? <Alert variant="info">No Fabric connection yet. Press Connect another, or open the guide to see what Entra and Fabric need.</Alert> : (<>
            {conns.length > 1 && <div className="idt-tabs" role="tablist">{conns.map(x => <button key={x.id} role="tab" aria-selected={sel === x.id} className={`idt-tab${sel === x.id ? ' on' : ''}`} onClick={() => setSel(x.id)}>{x.label}</button>)}</div>}
            {c && (<>
              <div className="idt-row">
                <div style={{ minWidth: 0 }}>
                  <div className="idt-name">{c.label}</div>
                  <div className="idt-meta">Added {when(c.created_at)}</div>
                </div>
                <div className="idt-badges">
                  <Badge label={c.read_only ? 'Read-only' : 'Writes allowed'} color={c.read_only ? 'green' : 'amber'} />
                  {c.auth_mode === 'entra_sp' && !c.tenant_id && <Badge label="Tenant ID missing" color="red" />}
                </div>
              </div>
              <div className="idt-actions">
                <Btn size="sm" onClick={run} disabled={checks?.busy}>{checks?.busy ? 'Running checks…' : 'Run setup checks'}</Btn>
                <Btn size="sm" onClick={() => onEdit(c.id)}>Edit settings</Btn>
              </div>
              {checks?.error && <Alert variant="error">{checks.error}</Alert>}
              {checks?.steps && (
                <ul className="idt-tools">
                  {checks.steps.map((st, i) => (
                    <li key={`${st.id}-${i}`}>
                      <div className="idt-tname"><span style={{ fontWeight: 600, color: 'var(--text)', fontSize: 'var(--fs-sm)' }}>{st.title}</span><Badge label={STATUS[st.status]?.label || st.status} color={STATUS[st.status]?.color || 'gray'} /></div>
                      <div className="idt-tdesc">{st.detail}{st.fix ? <> <strong>Fix:</strong> {st.fix}</> : null}</div>
                    </li>
                  ))}
                </ul>
              )}
              <section className="idt-sec">
                <h3>Connects to</h3>
                <dl className="idt-dl">
                  <div><dt>SQL analytics endpoint</dt><dd><code className="idt-wrap">{sqlHost}</code> <button className="idt-copy" onClick={() => copy(sqlHost)}>Copy</button></dd></div>
                  <div><dt>Port</dt><dd>{c.port} (TDS, encrypted)</dd></div>
                  <div><dt>Lakehouse or warehouse</dt><dd><code>{c.database_name}</code></dd></div>
                  {workspaceId && <div><dt>Workspace (from the address)</dt><dd><code className="idt-wrap">{workspaceId}</code></dd></div>}
                </dl>
              </section>
              <section className="idt-sec">
                <h3>How Mosaic signs in</h3>
                <dl className="idt-dl">
                  <div><dt>Method</dt><dd>{c.auth_mode === 'entra_sp' ? 'Microsoft Entra service principal (app login)' : 'SQL login'}</dd></div>
                  {c.auth_mode === 'entra_sp' && <>
                    <div><dt>Application (client) ID</dt><dd><code className="idt-wrap">{c.username || '—'}</code></dd></div>
                    <div><dt>Directory (tenant) ID</dt><dd>{c.tenant_id ? <code className="idt-wrap">{c.tenant_id}</code> : <span className="idt-muted">not set: sign-in cannot work</span>}</dd></div>
                    <div><dt>Client secret</dt><dd><span className="idt-muted">Set (hidden). Entra secrets expire: note the date in Entra → the app → Certificates &amp; secrets.</span></dd></div>
                  </>}
                  <div><dt>Other addresses used</dt><dd><code>login.microsoftonline.com</code>, <code>api.fabric.microsoft.com</code> (443)</dd></div>
                </dl>
              </section>
              <section className="idt-sec">
                <h3>What Mosaic is told it holds</h3>
                {c.description ? <p className="idt-tdesc" style={{ margin: 0 }}>{c.description}</p> : <p className="idt-muted">No description. Add one in Edit settings: Mosaic uses it to send the right questions here.</p>}
              </section>
            </>)}
          </>)}
        </div>
      </div>
      <style>{IDT_CSS}</style>
    </div>
  )
}
