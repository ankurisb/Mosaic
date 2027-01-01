'use client'
// Settings → Data sources → Industrial connectors: one card per first-class industrial connector
// (SCADA, OT gateways, CMMS). Connect opens that connector's managed form in MCP servers; Guide
// opens its setup guide; where the site needs preparing, the pre-visit pack is one click away.
import { useEffect, useState } from 'react'
import { PageTitle, PageSub, Btn, Badge, Alert, Spinner } from './ui'

interface CatalogEntry { id: string; name: string; color?: string }
interface McpConn { id: string; catalog_id?: string | null; enabled?: number | boolean }

// What each card says. The connector itself (name, colour, form) comes from the managed catalogue,
// so a card only shows when this install can actually provision that connector.
const CARDS: Array<{ id: string; title: string; kind: string; what: string; versions?: string; guide: string; previsit?: string }> = [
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
]

export default function TabIndustrial({ onConnect, onShowConnections }: { onConnect: (catalogId: string) => void; onShowConnections: () => void }) {
  const [catalog, setCatalog] = useState<CatalogEntry[] | null>(null)
  const [managerReady, setManagerReady] = useState(false)
  const [conns, setConns] = useState<McpConn[]>([])
  const [error, setError] = useState('')

  useEffect(() => {
    (async () => {
      try {
        const [cr, lr] = await Promise.all([
          fetch('/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'catalog' }) }),
          fetch('/api/mcp-connections'),
        ])
        const c = await cr.json(), l = await lr.json()
        if (!cr.ok) throw new Error(c.error || 'Could not load the connectors')
        setCatalog(Array.isArray(c.catalog) ? c.catalog : [])
        setManagerReady(!!c.manager_ready)
        setConns(Array.isArray(l.mcp_connections) ? l.mcp_connections : [])
      } catch (e) { setError((e as Error).message); setCatalog([]) }
    })()
  }, [])

  const cards = CARDS.map(c => ({ ...c, entry: catalog?.find(e => e.id === c.id) })).filter(c => c.entry)
  const countOf = (id: string) => conns.filter(c => c.catalog_id === id).length

  return (
    <div>
      <PageTitle>Industrial connectors</PageTitle>
      <PageSub>Connect plant-floor and maintenance systems. Each connector is set up from a form. Mosaic runs it as a locked-down container, checks the connection before saving, and starts with nothing allowed until you choose. Open the guide first: it says what the site needs to prepare.</PageSub>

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
              <div key={c.id} className="ic-card">
                <div className="ic-head">
                  <span className="ic-dot" style={{ background: c.entry!.color || 'var(--accent)' }} aria-hidden />
                  <div style={{ minWidth: 0 }}>
                    <div className="ic-title">{c.title}</div>
                    <div className="ic-kind">{c.kind}</div>
                  </div>
                  {n > 0 && (
                    <button type="button" className="ic-count" onClick={onShowConnections} title="Show these connections in MCP servers">
                      <Badge label={`${n} connected`} color="green" />
                    </button>
                  )}
                </div>
                <p className="ic-what">{c.what}</p>
                {c.versions && <div className="ic-ver">{c.versions}</div>}
                <div className="ic-actions">
                  <Btn variant="primary" size="sm" onClick={() => onConnect(c.id)} disabled={!managerReady}>{n > 0 ? 'Connect another' : 'Connect'}</Btn>
                  <a className="ic-link" href={`/docs/${c.guide}`} target="_blank" rel="noopener noreferrer">Guide</a>
                  {c.previsit && <a className="ic-link ic-sub" href={`/docs/${c.previsit}`} target="_blank" rel="noopener noreferrer">Pre-visit pack</a>}
                </div>
              </div>
            )
          })}
        </div>
      )}

      <style>{`
.ic-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:14px}
.ic-card{display:flex;flex-direction:column;gap:10px;padding:16px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);min-width:0}
.ic-head{display:flex;align-items:flex-start;gap:10px}
.ic-dot{width:10px;height:10px;border-radius:50%;margin-top:5px;flex:none;outline:1px solid var(--border);outline-offset:1px}
.ic-title{font-size:14px;font-weight:600;color:var(--text)}
.ic-kind{font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--text3);margin-top:2px}
.ic-count{margin-left:auto;background:none;border:0;padding:0;cursor:pointer;flex:none}
.ic-what{margin:0;font-size:12.5px;line-height:1.5;color:var(--text2)}
.ic-ver{font-size:12px;color:var(--text3)}
.ic-actions{display:flex;align-items:center;gap:14px;margin-top:auto;padding-top:4px;flex-wrap:wrap}
.ic-link{font-size:12.5px;font-weight:600;color:var(--blue-t);text-decoration:none}
.ic-link:hover{text-decoration:underline}
.ic-sub{font-weight:500;color:var(--text3)}
`}</style>
    </div>
  )
}
