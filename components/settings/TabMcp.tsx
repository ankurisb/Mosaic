import { useState, useEffect } from 'react'
import type { SessionUser } from '@/lib/auth'
import { PageTitle, PageSub, INP, SEL, Btn, Badge, Field, Alert, Spinner, Toggle } from './ui'
import LitmusWizard from './LitmusWizard'
import KepwareChecks, { KepwareCertButton } from './KepwareChecks'
import MaximoChecks, { MaximoCertButton } from './MaximoChecks'

interface McpConn {
  id: string
  label: string
  endpoint_url: string
  transport: string
  description: string | null
  enabled: number | boolean
  has_token: number | boolean
  has_oauth?: number | boolean
  managed?: number | boolean
  catalog_id?: string | null
  sidecar_name?: string | null
  created_at: string
  policy_state?: string | null
  drift_pending?: number | boolean
  protocol_version?: string | null
}

type Decision = 'allow' | 'confirm' | 'block'
interface ReviewTool { name: string; description: string; cls: 'read' | 'write' | 'ot_write' | 'unknown'; reason: string; decision: Decision; drift: 'added' | 'changed' | null }
interface Review {
  id: string; label: string; busy: boolean; saving?: boolean; error?: string; filter: string
  tools?: ReviewTool[]; edits: Record<string, Decision>
  drift?: { added: string[]; changed: string[]; removed: string[]; at: string } | null
  policy_state?: string; protocol_version?: string | null
  limits?: { max_calls_per_min: number; max_concurrency: number; call_timeout_ms: number }
}
const CLS_LABEL: Record<ReviewTool['cls'], { label: string; color: 'green' | 'amber' | 'red' | 'gray' }> = {
  read: { label: 'reads', color: 'green' },
  write: { label: 'changes data', color: 'amber' },
  unknown: { label: 'unclear', color: 'gray' },
  ot_write: { label: 'controls the process', color: 'red' },
}

interface CatalogField { key: string; label: string; secret?: boolean; required?: boolean; placeholder?: string; help?: string; group?: string; options?: string[]; optionLabels?: Record<string, string>; showWhen?: { key: string; in: string[] }; default?: string }
interface CatalogEntry { id: string; name: string; blurb: string; transport: string; color?: string; authNote?: string; guide?: string; certPin?: string; wizard?: string; fields: CatalogField[] }
interface CertInfo { busy?: boolean; error?: string; application_name?: string; application_uri?: string; product_uri?: string; thumbprints?: string[]; endpoints?: Array<{ security_mode: string; security_policy: string; logins: string[]; thumbprint: string | null }> }

const EMPTY = { id: '', label: '', endpoint_url: '', transport: 'http', token: '', description: '', enabled: true, auth_type: 'bearer' as 'none' | 'bearer' | 'oauth', oauth: { token_url: '', client_id: '', client_secret: '', scope: '', audience: '' } }

// The managed (catalog-driven) form: the user fills descriptor fields; Mosaic provisions a sidecar.
interface CatForm { id: string; catalog_id: string; name: string; label: string; values: Record<string, string> }

export default function TabMcp({ user, openCatalog }: { user: SessionUser; openCatalog?: { catalogId: string; editId?: string; reviewId?: string; nonce: number } | null }) {
  const [conns, setConns] = useState<McpConn[] | null>(null)
  const [form, setForm] = useState<typeof EMPTY | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [testResult, setTestResult] = useState<{ ok: boolean; tools?: string[]; error?: string } | null>(null)

  // Managed-server state
  const [catalog, setCatalog] = useState<CatalogEntry[]>([])
  const [certInfo, setCertInfo] = useState<CertInfo | null>(null)
  const [managerReady, setManagerReady] = useState(false)
  const [picking, setPicking] = useState(false)
  const [catForm, setCatForm] = useState<CatForm | null>(null)
  // Per-row connection test (re-check a saved connection on demand).
  const [rowTest, setRowTest] = useState<{ id: string; busy: boolean; ok?: boolean; tools?: string[]; error?: string } | null>(null)
  // Full tool inventory viewer (name + description), opened per connection.
  const [toolsModal, setToolsModal] = useState<{ id: string; label: string; busy: boolean; tools?: { name: string; description: string }[]; error?: string; filter: string } | null>(null)

  const [review, setReview] = useState<Review | null>(null)
  // Asset maps for compute_oee: which tag is the part counter / state / reason per machine.
  const [assetEdit, setAssetEdit] = useState<{ id: string; label: string; text: string; busy: boolean; error?: string } | null>(null)
  async function openAssets(c: McpConn) {
    setAssetEdit({ id: c.id, label: c.label, text: '', busy: true })
    const r = await fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'get-asset-maps', id: c.id }) })
    const d = await r.json().catch(() => ({}))
    const example = [{ name: 'PRESS-77', tags: { count: 'ns=2;s=PRESS-77.PartCount', scrap: 'ns=2;s=PRESS-77.ScrapCount', state: 'ns=2;s=PRESS-77.State', reason: 'ns=2;s=PRESS-77.DownReason' }, states: { running: ['RUNNING', 1], down: ['DOWN', 2], idle: ['IDLE', 0], planned_stop: ['BREAK'] }, ideal_cycle_s: 6 }]
    setAssetEdit({ id: c.id, label: c.label, busy: false, text: JSON.stringify(d.maps?.length ? d.maps : example, null, 2) })
  }
  async function saveAssets() {
    if (!assetEdit) return
    let maps: unknown
    try { maps = JSON.parse(assetEdit.text) } catch { setAssetEdit({ ...assetEdit, error: 'Not valid JSON.' }); return }
    if (!Array.isArray(maps)) { setAssetEdit({ ...assetEdit, error: 'Expected a list of machines: [ { … }, { … } ]' }); return }
    setAssetEdit({ ...assetEdit, busy: true, error: undefined })
    const r = await fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'set-asset-maps', id: assetEdit.id, maps }) })
    const d = await r.json().catch(() => ({}))
    if (!r.ok || !d.ok) { setAssetEdit({ ...assetEdit, busy: false, error: d.error || 'Could not save' }); return }
    setMsg({ ok: true, text: `Machine tag map saved for ${assetEdit.label}.` }); setAssetEdit(null)
  }
  const [paused, setPaused] = useState<boolean | null>(null)
  const isAdmin = user.role === 'admin'
  useEffect(() => {
    fetch('/api/guardrails?type=settings').then(r => r.json()).then(d => setPaused(d?.settings?.mcp_disabled === 'true')).catch(() => setPaused(false))
  }, [])
  async function setPausedAll(v: boolean) {
    setPaused(v)
    await fetch('/api/guardrails', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'update_settings', settings: { mcp_disabled: v ? 'true' : 'false' } }) })
  }

  async function openReview(c: McpConn) {
    setReview({ id: c.id, label: c.label, busy: true, filter: '', edits: {} })
    try {
      const r = await fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'tools-review', id: c.id }) })
      const d = await r.json()
      if (!r.ok || !d.ok) throw new Error(d.error || 'Could not load tools')
      setReview({ id: c.id, label: c.label, busy: false, filter: '', edits: {}, tools: d.tools, drift: d.drift, policy_state: d.policy_state, protocol_version: d.protocol_version, limits: d.limits })
    } catch (e) { setReview({ id: c.id, label: c.label, busy: false, filter: '', edits: {}, error: (e as Error).message }) }
  }
  async function saveReview() {
    if (!review?.tools) return
    setReview({ ...review, saving: true, error: undefined })
    const decisions: Record<string, Decision> = {}
    for (const t of review.tools) decisions[t.name] = review.edits[t.name] ?? t.decision
    try {
      const r = await fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'set-policy', id: review.id, decisions, accept_drift: true }) })
      const d = await r.json()
      if (!r.ok || !d.ok) throw new Error(d.error || 'Could not save')
      if (review.limits) {
        await fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'set-limits', id: review.id, ...review.limits }) })
      }
      setReview(null); setMsg({ ok: true, text: `Tool access saved for ${review.label}.` }); load()
    } catch (e) { setReview({ ...review, saving: false, error: (e as Error).message }) }
  }

  async function load() {
    const r = await fetch('/api/mcp-connections')
    const d = await r.json()
    setConns(Array.isArray(d.mcp_connections) ? d.mcp_connections : [])
  }
  async function loadCatalog() {
    try {
      const r = await fetch('/api/mcp-connections', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'catalog' }),
      })
      const d = await r.json()
      setCatalog(Array.isArray(d.catalog) ? d.catalog : [])
      setManagerReady(!!d.manager_ready)
    } catch { /* non-fatal; managed section just won't show entries */ }
  }
  useEffect(() => { load(); loadCatalog() }, [])

  function catEntry(id?: string | null) { return catalog.find(c => c.id === id) }
  // Opened from Data sources → Industrial connectors: go straight to that connector's form.
  const [openedNonce, setOpenedNonce] = useState(0)
  useEffect(() => {
    if (!openCatalog || openCatalog.nonce === openedNonce || !catalog.length) return
    const target = openCatalog.editId || openCatalog.reviewId
    if (target) {
      // Edit / Tool access for one existing connection (from its detail view).
      const c = conns?.find(x => x.id === target)
      if (!c) return                                  // wait for the list to load
      setOpenedNonce(openCatalog.nonce)
      if (openCatalog.reviewId) openReview(c)
      else { startEditManaged(c); setTimeout(() => { try { document.getElementById('mcp-managed-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' }) } catch { /* no DOM */ } }, 50) }
      return
    }
    if (!managerReady) return
    const e = catEntry(openCatalog.catalogId)
    if (!e) return
    setOpenedNonce(openCatalog.nonce)
    pickEntry(e)
    setTimeout(() => { try { document.getElementById('mcp-managed-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' }) } catch { /* no DOM */ } }, 50)
  }, [openCatalog, catalog, managerReady, conns]) // eslint-disable-line react-hooks/exhaustive-deps

  function startAdd() { setForm({ ...EMPTY }); setTestResult(null); setMsg(null); setPicking(false); setCatForm(null) }
  function startEdit(c: McpConn) {
    setForm({ ...EMPTY, id: c.id, label: c.label, endpoint_url: c.endpoint_url, transport: c.transport, token: '', description: c.description || '', enabled: !!c.enabled, auth_type: c.has_oauth ? 'oauth' : 'bearer' })
    setTestResult(null); setMsg(null); setPicking(false); setCatForm(null)
  }
  function startPick() { setPicking(true); setForm(null); setCatForm(null); setTestResult(null); setMsg(null) }
  async function readCert(endpoint: string, id?: string) {
    setCertInfo({ busy: true })
    try {
      const r = await fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'opcua-cert', endpoint, id: id || undefined }) })
      const d = await r.json()
      setCertInfo(r.ok ? d : { error: d.error || 'Could not read the certificate' })
    } catch (e) { setCertInfo({ error: (e as Error).message }) }
  }
  function pickEntry(e: CatalogEntry) {
    setCertInfo(null)
    setCatForm({ id: '', catalog_id: e.id, name: e.name, label: e.name, values: {} })
    setPicking(false); setTestResult(null); setMsg(null)
  }
  function startEditManaged(c: McpConn) {
    setCertInfo(null)
    const e = catEntry(c.catalog_id)
    setCatForm({ id: c.id, catalog_id: c.catalog_id || '', name: e?.name || c.label, label: c.label, values: {} })
    setForm(null); setPicking(false); setTestResult(null); setMsg(null)
    // Show the saved settings (non-secret values only; secrets stay blank and blank keeps them).
    void (async () => {
      try {
        const d = await (await fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'details', id: c.id }) })).json()
        const vals: Record<string, string> = {}
        for (const f of (d.settings || []) as Array<{ key: string; secret: boolean; set: boolean; value: string | null }>) if (!f.secret && f.set && f.value != null) vals[f.key] = f.value
        setCatForm(prev => prev && prev.id === c.id ? { ...prev, values: { ...vals, ...prev.values } } : prev)
      } catch { /* the form still works blank: blank keeps the stored value */ }
    })()
  }

  async function save() {
    if (!form) return
    setBusy(true); setMsg(null)
    try {
      const action = form.id ? 'update' : 'create'
      const r = await fetch('/api/mcp-connections', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...form, oauth: form.auth_type === 'oauth' && form.oauth.token_url ? form.oauth : undefined, token: form.auth_type === 'bearer' ? form.token : '' }),
      })
      const d = await r.json()
      if (!r.ok) throw new Error(d.error || 'Save failed')
      setForm(null); await load()
      setMsg({ ok: true, text: action === 'create' ? 'MCP connection added.' : 'Saved.' })
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }) }
    finally { setBusy(false) }
  }

  async function test() {
    if (!form) return
    setBusy(true); setTestResult(null)
    try {
      const r = await fetch('/api/mcp-connections', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'test', id: form.id || undefined, endpoint_url: form.endpoint_url, token: form.auth_type === 'bearer' ? (form.token || undefined) : undefined, oauth: form.auth_type === 'oauth' && form.oauth.token_url ? form.oauth : undefined, transport: form.transport || 'http' }),
      })
      setTestResult(await r.json())
    } catch (e) { setTestResult({ ok: false, error: (e as Error).message }) }
    finally { setBusy(false) }
  }

  // Provision (or re-provision) a managed sidecar from the descriptor form.
  async function saveManaged() {
    if (!catForm) return
    const entry = catEntry(catForm.catalog_id)
    if (!entry) { setMsg({ ok: false, text: 'Unknown server type.' }); return }
    setBusy(true); setMsg(null); setTestResult(null)
    try {
      const action = catForm.id ? 'managed-update' : 'provision'
      const r = await fetch('/api/mcp-connections', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, id: catForm.id || undefined, catalog_id: catForm.catalog_id, label: catForm.label, values: catForm.values }),
      })
      const d = await r.json()
      if (!r.ok) throw new Error(d.error || 'Provisioning failed')
      // Confirm the freshly started sidecar actually serves tools. A just-started server
      // (ThingsBoard, etc.) can take ~30–60s to boot, so an immediate failure here is NOT
      // a real failure — tell the user to re-test rather than reporting it as broken.
      let tools: number | null = null
      if (d.endpoint_url) {
        try {
          const t = await fetch('/api/mcp-connections', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'test', endpoint_url: d.endpoint_url, transport: entry.transport }),
          })
          const tr = await t.json()
          if (tr.ok) tools = (tr.tools?.length ?? 0)
        } catch { /* best-effort; row Test covers the retry */ }
      }
      const newId = d.id as string | undefined
      setCatForm(null); await load()
      if (tools != null) {
        setMsg({ ok: true, text: `${entry.name} ${catForm.id ? 'updated' : 'provisioned'} and connected — ${tools} tool${tools === 1 ? '' : 's'} available.` })
      } else {
        setMsg({ ok: true, text: `${entry.name} ${catForm.id ? 'updated' : 'provisioned'}. The server can take up to a minute to start — press Test on the connection below to confirm it’s serving tools.` })
        // Kick off a row test so the result appears without the user having to click.
        if (newId) setTimeout(() => testRow({ id: newId } as McpConn), 1500)
      }
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }) }
    finally { setBusy(false) }
  }

  // Re-test a saved connection by id (works for managed and custom alike — the route
  // loads the stored endpoint + transport + token). Useful because a freshly provisioned
  // server (ThingsBoard, etc.) can take ~30–60s to boot before it serves tools.
  async function testRow(c: McpConn) {
    setRowTest({ id: c.id, busy: true })
    try {
      const r = await fetch('/api/mcp-connections', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'test', id: c.id }),
      })
      const d = await r.json()
      setRowTest({ id: c.id, busy: false, ok: !!d.ok, tools: d.tools, error: d.error })
    } catch (e) { setRowTest({ id: c.id, busy: false, ok: false, error: (e as Error).message }) }
  }

  // Open the full tool list (name + description) for a connection.
  async function openTools(c: McpConn) {
    setToolsModal({ id: c.id, label: c.label, busy: true, filter: '' })
    try {
      const r = await fetch('/api/mcp-connections', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'list-tools', id: c.id }),
      })
      const d = await r.json()
      if (!r.ok || !d.ok) throw new Error(d.error || 'Could not list tools')
      setToolsModal({ id: c.id, label: c.label, busy: false, tools: d.tools || [], filter: '' })
    } catch (e) { setToolsModal({ id: c.id, label: c.label, busy: false, error: (e as Error).message, filter: '' }) }
  }

  async function remove(c: McpConn) {
    if (!confirm(c.managed ? `Delete “${c.label}” and stop its server?` : 'Delete this MCP connection?')) return
    await fetch('/api/mcp-connections', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'delete', id: c.id }),
    })
    await load()
  }

  const anyForm = !!form || !!catForm || picking

  return (
    <div>
      <PageTitle>MCP servers</PageTitle>
      <PageSub>Connect data sources exposed over the Model Context Protocol. Provision a server Mosaic manages for you, or point at an existing MCP endpoint. Connecting Inductive Automation Ignition? Follow the <a href="/docs/ignition" style={{ color: 'var(--blue-t)', textDecoration: 'none' }}>Connect Ignition guide</a>.</PageSub>

      {msg && <Alert variant={msg.ok ? 'success' : 'error'}>{msg.text}</Alert>}

      {/* ── Catalog picker ─────────────────────────────────────── */}
      {picking && (
        <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: 20, marginBottom: 20, boxShadow: 'var(--shadow)' }}>
          <div style={{ fontSize: 'var(--fs-lg)', fontWeight: 600, marginBottom: 4, color: 'var(--text)' }}>Add a managed server</div>
          <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginBottom: 16 }}>Mosaic starts and runs the server for you — just enter your credentials.</div>
          {!managerReady && (
            <div style={{ marginBottom: 14 }}>
              <Alert variant="info">Managed servers aren&apos;t enabled on this install. They are part of Mosaic Enterprise (the installer turns them on); an administrator can also enable the <code>managed-mcp</code> compose profile with an <code>MCP_MANAGER_TOKEN</code> in <code>.env</code>. You can still add a custom MCP connection to an endpoint you run yourself.</Alert>
            </div>
          )}
          {catalog.length === 0 ? (
            <Alert variant="info">No managed server types are available.</Alert>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 12 }}>
              {catalog.map(e => (
                <button key={e.id} onClick={() => pickEntry(e)} disabled={!managerReady}
                  style={{ textAlign: 'left', background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: 14, cursor: managerReady ? 'pointer' : 'not-allowed', opacity: managerReady ? 1 : 0.6, color: 'var(--text)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                    <span style={{ width: 10, height: 10, borderRadius: '50%', background: e.color || 'var(--accent)', display: 'inline-block' }} />
                    <span style={{ fontSize: 'var(--fs-lg)', fontWeight: 600 }}>{e.name}</span>
                  </div>
                  <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', lineHeight: 1.4 }}>{e.blurb}</div>
                </button>
              ))}
            </div>
          )}
          <div style={{ marginTop: 16 }}>
            <Btn onClick={() => setPicking(false)}>Cancel</Btn>
          </div>
        </div>
      )}

      {/* ── Managed (descriptor-driven) form ───────────────────── */}
      {catForm && (() => {
        const entry = catEntry(catForm.catalog_id)
        if (!entry) return null
        return (
          <div id="mcp-managed-form" style={{ scrollMarginTop: 16, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: 20, marginBottom: 20, boxShadow: 'var(--shadow)' }}>
            <div style={{ fontSize: 'var(--fs-lg)', fontWeight: 600, marginBottom: 4, color: 'var(--text)' }}>{catForm.id ? `Edit ${entry.name}` : `Set up ${entry.name}`}</div>
            <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginBottom: 16 }}>{entry.blurb}{entry.guide && <> <a href={entry.guide} target="_blank" rel="noreferrer" style={{ color: 'var(--blue-t)', textDecoration: 'none' }}>Open the setup guide</a></>}</div>
            {entry.wizard === 'litmus' ? (
              <LitmusWizard form={catForm} setForm={setCatForm} onSave={saveManaged} saving={busy} testResult={testResult} onCancel={() => { setCatForm(null); setTestResult(null) }} />
            ) : (<>
            <Field label="Name">
              <input style={INP} value={catForm.label} onChange={e => setCatForm({ ...catForm, label: e.target.value })} placeholder={entry.name} />
            </Field>
            {entry.authNote && (
              <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '8px 10px', marginBottom: 14 }}>{entry.authNote}{entry.guide && <> <a href={entry.guide} target="_blank" rel="noreferrer" style={{ color: 'var(--blue-t)', textDecoration: 'none' }}>Open the setup guide</a></>}</div>
            )}
            {(() => { const vis = entry.fields.filter(f => {
              if (!f.showWhen) return true
              const ctl = catForm.values[f.showWhen.key]
              // Editing: the stored choice is not sent to the browser, so until one is picked show every option's fields (blank = keep).
              if (catForm.id && (ctl == null || ctl === '')) return true
              return f.showWhen.in.includes(String(ctl ?? entry.fields.find(x => x.key === f.showWhen!.key)?.default ?? '').trim())
            })
            const render = (f: CatalogField) => (
              <Field key={f.key} label={f.label + (f.required ? ' *' : '')}>
                {f.options ? (
                  <select style={INP} value={catForm.values[f.key] ?? (catForm.id ? '' : (f.default ?? ''))} onChange={e => setCatForm({ ...catForm, values: { ...catForm.values, [f.key]: e.target.value } })}>
                    {catForm.id && <option value="">(keep current)</option>}
                    {f.options.map(o => <option key={o} value={o}>{f.optionLabels?.[o] || o || (f.placeholder || 'default')}</option>)}
                  </select>
                ) : (
                  <input style={INP} type={f.secret ? 'password' : 'text'}
                    value={catForm.values[f.key] || ''}
                    onChange={e => setCatForm({ ...catForm, values: { ...catForm.values, [f.key]: e.target.value } })}
                    placeholder={(f.secret || catForm.id) && catForm.id ? 'Leave blank to keep existing' : (f.placeholder || '')} />
                )}
                {f.help && <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text3)', marginTop: 4 }}>{f.help}</div>}
                {entry.certPin === 'cdf' && f.key === 'CDF_CERT_SHA256' && (
                  <MaximoCertButton kind="cdf" id={catForm.id} values={catForm.values} onUse={t => setCatForm({ ...catForm, values: { ...catForm.values, CDF_CERT_SHA256: t } })} />
                )}
                {entry.certPin === 'ih' && f.key === 'IH_CERT_SHA256' && (
                  <MaximoCertButton kind="ih" id={catForm.id} values={catForm.values} onUse={t => setCatForm({ ...catForm, values: { ...catForm.values, IH_CERT_SHA256: t } })} />
                )}
                {entry.certPin === 'pi' && f.key === 'PI_CERT_SHA256' && (
                  <MaximoCertButton kind="pi" id={catForm.id} values={catForm.values} onUse={t => setCatForm({ ...catForm, values: { ...catForm.values, PI_CERT_SHA256: t } })} />
                )}
                {entry.certPin === 'maximo' && f.key === 'MAXIMO_CERT_SHA256' && (
                  <MaximoCertButton id={catForm.id} values={catForm.values} onUse={t => setCatForm({ ...catForm, values: { ...catForm.values, MAXIMO_CERT_SHA256: t } })} />
                )}
                {entry.certPin === 'kepware' && f.key === 'KEPWARE_CONFIG_CERT_SHA256' && (
                  <KepwareCertButton id={catForm.id} values={catForm.values} onUse={t => setCatForm({ ...catForm, values: { ...catForm.values, KEPWARE_CONFIG_CERT_SHA256: t } })} />
                )}
                {(entry.certPin === 'opcua' || entry.certPin === 'kepware') && f.key === 'OPCUA_CERT_THUMBPRINT' && (
                  <div style={{ marginTop: 8 }}>
                    <Btn size="sm" disabled={!!certInfo?.busy} onClick={() => readCert(catForm.values.OPCUA_ENDPOINT || '', catForm.id)}>{certInfo?.busy ? 'Reading…' : 'Read server certificate'}</Btn>
                    {certInfo?.error && <div style={{ marginTop: 8 }}><Alert variant="error">{certInfo.error}</Alert></div>}
                    {certInfo?.thumbprints && (
                      <div style={{ marginTop: 8, fontSize: 'var(--fs-sm)', color: 'var(--text2)', background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '10px 12px' }}>
                        <div><strong>{certInfo.application_name || 'OPC UA server'}</strong> <span style={{ color: 'var(--text3)' }}>{certInfo.application_uri}</span></div>
                        {certInfo.product_uri && <div style={{ color: 'var(--text3)' }}>{certInfo.product_uri}</div>}
                        <div style={{ marginTop: 6, color: 'var(--text3)' }}>Security offered: {[...new Set((certInfo.endpoints || []).map(e => `${e.security_mode}${e.security_policy && e.security_policy !== 'None' ? ` (${e.security_policy})` : ''}`))].join(', ') || 'none'}; logins: {[...new Set((certInfo.endpoints || []).flatMap(e => e.logins))].join(', ') || 'none'}</div>
                        {certInfo.thumbprints.length === 0 && <div style={{ marginTop: 6 }}>The server presented no certificate.</div>}
                        {certInfo.thumbprints.map(t => (
                          <div key={t} style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                            <code style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-sm)', wordBreak: 'break-all', color: 'var(--text)' }}>{t.match(/.{2}/g)?.join(':')}</code>
                            <Btn size="sm" variant="primary" onClick={() => setCatForm({ ...catForm, values: { ...catForm.values, OPCUA_CERT_THUMBPRINT: t } })}>Use this certificate</Btn>
                          </div>
                        ))}
                        <div style={{ marginTop: 8, color: 'var(--text3)' }}>Check this thumbprint against the certificate shown on the OPC UA server before using it. Mosaic will refuse to connect if it ever changes.</div>
                      </div>
                    )}
                  </div>
                )}
              </Field>
            )
            const adv = vis.filter(f => f.group === 'advanced')
            return (<>
              {vis.filter(f => f.group !== 'advanced').map(render)}
              {adv.length > 0 && (
                <details style={{ margin: '4px 0 14px', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '8px 12px', background: 'var(--surface2)' }}>
                  <summary style={{ cursor: 'pointer', fontSize: 'var(--fs-md)', color: 'var(--text2)', fontWeight: 500 }}>Advanced settings <span style={{ color: 'var(--text4)', fontWeight: 400 }}>({adv.length}, optional)</span></summary>
                  <div style={{ marginTop: 12 }}>{adv.map(render)}</div>
                </details>
              )}
            </>)
            })()}

            {testResult && (
              <div style={{ marginTop: 8, marginBottom: 12 }}>
                {testResult.ok
                  ? <Alert variant="success">Connected — {testResult.tools?.length || 0} tool{testResult.tools?.length === 1 ? '' : 's'} available.</Alert>
                  : <Alert variant="error">Server started but the connection test failed: {testResult.error}</Alert>}
              </div>
            )}

            {entry.wizard === 'kepware' && <KepwareChecks id={catForm.id} values={catForm.values} site={catForm.label} />}
            {entry.wizard === 'maximo' && <MaximoChecks id={catForm.id} values={catForm.values} site={catForm.label} />}
            {entry.wizard === 'pi' && <MaximoChecks kind="pi" id={catForm.id} values={catForm.values} site={catForm.label} />}
            {entry.wizard === 'cdf' && <MaximoChecks kind="cdf" catalogId={entry.id} id={catForm.id} values={catForm.values} site={catForm.label} />}
            {entry.wizard === 'ih' && <MaximoChecks kind="ih" id={catForm.id} values={catForm.values} site={catForm.label} onApply={v => setCatForm({ ...catForm, values: { ...catForm.values, ...v } })} />}
            <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
              <Btn variant="primary" onClick={saveManaged} disabled={busy || !catForm.label}>{busy ? (catForm.id ? 'Updating…' : 'Provisioning…') : (catForm.id ? 'Update & restart' : 'Provision & connect')}</Btn>
              <Btn onClick={() => { setCatForm(null); setTestResult(null) }}>Cancel</Btn>
            </div>
            </>)}
          </div>
        )
      })()}

      {/* ── Custom (manual) form ───────────────────────────────── */}
      {form && (
        <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: 20, marginBottom: 20, boxShadow: 'var(--shadow)' }}>
          <div style={{ fontSize: 'var(--fs-lg)', fontWeight: 600, marginBottom: 16, color: 'var(--text)' }}>{form.id ? 'Edit MCP connection' : 'New custom MCP connection'}</div>
          <Field label="Name">
            <input style={INP} value={form.label} onChange={e => setForm({ ...form, label: e.target.value })} placeholder="e.g. Plant historian MCP" />
          </Field>
          <Field label="Transport">
            <select style={INP} value={form.transport || 'http'} onChange={e => setForm({ ...form, transport: e.target.value })}>
              <option value="http">Streamable HTTP — one URL, modern servers (default)</option>
              <option value="sse">HTTP + SSE — GET /sse stream (Spring AI, ThingsBoard, legacy servers)</option>
              <option value="stdio">stdio — run the server as a local command</option>
            </select>
            <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text3)', marginTop: 4 }}>
              {form.transport === 'sse'
                ? 'Point at the server’s SSE URL (e.g. http://host:8000/sse). Mosaic reads the message endpoint from the stream.'
                : form.transport === 'stdio'
                ? 'A launcher command run on the Mosaic host (docker / npx / node / uvx / python). Mosaic speaks JSON-RPC over stdin/stdout.'
                : 'A single endpoint that accepts JSON-RPC over POST.'}
            </div>
          </Field>
          <Field label={form.transport === 'stdio' ? 'Launch command' : 'Endpoint URL'}>
            <input style={INP} value={form.endpoint_url} onChange={e => setForm({ ...form, endpoint_url: e.target.value })}
              placeholder={form.transport === 'stdio' ? 'docker run -i --rm -e THINGSBOARD_URL -e THINGSBOARD_API_KEY thingsboard/mcp' : form.transport === 'sse' ? 'http://host:8000/sse' : 'https://mcp.internal:8080/rpc'} />
          </Field>
          {form.transport !== 'stdio' && (
            <Field label="Authentication">
              <select style={SEL} value={form.auth_type} onChange={e => setForm({ ...form, auth_type: e.target.value as typeof form.auth_type })}>
                <option value="none">None</option>
                <option value="bearer">Bearer token</option>
                <option value="oauth">OAuth 2.0 client credentials (renews automatically)</option>
              </select>
            </Field>
          )}
          {form.transport !== 'stdio' && form.auth_type === 'bearer' && (
            <Field label="Bearer token">
              <input style={INP} type="password" value={form.token} onChange={e => setForm({ ...form, token: e.target.value })} placeholder={form.id ? 'Leave blank to keep existing' : 'Auth token'} />
            </Field>
          )}
          {form.transport !== 'stdio' && form.auth_type === 'oauth' && (<>
            <Field label="Token URL" hint="The identity provider's token endpoint, e.g. https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token">
              <input style={INP} value={form.oauth.token_url} onChange={e => setForm({ ...form, oauth: { ...form.oauth, token_url: e.target.value } })} placeholder={form.id && form.auth_type === 'oauth' ? 'Leave blank to keep the saved OAuth settings' : 'https://…/oauth2/token'} />
            </Field>
            <Field label="Client ID"><input style={INP} value={form.oauth.client_id} onChange={e => setForm({ ...form, oauth: { ...form.oauth, client_id: e.target.value } })} /></Field>
            <Field label="Client secret"><input style={INP} type="password" value={form.oauth.client_secret} onChange={e => setForm({ ...form, oauth: { ...form.oauth, client_secret: e.target.value } })} placeholder={form.id ? 'Leave blank to keep existing' : ''} /></Field>
            <Field label="Scope (optional)"><input style={INP} value={form.oauth.scope} onChange={e => setForm({ ...form, oauth: { ...form.oauth, scope: e.target.value } })} placeholder="e.g. https://<cluster>.cognitedata.com/.default" /></Field>
            <Field label="Audience (optional)"><input style={INP} value={form.oauth.audience} onChange={e => setForm({ ...form, oauth: { ...form.oauth, audience: e.target.value } })} /></Field>
          </>)}
          <Field label="Description (optional)">
            <input style={INP} value={form.description} onChange={e => setForm({ ...form, description: e.target.value })} placeholder="What this server exposes" />
          </Field>

          {testResult && (
            <div style={{ marginTop: 8, marginBottom: 12 }}>
              {testResult.ok
                ? <Alert variant="success">Reachable — {testResult.tools?.length || 0} tool{testResult.tools?.length === 1 ? '' : 's'}{testResult.tools?.length ? `: ${testResult.tools.slice(0, 8).join(', ')}${testResult.tools.length > 8 ? '…' : ''}` : ''}</Alert>
                : <Alert variant="error">Test failed: {testResult.error}</Alert>}
            </div>
          )}

          <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
            <Btn variant="primary" onClick={save} disabled={busy || !form.label || !form.endpoint_url}>{busy ? 'Saving…' : (form.id ? 'Save' : 'Add')}</Btn>
            <Btn onClick={test} disabled={busy || !form.endpoint_url}>Test connection</Btn>
            <Btn onClick={() => { setForm(null); setTestResult(null) }}>Cancel</Btn>
          </div>
        </div>
      )}

      {isAdmin && paused !== null && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px', marginBottom: 16, background: paused ? 'var(--red-bg)' : 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 'var(--fs-md)', fontWeight: 600, color: paused ? 'var(--red-t)' : 'var(--text)' }}>{paused ? 'All MCP connections are paused' : 'Pause all MCP connections'}</div>
            <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 2 }}>Stops every MCP tool call immediately, for chat, agents and digests. Use it if a server misbehaves.</div>
          </div>
          <Toggle on={paused} onChange={setPausedAll} />
        </div>
      )}

      {/* Entry actions */}
      {!anyForm && (
        <div style={{ display: 'flex', gap: 10, marginBottom: 16 }}>
          <Btn variant="primary" onClick={startPick}>+ Add managed server</Btn>
          <Btn onClick={startAdd}>Add custom connection</Btn>
        </div>
      )}

      {/* List */}
      {conns === null ? (
        <div style={{ padding: 24, textAlign: 'center' }}><Spinner size={16} /></div>
      ) : conns.length === 0 ? (
        <Alert variant="info">No MCP connections yet. Add a managed server, or connect a custom endpoint.</Alert>
      ) : (
        <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', overflow: 'hidden', boxShadow: 'var(--shadow)' }}>
          {conns.map((c, i) => (
            <div key={c.id} style={{ borderTop: i > 0 ? '1px solid var(--border)' : 'none' }}>
              <div className="ds-row" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '14px 18px' }}>
                <div className="ds-main" style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 'var(--fs-lg)', fontWeight: 500, color: 'var(--text)' }}>{c.label}</span>
                    {c.managed ? <Badge label="managed" /> : null}
                    {!c.enabled && <Badge label="disabled" />}
                    {c.has_oauth ? <Badge label="oauth" /> : c.has_token ? <Badge label="auth" /> : null}
                    {c.drift_pending ? <Badge label="tools changed — review" color="red" /> : c.policy_state === 'pending' ? <Badge label="tools need review" color="amber" /> : null}
                  </div>
                  <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{c.managed ? (c.description || catEntry(c.catalog_id)?.blurb || 'Managed server') : `${c.endpoint_url}${c.description ? ` · ${c.description}` : ''}`}</div>
                </div>
                <div className="ds-actions" style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                {isAdmin && <Btn onClick={() => openReview(c)}>Tool access</Btn>}
                {isAdmin && <Btn onClick={() => openAssets(c)}>Machine tags</Btn>}
                <Btn onClick={() => testRow(c)} disabled={rowTest?.id === c.id && rowTest.busy}>{rowTest?.id === c.id && rowTest.busy ? 'Testing…' : 'Test'}</Btn>
                <Btn onClick={() => c.managed ? startEditManaged(c) : startEdit(c)}>Edit</Btn>
                <Btn onClick={() => remove(c)}>Delete</Btn>
                </div>
              </div>
              {rowTest?.id === c.id && !rowTest.busy && (
                <div style={{ padding: '0 18px 14px' }}>
                  {rowTest.ok
                    ? <div>
                        <Alert variant="success">Connected — {rowTest.tools?.length || 0} tool{rowTest.tools?.length === 1 ? '' : 's'}{rowTest.tools?.length ? `: ${rowTest.tools.slice(0, 8).join(', ')}${rowTest.tools.length > 8 ? '…' : ''}` : ''}</Alert>
                        {(rowTest.tools?.length || 0) > 0 && (
                          <div style={{ marginTop: 8 }}>
                            <Btn size="sm" onClick={() => openTools(c)}>View all {rowTest.tools?.length} tools</Btn>
                          </div>
                        )}
                      </div>
                    : <Alert variant="error">{c.managed ? 'Not responding yet. A just-provisioned server can take up to a minute to boot — wait and press Test again. ' : ''}{rowTest.error ? `(${rowTest.error})` : ''}</Alert>}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* ── Machine tag maps (for OEE computed in code) ─────────── */}
      {assetEdit && (
        <div onClick={() => !assetEdit.busy && setAssetEdit(null)} style={{ position: 'fixed', inset: 0, background: 'var(--overlay)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}>
          <div onClick={e => e.stopPropagation()} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', boxShadow: 'var(--shadow)', width: 'min(760px, 100%)', maxHeight: '88vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border)' }}>
              <div style={{ fontSize: 'var(--fs-lg)', fontWeight: 600, color: 'var(--text)' }}>{assetEdit.label} — machine tags</div>
              <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 3, lineHeight: 1.5 }}>For each machine: the cumulative part counter, optional scrap counter, the state tag and its values for running / down / idle / planned stop, the downtime-reason tag and the ideal cycle time in seconds per part. Mosaic then computes OEE and downtime from the tag history in code, not by estimation.</div>
            </div>
            <textarea value={assetEdit.text} onChange={e => setAssetEdit({ ...assetEdit, text: e.target.value })} spellCheck={false} aria-label="Machine tag map (JSON)"
              style={{ ...INP, flex: 1, minHeight: 320, margin: 16, width: 'auto', fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-sm)', lineHeight: 1.5, resize: 'vertical' }} />
            {assetEdit.error && <div style={{ padding: '0 20px 12px' }}><Alert variant="error">{assetEdit.error}</Alert></div>}
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', padding: '12px 20px', borderTop: '1px solid var(--border)' }}>
              <Btn onClick={() => setAssetEdit(null)} disabled={assetEdit.busy}>Cancel</Btn>
              <Btn variant="primary" onClick={saveAssets} disabled={assetEdit.busy}>{assetEdit.busy ? 'Saving…' : 'Save'}</Btn>
            </div>
          </div>
        </div>
      )}

      {/* ── Tool access review ─────────────────────────────────── */}
      {review && (() => {
        const all = review.tools || []
        const q = review.filter.trim().toLowerCase()
        const shown = q ? all.filter(t => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)) : all
        const dec = (t: ReviewTool): Decision => review.edits[t.name] ?? t.decision
        const counts = { allow: all.filter(t => dec(t) === 'allow').length, confirm: all.filter(t => dec(t) === 'confirm').length }
        const setAllReads = () => { const e = { ...review.edits }; for (const t of all) if (t.cls === 'read') e[t.name] = 'allow'; setReview({ ...review, edits: e }) }
        return (
          <div onClick={() => !review.saving && setReview(null)} style={{ position: 'fixed', inset: 0, background: 'var(--overlay)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}>
            <div onClick={e => e.stopPropagation()} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', boxShadow: 'var(--shadow)', width: 'min(820px, 100%)', maxHeight: '88vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border)' }}>
                <div style={{ fontSize: 'var(--fs-lg)', fontWeight: 600, color: 'var(--text)' }}>{review.label} — tool access</div>
                <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 3, lineHeight: 1.5 }}>
                  Mosaic can only use tools you allow here. Tools that change data always need a person&apos;s approval and never run from chat. Tools that control the process (writing tags, setpoints, PLC logic) are always blocked.
                  {review.protocol_version ? ` Server protocol ${review.protocol_version}.` : ''}
                </div>
              </div>
              {review.busy ? <div style={{ padding: 40, textAlign: 'center' }}><Spinner size={16} /></div>
              : review.error && !review.tools ? <div style={{ padding: 20 }}><Alert variant="error">{review.error}</Alert></div>
              : (<>
                {review.drift && (review.drift.added.length + review.drift.changed.length > 0) && (
                  <div style={{ padding: '12px 20px 0' }}><Alert variant="warning">This server changed its tools{review.drift.added.length ? ` — added: ${review.drift.added.join(', ')}` : ''}{review.drift.changed.length ? ` — changed: ${review.drift.changed.join(', ')}` : ''}{review.drift.removed.length ? ` — removed: ${review.drift.removed.join(', ')}` : ''}. New and changed tools are blocked until you save this review.</Alert></div>
                )}
                {review.policy_state === 'pending' && <div style={{ padding: '12px 20px 0' }}><Alert variant="info">Nothing on this server can be used yet. Choose which tools to allow, then save.</Alert></div>}
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', padding: '12px 20px', borderBottom: '1px solid var(--border)' }}>
                  <input style={{ ...INP, flex: '1 1 220px', width: 'auto' }} value={review.filter} onChange={e => setReview({ ...review, filter: e.target.value })} placeholder="Filter tools…" />
                  <Btn size="sm" onClick={setAllReads}>Allow all read tools</Btn>
                  <span style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)' }}>{counts.allow} allowed · {counts.confirm} need approval · {all.length - counts.allow - counts.confirm} blocked</span>
                </div>
                <div style={{ overflowY: 'auto', flex: 1, minHeight: 0 }}>
                  {shown.map((t, i) => {
                    const cl = CLS_LABEL[t.cls]
                    return (
                      <div key={t.name} style={{ display: 'flex', gap: 12, alignItems: 'flex-start', padding: '10px 20px', borderTop: i > 0 ? '1px solid var(--border)' : 'none', flexWrap: 'wrap' }}>
                        <div style={{ flex: '1 1 300px', minWidth: 0 }}>
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 'var(--fs-md)', fontWeight: 600, color: 'var(--text)', fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}>{t.name}</span>
                            <Badge label={cl.label} color={cl.color} />
                            {t.drift && <Badge label={t.drift === 'added' ? 'new' : 'changed'} color="red" />}
                          </div>
                          {t.description && <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 3, lineHeight: 1.45 }}>{t.description}</div>}
                          <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text4)', marginTop: 2 }}>{t.reason}</div>
                        </div>
                        {t.cls === 'ot_write'
                          ? <span style={{ fontSize: 'var(--fs-sm)', color: 'var(--red-t)', fontWeight: 600, paddingTop: 4 }}>Always blocked</span>
                          : <select aria-label={`Access for ${t.name}`} value={dec(t)} onChange={e => setReview({ ...review, edits: { ...review.edits, [t.name]: e.target.value as Decision } })} style={{ ...SEL, width: 190 }}>
                              {t.cls === 'read' && <option value="allow">Allow</option>}
                              <option value="confirm">Needs approval each time</option>
                              <option value="block">Block</option>
                            </select>}
                      </div>
                    )
                  })}
                </div>
                {review.limits && (
                  <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', padding: '12px 20px', borderTop: '1px solid var(--border)', alignItems: 'flex-end' }}>
                    <label style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)' }}>Calls per minute<input type="number" min={1} max={600} style={{ ...INP, width: 110, display: 'block', marginTop: 4 }} value={review.limits.max_calls_per_min} onChange={e => setReview({ ...review, limits: { ...review.limits!, max_calls_per_min: Number(e.target.value) } })} /></label>
                    <label style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)' }}>At the same time<input type="number" min={1} max={8} style={{ ...INP, width: 110, display: 'block', marginTop: 4 }} value={review.limits.max_concurrency} onChange={e => setReview({ ...review, limits: { ...review.limits!, max_concurrency: Number(e.target.value) } })} /></label>
                    <label style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)' }}>Timeout (seconds)<input type="number" min={5} max={300} style={{ ...INP, width: 110, display: 'block', marginTop: 4 }} value={Math.round(review.limits.call_timeout_ms / 1000)} onChange={e => setReview({ ...review, limits: { ...review.limits!, call_timeout_ms: Number(e.target.value) * 1000 } })} /></label>
                    <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--text4)', flex: '1 1 200px' }}>Keeps Mosaic from overloading a historian or SCADA server.</span>
                  </div>
                )}
                {review.error && <div style={{ padding: '0 20px 12px' }}><Alert variant="error">{review.error}</Alert></div>}
                <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', padding: '12px 20px', borderTop: '1px solid var(--border)' }}>
                  <Btn onClick={() => setReview(null)} disabled={review.saving}>Cancel</Btn>
                  <Btn variant="primary" onClick={saveReview} disabled={review.saving}>{review.saving ? 'Saving…' : 'Save tool access'}</Btn>
                </div>
              </>)}
            </div>
          </div>
        )
      })()}

      {/* ── Tool inventory modal ───────────────────────────────── */}
      {toolsModal && (() => {
        const all = toolsModal.tools || []
        const q = toolsModal.filter.trim().toLowerCase()
        const shown = q ? all.filter(t => t.name.toLowerCase().includes(q) || (t.description || '').toLowerCase().includes(q)) : all
        return (
          <div onClick={() => setToolsModal(null)}
            style={{ position: 'fixed', inset: 0, background: 'var(--overlay)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 24 }}>
            <div onClick={e => e.stopPropagation()}
              style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', boxShadow: 'var(--shadow)', width: 'min(720px, 100%)', maxHeight: '80vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '16px 20px', borderBottom: '1px solid var(--border)' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 'var(--fs-lg)', fontWeight: 600, color: 'var(--text)' }}>{toolsModal.label} — tools</div>
                  {!toolsModal.busy && !toolsModal.error && <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 2 }}>{all.length} tool{all.length === 1 ? '' : 's'} exposed{q ? ` · ${shown.length} match${shown.length === 1 ? '' : 'es'}` : ''}</div>}
                </div>
                <Btn size="sm" onClick={() => setToolsModal(null)}>Close</Btn>
              </div>
              {toolsModal.busy ? (
                <div style={{ padding: 40, textAlign: 'center' }}><Spinner size={16} /></div>
              ) : toolsModal.error ? (
                <div style={{ padding: 20 }}><Alert variant="error">{toolsModal.error}</Alert></div>
              ) : (
                <>
                  <div style={{ padding: '12px 20px', borderBottom: '1px solid var(--border)' }}>
                    <input style={INP} value={toolsModal.filter} onChange={e => setToolsModal({ ...toolsModal, filter: e.target.value })} placeholder="Filter tools by name or description…" />
                  </div>
                  <div style={{ overflowY: 'auto', padding: '4px 0' }}>
                    {shown.length === 0 ? (
                      <div style={{ padding: 20 }}><Alert variant="info">No tools match “{toolsModal.filter}”.</Alert></div>
                    ) : shown.map((t, i) => (
                      <div key={t.name} style={{ padding: '10px 20px', borderTop: i > 0 ? '1px solid var(--border)' : 'none' }}>
                        <div style={{ fontSize: 'var(--fs-md)', fontWeight: 600, color: 'var(--text)', fontFamily: 'var(--font-mono)' }}>{t.name}</div>
                        {t.description && <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text3)', marginTop: 3, lineHeight: 1.45 }}>{t.description}</div>}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        )
      })()}
    </div>
  )
}
