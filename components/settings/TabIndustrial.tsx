'use client'
// Settings → Data sources → Industrial connectors: one card per first-class industrial connector
// (SCADA, OT gateways, CMMS). Connect opens that connector's managed form in MCP servers; Guide
// opens its setup guide; where the site needs preparing, the pre-visit pack is one click away.
import { useEffect, useState } from 'react'
import { PageTitle, Btn, Badge, Alert, Spinner } from './ui'
import IndustrialDetail, { FabricDetail } from './IndustrialDetail'
import ConnectorLogo from './ConnectorLogo'

interface CatalogEntry { id: string; name: string; color?: string }
interface McpConn { id: string; label: string; catalog_id?: string | null; enabled?: number | boolean; created_at?: string }

// What each card says. The connector itself (name, colour, form) comes from the managed catalogue,
// so a card only shows when this install can actually provision that connector.
const CARDS: Array<{ id: string; title: string; kind: string; what: string; versions?: string; guide: string; previsit?: string; db?: boolean; beta?: string }> = [
  { id: 'ignition', title: 'Inductive Automation Ignition', kind: 'SCADA',
    what: 'Tags, live values, history and alarms from Ignition gateways, through a read-only module or WebDev project on the gateway.',
    versions: 'Ignition 8.1.20+, 8.3 and Edge', guide: 'ignition' },
  { id: 'kepware', title: 'PTC Kepware', kind: 'OT gateway',
    what: 'Every machine onboarded in Kepware, whatever its protocol (Modbus, Siemens S7, Rockwell…): live values, project inventory, device health and the event log. Read-only.',
    guide: 'kepware', previsit: 'kepware-previsit' },
  { id: 'litmus', title: 'Litmus Edge', kind: 'Edge platform',
    what: 'Devices, tags, live values and history from Litmus Edge, through the official Litmus MCP server with Mosaic\'s read-only policy.',
    guide: 'litmus', previsit: 'litmus-previsit' },
  { id: 'opcua', title: 'OPC UA', kind: 'Open standard',
    what: 'Any OPC UA server (PLCs, gateways, historians): browse, live values and history, through the OPC Foundation\'s official MCP server. Read-only.',
    guide: 'opcua' },
  { id: 'maximo', title: 'IBM Maximo', kind: 'CMMS / EAM',
    what: 'Work orders, assets, PMs, reliability, purchasing, labour, safety and attachments, with exact counts. Read-only unless you allow writes, and every write needs a person\'s approval.',
    versions: 'MAS Manage 8.x / 9.x, Maximo 7.6.1', guide: 'maximo', previsit: 'maximo-previsit' },
  { id: 'pi', title: 'AVEVA PI System', kind: 'Historian',
    what: 'Tags, current values and history, PI-computed averages, totals and minimum/maximum (time-weighted), the AF asset hierarchy and event frames such as downtime. Bad values are reported, never averaged. Read-only.',
    versions: 'PI Web API 2018 SP1 and later; PI Data Archive and AF 2018+', guide: 'pi', previsit: 'pi-previsit',
    beta: 'Built and tested against the PI Web API specification; confirmed on a live PI System at the first site.' },
  { id: 'ih', title: 'Siemens Insights Hub', kind: 'Industrial IoT platform',
    what: 'Every machine connected to Insights Hub (formerly MindSphere) — Siemens, Rockwell, Fanuc, Modbus and OPC UA equipment — with assets, current values, history, Insights Hub\'s own hourly and daily aggregates, events, gateway connectivity and maintenance cases. Public, virtual private or local private cloud. Read-only unless you allow writes.',
    versions: 'Insights Hub public cloud (eu1, eu2, us1, cn1), virtual private cloud and local private cloud; classic and new API addresses', guide: 'insights-hub', previsit: 'insights-hub-previsit',
    beta: 'Built from Siemens\' published API specifications and tested against a simulator of those APIs; to be confirmed on a real Insights Hub tenant.' },
  { id: 'datamosaix', title: 'Rockwell FactoryTalk DataMosaix', kind: 'Industrial DataOps platform',
    what: 'Rockwell\'s data platform (Cognite Data Fusion inside): assets, time series with current values, history and time-weighted daily/hourly figures in the plant\'s time zone, downtime and alarm events, files and data models. Signs in with DataMosaix credentials. Read-only unless you allow writes.',
    versions: 'FactoryTalk DataMosaix SaaS (all clusters); classic and Core Data Model projects', guide: 'datamosaix', previsit: 'datamosaix-previsit',
    beta: 'Built from Cognite\'s published API specification and tested against a simulator and Cognite\'s public projects; to be confirmed on a DataMosaix project.' },
  { id: 'cognite', title: 'Cognite Data Fusion', kind: 'Industrial DataOps platform',
    what: 'A Cognite Data Fusion project — classic assets or the Core Data Model: assets, time series, time-weighted aggregates, events, files, relationships and any data-model view. Signs in as a Microsoft Entra app. Read-only unless you allow writes.',
    versions: 'Cognite Data Fusion (all clusters); API v1 (20230101)', guide: 'cognite', previsit: 'cognite-previsit',
    beta: 'Built from Cognite\'s published API specification and tested against a simulator; to be confirmed on Cognite\'s public projects and a customer project.' },
  { id: 'fabric', title: 'Microsoft Fabric', kind: 'Data platform', db: true,
    what: 'Lakehouses and warehouses in Fabric (e.g. a FactoryOS or MES gold layer) through their SQL analytics endpoint, signed in as an Entra app with Viewer access. Read-only.',
    versions: 'Fabric lakehouse and warehouse; also Azure SQL and Synapse', guide: 'fabric' },
]

export default function TabIndustrial({ onConnect, onEdit, onToolAccess, onConnectDb, onEditDb }: { onConnect: (catalogId: string) => void; onEdit: (catalogId: string, id: string) => void; onToolAccess: (catalogId: string, id: string) => void; onConnectDb: (id: string) => void; onEditDb: (id: string) => void }) {
  const [catalog, setCatalog] = useState<CatalogEntry[] | null>(null)
  const [managerReady, setManagerReady] = useState(false)
  const [conns, setConns] = useState<McpConn[]>([])
  const [dbConns, setDbConns] = useState<Array<{ id: string; label: string; host: string; port: number; database_name: string; username: string; auth_mode?: string | null; tenant_id?: string | null; read_only?: boolean | number; description?: string | null; created_at?: string }>>([])
  const [error, setError] = useState('')
  const [open, setOpen] = useState<string | null>(null)   // catalog id whose detail view is open

  useEffect(() => {
    (async () => {
      try {
        const [cr, lr, dr] = await Promise.all([
          fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'catalog' }) }),
          fetch('/api/mcp-connections'),
          fetch('/api/connections').catch(() => null),
        ])
        try { const d = dr && dr.ok ? await dr.json() : null; setDbConns(Array.isArray(d?.connections) ? d.connections.filter((x: { dialect?: string; host?: string; auth_mode?: string }) => x.dialect === 'mssql' && (/\.(fabric\.microsoft\.com|database\.windows\.net|sql\.azuresynapse\.net)$/i.test(String(x.host || '')) || x.auth_mode === 'entra_sp')) : []) } catch { /* no databases */ }
        const c = await cr.json(), l = await lr.json()
        if (!cr.ok) throw new Error(c.error || 'Could not load the connectors')
        setCatalog(Array.isArray(c.catalog) ? c.catalog : [])
        setManagerReady(!!c.manager_ready)
        setConns(Array.isArray(l.mcp_connections) ? l.mcp_connections : [])
      } catch (e) { setError((e as Error).message); setCatalog([]) }
    })()
  }, [])

  const cards = CARDS.map(c => ({ ...c, entry: c.db ? { id: c.id, name: c.title, color: 'var(--blue-t)' } : catalog?.find(e => e.id === c.id) })).filter(c => c.entry)
  const countOf = (id: string) => id === 'fabric' ? dbConns.length : conns.filter(c => c.catalog_id === id).length

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <PageTitle>Industrial connectors</PageTitle>
        <a href="/docs/connectors" target="_blank" rel="noreferrer" style={{ fontSize: 'var(--fs-sm)', color: 'var(--blue-t)', textDecoration: 'none', whiteSpace: 'nowrap' }}>Deployment guide</a>
      </div>

      {error && <div style={{ marginBottom: 14 }}><Alert variant="error">{error}</Alert></div>}
      {catalog && !managerReady && (
        <div style={{ marginBottom: 14 }}>
          <Alert variant="info">Managed connectors aren&apos;t enabled on this install, so Connect is unavailable. They are part of Mosaic Enterprise. Each guide also describes running the connector yourself and adding it as a custom MCP connection.</Alert>
        </div>
      )}
      {!catalog ? <Spinner /> : (
        <div className="ic-grid">
          {cards.map(c => {
            const n = countOf(c.id)
            return (
              <div key={c.id} className="ic-card" role="button" tabIndex={0} aria-label={`${c.title}: show connections and details`}
                onClick={e => { if (!(e.target as HTMLElement).closest('a,button')) setOpen(c.id) }}
                onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); setOpen(c.id) } }}>
                <div className="ic-head">
                  <ConnectorLogo id={c.id} name={c.title} height={30} slot={108} />
                  <div style={{ minWidth: 0 }}>
                    <div className="ic-title">{c.title}</div>
                    <div className="ic-kind">{c.kind}</div>
                  </div>
                  {(n > 0 || c.beta) && <span className="ic-count">{c.beta && <span title={c.beta}><Badge label="Beta" color="amber" /></span>}{n > 0 && <Badge label={`${n} connected`} color="green" />}</span>}
                </div>
                <p className="ic-what">{c.what}</p>
                {c.versions && <div className="ic-ver">{c.versions}</div>}
                {c.beta && <div className="ic-ver">Beta: {c.beta.charAt(0).toLowerCase() + c.beta.slice(1)}</div>}
                <div className="ic-actions">
                  <Btn variant="primary" size="sm" onClick={() => c.db ? onConnectDb(c.id) : onConnect(c.id)} disabled={!c.db && !managerReady}>{n > 0 ? 'Connect another' : 'Connect'}</Btn>
                  <a className="ic-link" href={`/docs/${c.guide}`} target="_blank" rel="noopener noreferrer">Guide</a>
                  {c.previsit && <a className="ic-link ic-sub" href={`/docs/${c.previsit}`} target="_blank" rel="noopener noreferrer">Pre-visit pack</a>}
                  <button type="button" className="ic-more" onClick={() => setOpen(c.id)}>Details →</button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {open === 'fabric' && <FabricDetail conns={dbConns} onClose={() => setOpen(null)}
        onConnect={() => { setOpen(null); onConnectDb('fabric') }} onEdit={id => { setOpen(null); onEditDb(id) }} />}
      {open && open !== 'fabric' && (() => {
        const c = CARDS.find(x => x.id === open)!
        return <IndustrialDetail key={open} logoId={c.id} title={c.title} guide={c.guide} managerReady={managerReady}
          conns={conns.filter(x => x.catalog_id === open)}
          onClose={() => setOpen(null)}
          onConnect={() => { setOpen(null); onConnect(open) }}
          onEdit={id => { setOpen(null); onEdit(open, id) }}
          onToolAccess={id => { setOpen(null); onToolAccess(open, id) }} />
      })()}

      <style>{`
.ic-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:14px}
.ic-card{display:flex;flex-direction:column;gap:10px;padding:16px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);min-width:0;cursor:pointer;transition:border-color .15s}
.ic-card:hover,.ic-card:focus-visible{border-color:var(--accent);outline:none}
.ic-head{display:flex;align-items:center;gap:12px}
.ic-title{font-size: var(--fs-lg);font-weight:600;color:var(--text)}
.ic-kind{font-size: var(--fs-xs);letter-spacing:.04em;text-transform:uppercase;color:var(--text3);margin-top:2px}
.ic-count{margin-left:auto;flex:none;display:inline-flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.ic-more{margin-left:auto;border:0;background:none;color:var(--text2);font:inherit;font-size: var(--fs-sm);cursor:pointer;padding:0}
.ic-more:hover{color:var(--text)}
.ic-what{margin:0;font-size: var(--fs-sm);line-height:1.5;color:var(--text2)}
.ic-ver{font-size: var(--fs-sm);color:var(--text3)}
.ic-actions{display:flex;align-items:center;gap:14px;margin-top:auto;padding-top:4px;flex-wrap:wrap}
.ic-link{font-size: var(--fs-sm);font-weight:600;color:var(--blue-t);text-decoration:none}
.ic-link:hover{text-decoration:underline}
.ic-sub{font-weight:500;color:var(--text3)}
`}</style>
    </div>
  )
}
