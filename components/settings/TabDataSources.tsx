'use client'
import { useState, useEffect, useRef } from 'react'
import type { SessionUser } from '@/lib/auth'
import TabDatabases from './TabDatabases'
import TabAPIs from './TabAPIs'
import TabFileServers from './TabFileServers'
import TabPrism from './TabPrism'
import TabMcp from './TabMcp'
import TabIndustrial from './TabIndustrial'
import TabLimits from './TabLimits'
import TabAirbyte from './TabAirbyte'
import TabDataSourceCatalog from './TabDataSourceCatalog'
import { CATEGORY_TAB, type DsEntry } from '@/lib/datasource-catalog'

type SubTab = 'browse' | 'industrial' | 'databases' | 'apis' | 'files' | 'mcp' | 'prism' | 'airbyte' | 'limits'

export default function TabDataSources({ user }: { user: SessionUser }) {
  const [activeTab, setActiveTab] = useState<SubTab>('browse')
  // Presets handed to the owning tab when the user picks from the catalog. `nonce` re-triggers the
  // open even if the same source is picked twice.
  // `values` (non-secret only) is an optional pre-fill carried by a Copilot onboard
  // seed; the existing catalogue flow sets only dialect/label/transport (no values).
  const [dbPreset, setDbPreset] = useState<{ dialect: string; values?: Record<string, unknown>; editId?: string; nonce: number } | null>(null)
  const [apiPreset, setApiPreset] = useState<{ label: string; values?: Record<string, unknown>; resumeDraftId?: string; nonce: number } | null>(null)
  const [filePreset, setFilePreset] = useState<{ transport: string; values?: Record<string, unknown>; nonce: number } | null>(null)
  const [prismPreset, setPrismPreset] = useState<{ values?: Record<string, unknown>; nonce: number } | null>(null)
  const [abPreset, setAbPreset] = useState<{ name: string; nonce: number } | null>(null)
  // Industrial connectors: Connect on a card opens that connector's managed form in MCP servers.
  const [mcpPreset, setMcpPreset] = useState<{ catalogId: string; editId?: string; reviewId?: string; nonce: number } | null>(null)

  // Copilot onboarding: when the panel's "Open form to finish" navigates here, it
  // leaves a NON-SECRET seed in sessionStorage. Read+consume it once on mount, open
  // the matching sub-tab, and pre-fill its add-form (secret fields stay blank). The
  // seed never contains a credential.
  useEffect(() => {
    if (user.role !== 'admin') return
    let raw: string | null = null
    try { raw = sessionStorage.getItem('mosaic.copilot.onboardSeed'); if (raw) sessionStorage.removeItem('mosaic.copilot.onboardSeed') } catch { return }
    if (!raw) return
    let parsed: { category?: string; seed?: Record<string, unknown> } | null = null
    try { parsed = JSON.parse(raw) } catch { return }
    const cat = parsed?.category
    const seed = parsed?.seed || {}
    const nonce = Date.now()
    if (cat === 'database') { setDbPreset({ dialect: String(seed.dialect || 'postgres'), values: seed, nonce }); setActiveTab('databases') }
    else if (cat === 'api') { setApiPreset({ label: String(seed.label || 'Custom'), values: seed, nonce }); setActiveTab('apis') }
    else if (cat === 'file') { setFilePreset({ transport: String(seed.transport || 'sftp'), values: seed, nonce }); setActiveTab('files') }
    else if (cat === 'prism') { setPrismPreset({ values: seed, nonce }); setActiveTab('prism') }
  }, [user.role])

  // Copilot connector builder: "Save draft & open builder" saved a NON-SECRET
  // draft and navigated here with its id. Read+consume it once on mount, open the
  // APIs sub-tab, and resume the AI builder on that draft (credentials blank for
  // the user to enter, then test & publish). No credential is carried here.
  useEffect(() => {
    if (user.role !== 'admin') return
    let raw: string | null = null
    try { raw = sessionStorage.getItem('mosaic.copilot.apiBuilderResume'); if (raw) sessionStorage.removeItem('mosaic.copilot.apiBuilderResume') } catch { return }
    if (!raw) return
    let parsed: { service_id?: string } | null = null
    try { parsed = JSON.parse(raw) } catch { return }
    const id = parsed?.service_id
    if (!id) return
    setApiPreset({ label: '', resumeDraftId: String(id), nonce: Date.now() })
    setActiveTab('apis')
  }, [user.role])

  // Picking a source from Browse opens the owning tab's form via React state, which pushes no
  // browser-history entry — so the Back button would skip the Browse grid and leave the Data
  // Sources tab entirely. We push a synthetic history entry on pick and intercept the matching
  // Back (popstate) to return to the grid, so the first Back lands on Browse as expected.
  const pushedRef = useRef(false)
  const tabStripRef = useRef<HTMLDivElement>(null)
  const returnTabRef = useRef<SubTab>('browse')   // where Back returns: Browse, or Industrial connectors
  useEffect(() => {
    function onPop() {
      if (pushedRef.current) {
        pushedRef.current = false
        setActiveTab(returnTabRef.current)
      }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  // Any time we're on Browse, there's no pending return-hop to consume.
  useEffect(() => { if (activeTab === 'browse' || activeTab === 'industrial') pushedRef.current = false }, [activeTab])

  const onPick = (entry: DsEntry) => {
    const tab = (CATEGORY_TAB[entry.category] || 'databases') as SubTab
    if (entry.category === 'database' && entry.dialect) {
      setDbPreset({ dialect: entry.dialect, values: entry.dbDefaults, nonce: Date.now() })
    } else if (entry.category === 'api') {
      setApiPreset({ label: entry.apiPreset || 'Custom', nonce: Date.now() })
    } else if (entry.category === 'file' && entry.fileTransport) {
      setFilePreset({ transport: entry.fileTransport, nonce: Date.now() })
    } else if (entry.category === 'mcp' && entry.mcpCatalog) {
      setMcpPreset({ catalogId: entry.mcpCatalog, nonce: Date.now() })
    } else if (entry.category === 'airbyte') {
      // Carry the chosen connector into the connector tab so it opens its add-wizard pre-selected,
      // skipping the duplicate "choose connector" search.
      setAbPreset({ name: entry.name, nonce: Date.now() })
    }
    // Leave a return-to-Browse marker in history (same URL — doesn't disturb the #data-sources
    // hash routing), once per Browse→form hop.
    if (activeTab === 'browse' && tab !== 'browse' && !pushedRef.current) {
      returnTabRef.current = 'browse'
      try { window.history.pushState({ mosaicDsBrowseReturn: true }, '') ; pushedRef.current = true } catch { /* history unavailable */ }
    }
    setActiveTab(tab)
  }

  const tabs: { id: SubTab; label: string }[] = [
    { id: 'browse',    label: 'Browse' },
    { id: 'industrial', label: 'Industrial connectors' },
    { id: 'databases', label: 'Databases' },
    { id: 'apis',      label: 'API' },
    { id: 'airbyte',   label: '3rd party connectors' },
    { id: 'files',     label: 'File servers' },
    { id: 'mcp',       label: 'MCP servers' },
    { id: 'prism',     label: 'Prism' },
    { id: 'limits',    label: 'Limits' },
  ]

  useEffect(() => {
    const el = tabStripRef.current?.querySelector<HTMLElement>('[data-active]')
    if (el && tabStripRef.current && tabStripRef.current.scrollWidth > tabStripRef.current.clientWidth) el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeTab])

  return (
    <div>
      {/* Tab strip */}
      {/* On a phone the strip is one row that scrolls sideways (the selected tab is scrolled into view). */}
      <div className="ds-tabs" role="tablist" aria-label="Data source types" ref={tabStripRef}>
        {tabs.map(tab => (
          <button key={tab.id} role="tab" aria-selected={activeTab === tab.id} data-active={activeTab === tab.id || undefined} className="ds-tab" onClick={() => {
            // Manual tab selection is not a catalogue deep-link: clear any pending presets so a
            // re-mount of the target tab doesn't re-trigger its add-form/wizard from a stale pick.
            setDbPreset(null); setApiPreset(null); setFilePreset(null); setPrismPreset(null); setAbPreset(null); setMcpPreset(null)
            setActiveTab(tab.id)
          }}
            >
            {tab.label}
          </button>
        ))}
      </div>
      <style>{`
.ds-tabs { display: flex; flex-wrap: wrap; border-bottom: 1px solid var(--border); margin-bottom: 24px; }
.ds-tab { padding: 10px 16px; font-size: var(--fs-md); font-weight: 400; color: var(--text3); background: none; border: none; border-bottom: 2px solid transparent; cursor: pointer; font-family: inherit; margin-bottom: -1px; white-space: nowrap; }
.ds-tab[data-active] { font-weight: 600; color: var(--text); border-bottom-color: var(--accent-fg); }
@media (max-width: 720px) {
  .ds-tabs { flex-wrap: nowrap; overflow-x: auto; overflow-y: hidden; border-bottom: none; box-shadow: inset 0 -1px 0 var(--border); scrollbar-width: none; -webkit-overflow-scrolling: touch; scroll-snap-type: x proximity; }
  .ds-tabs::-webkit-scrollbar { display: none; }
  .ds-tab { flex: none; margin-bottom: 0; padding: 10px 14px; scroll-snap-align: start; }
}
`}</style>

      {activeTab === 'browse'    && <TabDataSourceCatalog onPick={onPick} />}
      {activeTab === 'databases' && <TabDatabases user={user} preset={dbPreset} />}
      {activeTab === 'apis'      && <TabAPIs user={user} openPreset={apiPreset} />}
      {activeTab === 'airbyte'   && <TabAirbyte user={user} openConnector={abPreset} />}
      {activeTab === 'files'     && <TabFileServers user={user} openTransport={filePreset} />}
      {activeTab === 'limits' && <TabLimits user={user} />}
      {activeTab === 'industrial' && <TabIndustrial
        onConnect={catalogId => {
          if (!pushedRef.current) { returnTabRef.current = 'industrial'; try { window.history.pushState({ mosaicDsBrowseReturn: true }, ''); pushedRef.current = true } catch { /* history unavailable */ } }
          setMcpPreset({ catalogId, nonce: Date.now() }); setActiveTab('mcp')
        }}
        onEdit={(catalogId, id) => {
          if (!pushedRef.current) { returnTabRef.current = 'industrial'; try { window.history.pushState({ mosaicDsBrowseReturn: true }, ''); pushedRef.current = true } catch { /* history unavailable */ } }
          setMcpPreset({ catalogId, editId: id, nonce: Date.now() }); setActiveTab('mcp')
        }}
        onConnectDb={() => {
          if (!pushedRef.current) { returnTabRef.current = 'industrial'; try { window.history.pushState({ mosaicDsBrowseReturn: true }, ''); pushedRef.current = true } catch { /* history unavailable */ } }
          setDbPreset({ dialect: 'mssql', values: { auth_mode: 'entra_sp', read_only: true, port: '1433' }, nonce: Date.now() }); setActiveTab('databases')
        }}
        onEditDb={id => {
          if (!pushedRef.current) { returnTabRef.current = 'industrial'; try { window.history.pushState({ mosaicDsBrowseReturn: true }, ''); pushedRef.current = true } catch { /* history unavailable */ } }
          setDbPreset({ dialect: 'mssql', editId: id, nonce: Date.now() }); setActiveTab('databases')
        }}
        onToolAccess={(catalogId, id) => {
          if (!pushedRef.current) { returnTabRef.current = 'industrial'; try { window.history.pushState({ mosaicDsBrowseReturn: true }, ''); pushedRef.current = true } catch { /* history unavailable */ } }
          setMcpPreset({ catalogId, reviewId: id, nonce: Date.now() }); setActiveTab('mcp')
        }} />}
      {activeTab === 'mcp'       && <TabMcp user={user} openCatalog={mcpPreset} />}
      {activeTab === 'prism'     && <TabPrism user={user} openPreset={prismPreset} />}
    </div>
  )
}
