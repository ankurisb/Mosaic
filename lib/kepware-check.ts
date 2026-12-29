// lib/kepware-check.ts — setup checks for a PTC Kepware connection (Settings → MCP servers → PTC Kepware → Run checks).
// Each step is checked live from the Mosaic server: pass / warn / fail / skip with the exact fix in Kepware's own
// menu names. Nothing here changes Kepware: OPC UA is read with GetEndpoints (discovery, no session) and the
// Configuration API with GET requests only, sent only to the confirmed certificate.
import { getServerEndpoints, serverThumbprints, normThumb, type UaServerInfo } from './opcua-endpoints'
import { certExpiryFinding, kepwareCfgFromValues, kepwareBackupCfg, hasConfigApi, readTlsCert, kepwareGet, readInventory, configFindings, readEvents, eventFindings, httpError, type KepwareFetch, type KepwareCfg } from './mcp-kepware'

export type StepStatus = 'pass' | 'warn' | 'fail' | 'skip'
export interface CheckStep { id: string; title: string; status: StepStatus; detail: string; fix?: string }
export interface KepwareCheckResult { at: string; ok: boolean; steps: CheckStep[]; config_cert?: { sha256: string; subject: string; names: string[]; valid_to: string; self_signed: boolean }; inventory?: { channels: number; devices: number; tags: number; drivers: string[] }; backup_opc_thumbprints?: string[]; backup_config_cert?: { sha256: string; subject: string; valid_to: string } }

export interface KepCheckDeps {
  endpoints: (ep: string) => Promise<UaServerInfo>
  tlsCert: (host: string, port: number) => ReturnType<typeof readTlsCert>
  fetcher: KepwareFetch
}
export const realKepDeps: KepCheckDeps = { endpoints: ep => getServerEndpoints(ep, { timeoutMs: 10_000 }), tlsCert: (h, p) => readTlsCert(h, p), fetcher: kepwareGet }

const fmt = (hex: string) => (hex.match(/../g) || []).join(':')

export async function runKepwareChecks(vals: Record<string, string>, deps: KepCheckDeps = realKepDeps): Promise<KepwareCheckResult> {
  const steps: CheckStep[] = []
  const add = (s: CheckStep) => { steps.push(s); return s }
  const res: KepwareCheckResult = { at: new Date().toISOString(), ok: false, steps }

  // 1. OPC UA endpoint
  const ep = String(vals.OPCUA_ENDPOINT || '').trim()
  let info: UaServerInfo | null = null
  try { info = await deps.endpoints(ep) } catch (e) {
    add({ id: 'opcua', title: 'Kepware OPC UA endpoint', status: 'fail', detail: `No answer from ${ep || '(no address)'}: ${(e as Error).message}.`,
      fix: 'In the OPC UA Configuration Manager (Kepware tray icon) → Server Endpoints, add an endpoint on the network adapter Mosaic reaches (port 49320), not only localhost; open TCP 49320 in Windows Firewall for the Mosaic server; then Reinitialize the runtime.' })
  }
  if (info) {
    const modes = [...new Set(info.endpoints.map(e => e.securityMode))]
    const logins = [...new Set(info.endpoints.flatMap(e => e.userTokenTypes))].map(String)
    const isKep = /kepware|kepserver|ptc/i.test(`${info.productUri} ${info.applicationUri} ${info.applicationName}`)
    add({ id: 'opcua', title: 'Kepware OPC UA endpoint', status: isKep ? 'pass' : 'warn',
      detail: `${info.applicationName || 'OPC UA server'} (${info.productUri || info.applicationUri}); security offered: ${modes.join(', ')}; logins: ${logins.join(', ')}.`,
      ...(isKep ? {} : { fix: 'This does not identify itself as Kepware. Check the address points to the Kepware server (default port 49320).' }) })
    if (!modes.some(m => /sign/i.test(m))) add({ id: 'opcua_security', title: 'OPC UA security', status: 'warn', detail: 'The endpoint offers no signed or encrypted security policy: values and the login cross the network in clear.', fix: 'OPC UA Configuration Manager → Server Endpoints → edit the endpoint and enable Basic256Sha256 Sign and Encrypt; untick None.' })
    if (logins.some(l => /anonymous/i.test(l))) add({ id: 'opcua_anonymous', title: 'Anonymous login', status: 'warn', detail: 'Kepware accepts anonymous OPC UA clients. Its built-in "Anonymous Clients" group can write tags by default.', fix: 'Project properties → OPC UA → Allow anonymous login = No, and use a named read-only user.' })
    const thumbs = serverThumbprints(info)
    const pinned = normThumb(vals.OPCUA_CERT_THUMBPRINT)
    if (!pinned) add({ id: 'opcua_cert', title: 'OPC UA server certificate', status: 'fail', detail: `Not confirmed yet. Kepware presents ${thumbs.map(fmt).join(', ') || 'no certificate'}.`, fix: 'Use "Read server certificate", compare the thumbprint with OPC UA Configuration Manager → Instance Certificates → View, then confirm it.' })
    else add({ id: 'opcua_cert', title: 'OPC UA server certificate', status: thumbs.includes(pinned) ? 'pass' : 'fail', detail: thumbs.includes(pinned) ? 'Kepware presents the confirmed certificate.' : `Kepware now presents ${thumbs.map(fmt).join(', ')}, not the confirmed ${fmt(pinned)}.`, ...(thumbs.includes(pinned) ? {} : { fix: 'If Kepware\'s certificate was renewed, check the new one on the server and confirm it; otherwise another machine is answering at this address.' }) })
    const opcTo = info.endpoints.map(e => e.certificate?.validTo).find(Boolean)
    const ex1 = certExpiryFinding(opcTo, 'Kepware OPC UA server')
    if (ex1) add({ id: 'opcua_cert_expiry', title: 'OPC UA certificate expiry', status: ex1.severity === 'error' ? 'fail' : 'warn', detail: ex1.message, fix: ex1.fix })
    if (String(vals.OPCUA_AUTH || 'Username') !== 'Anonymous' && !String(vals.OPCUA_USERNAME || '').trim()) add({ id: 'opcua_login', title: 'OPC UA login', status: 'fail', detail: 'No Kepware username entered.', fix: 'Create a user in Kepware (Administration → Settings → User Manager) in a group that may read but not write tags, and enter it here.' })
    add({ id: 'client_trust', title: 'Kepware trusts Mosaic', status: 'skip', detail: 'Checked when the connection is tested: Kepware rejects an untrusted client with BadSecurityChecksFailed.', fix: 'After the first test, open OPC UA Configuration Manager → Trusted Clients, select the client certificate named "OPC UA MCP Server" (application URI urn:mcp-kepware-…:UA:McpServer) and click Trust, then Reinitialize.' })
  }

  // 2. Configuration API
  if (!hasConfigApi(vals)) {
    add({ id: 'config_api', title: 'Configuration API', status: 'warn', detail: 'Not set up: Mosaic will read values, but not the tag inventory, device health or the event log.', fix: 'Kepware Administration → Settings → Configuration API Service: Enable = Yes, HTTPS on port 57512, Allow insecure (HTTP) = No. Open TCP 57512 for the Mosaic server and enter https://<kepware-host>:57512 here.' })
  } else {
    let cfg: KepwareCfg | null = null
    try { cfg = kepwareCfgFromValues(vals) } catch (e) { add({ id: 'config_api', title: 'Configuration API', status: 'fail', detail: (e as Error).message }) }
    if (cfg) {
      let cert: Awaited<ReturnType<typeof readTlsCert>> | null = null
      try { cert = await deps.tlsCert(cfg.host, cfg.port) } catch (e) {
        add({ id: 'config_api', title: 'Configuration API', status: 'fail', detail: `No HTTPS answer from ${cfg.url}: ${(e as Error).message}.`, fix: 'Enable the Configuration API Service with HTTPS (Administration → Settings → Configuration API Service), restart the KEPServerEX/Kepware Server Configuration API service, and open TCP 57512 from the Mosaic server.' })
      }
      if (cert) {
        res.config_cert = { sha256: cert.sha256, subject: cert.subject, names: cert.names, valid_to: cert.validTo, self_signed: cert.selfSigned }
        if (!cfg.certSha256) add({ id: 'config_cert', title: 'Configuration API certificate', status: 'fail', detail: `Not confirmed yet. Kepware presents SHA-256 ${fmt(cert.sha256)} (${cert.subject}; valid to ${cert.validTo}).`, fix: 'Confirm it with "Read certificate" after checking it on the Kepware server (Configuration API Service → View certificate).' })
        else if (cfg.certSha256 !== cert.sha256) add({ id: 'config_cert', title: 'Configuration API certificate', status: 'fail', detail: `Kepware now presents ${fmt(cert.sha256)}, not the confirmed ${fmt(cfg.certSha256)}.`, fix: 'If it was renewed, check and confirm the new certificate.' })
        else {
          const ex2 = certExpiryFinding(Number.isFinite(Date.parse(cert.validTo)) ? new Date(Date.parse(cert.validTo)).toISOString() : undefined, 'Kepware Configuration API')
          if (ex2) add({ id: 'config_cert_expiry', title: 'Configuration API certificate expiry', status: ex2.severity === 'error' ? 'fail' : 'warn', detail: ex2.message, fix: ex2.fix })
          add({ id: 'config_cert', title: 'Configuration API certificate', status: 'pass', detail: `Confirmed certificate (${cert.subject}; valid to ${cert.validTo}).` })
          const r = await deps.fetcher(cfg, '/project/channels').catch(e => ({ status: 0, body: String((e as Error).message) }))
          if (r.status !== 200) add({ id: 'config_login', title: 'Configuration API login', status: 'fail', detail: r.status ? httpError(r.status, '/project/channels', r.body) : `Request failed: ${r.body}`, fix: 'Check the user and password. If the password was copied from a terminal, check that nothing extra came with it (a % sign or a space at the end). Kepware\'s Administrator account has a blank password after a silent install: never use it; create a read-only user instead.' })
          else {
            add({ id: 'config_login', title: 'Configuration API login', status: 'pass', detail: `Logged in as ${cfg.username}; the project can be read.` })
            if (/^administrator$/i.test(cfg.username)) add({ id: 'config_user', title: 'Read-only user', status: 'warn', detail: 'The Administrator account is used. It can change the project and every tag.', fix: 'Create a user group with only read permissions (I/O tag read, System tag read, Browse, View event log) and a user in it, and use that user here.' })
            try {
              const inv = await readInventory(`check:${cfg.url}`, cfg, { fetcher: deps.fetcher, maxAgeMs: 0 })
              const drivers = [...new Set(inv.devices.map(d => d.driver))]
              res.inventory = { channels: inv.channels.length, devices: inv.devices.length, tags: inv.tags.length, drivers }
              add({ id: 'inventory', title: 'Project inventory', status: inv.tags.length ? 'pass' : 'warn', detail: `${inv.channels.length} channel(s), ${inv.devices.length} device(s), ${inv.tags.length} tag(s); drivers: ${drivers.join(', ') || 'none'}.`, ...(inv.tags.length ? {} : { fix: 'The project has no static tags (dynamic addressing only, or the user lacks permission). Mosaic can still read values by node id.' }) })
              const fs = configFindings(inv, [cfg.host, (/^opc\.tcp:\/\/(\[[^\]]+\]|[^:/]+)/i.exec(ep) || [])[1] || ''].filter(Boolean))
              for (const f of fs) add({ id: `cfg_${f.code}`, title: `${f.where}`, status: f.severity === 'error' ? 'fail' : f.severity === 'warning' ? 'warn' : 'pass', detail: f.message, fix: f.fix })
            } catch (e) { add({ id: 'inventory', title: 'Project inventory', status: 'fail', detail: (e as Error).message }) }
            try {
              const ev = await readEvents(cfg, { limit: 1000, level: 'all' }, deps.fetcher)
              const fs = eventFindings(ev.events)
              add({ id: 'events', title: 'Event log', status: fs.length ? 'warn' : 'pass', detail: fs.length ? `${fs.length} issue(s) in the last ${ev.scanned} entries.` : `Readable; no licence or communication problems in the last ${ev.scanned} entries.` })
              for (const f of fs) add({ id: `ev_${f.code}`, title: f.where, status: f.severity === 'error' ? 'fail' : 'warn', detail: f.message, fix: f.fix })
            } catch (e) { add({ id: 'events', title: 'Event log', status: 'warn', detail: (e as Error).message, fix: 'Give the user\'s group "View event log" permission.' }) }
          }
        }
      }
    }
  }
  // 3. Backup server (optional): reachable, certificates confirmed, login works, same project.
  const bep = String(vals.OPCUA_ENDPOINT_BACKUP || '').trim()
  if (bep) {
    try {
      const bi = await deps.endpoints(bep)
      const bt = serverThumbprints(bi)
      const bp = normThumb(vals.OPCUA_CERT_THUMBPRINT_BACKUP)
      res.backup_opc_thumbprints = bt.map(fmt)
      if (!bp) add({ id: 'backup_opcua_cert', title: 'Backup server: OPC UA certificate', status: 'fail', detail: `Not confirmed yet. The backup server presents ${bt.map(fmt).join(', ') || 'no certificate'}.`, fix: 'Compare it with OPC UA Configuration Manager → Instance Certificates on the backup server, then paste it in the backup thumbprint field.' })
      else add({ id: 'backup_opcua_cert', title: 'Backup server: OPC UA certificate', status: bt.includes(bp) ? 'pass' : 'fail', detail: bt.includes(bp) ? `${bi.applicationName || 'OPC UA server'} at ${bep} presents the confirmed certificate.` : `It now presents ${bt.map(fmt).join(', ')}, not the confirmed ${fmt(bp)}.` })
      if (bp && normThumb(vals.OPCUA_CERT_THUMBPRINT) === bp) add({ id: 'backup_same_cert', title: 'Backup server: own certificate', status: 'warn', detail: 'The backup server presents the same OPC UA certificate as the primary (a cloned machine). Mosaic cannot tell the two apart by certificate.', fix: 'Give each Kepware server its own instance certificate (OPC UA Configuration Manager → Instance Certificates → Reissue Certificate).' })
      add({ id: 'backup_trust', title: 'Backup server trusts Mosaic', status: 'skip', detail: 'Checked when Mosaic first fails over. Trust the "OPC UA MCP Server" client certificate on the backup server too.', fix: 'On the backup server: OPC UA Configuration Manager → Trusted Clients → Trust the same "OPC UA MCP Server" certificate, then Reinitialize.' })
    } catch (e) {
      add({ id: 'backup_opcua', title: 'Backup server: OPC UA endpoint', status: 'warn', detail: `No answer from ${bep}: ${(e as Error).message}. Mosaic will keep using the primary; failover will not work while the backup is down.` })
    }
    const bcfg = kepwareBackupCfg(vals)
    if (bcfg) {
      try {
        const c = await deps.tlsCert(bcfg.host, bcfg.port)
        res.backup_config_cert = { sha256: c.sha256, subject: c.subject, valid_to: c.validTo }
        if (!bcfg.certSha256 || bcfg.certSha256 !== c.sha256) add({ id: 'backup_config_cert', title: 'Backup server: Configuration API certificate', status: 'fail', detail: `${bcfg.certSha256 ? 'Changed' : 'Not confirmed yet'}: it presents SHA-256 ${fmt(c.sha256)} (${c.subject}).`, fix: 'Check it on the backup server and paste it in the backup certificate field.' })
        else {
          const r = await deps.fetcher(bcfg, '/project/channels').catch(e => ({ status: 0, body: String((e as Error).message) }))
          if (r.status !== 200) add({ id: 'backup_config_login', title: 'Backup server: Configuration API login', status: 'fail', detail: r.status ? httpError(r.status, '/project/channels', r.body) : `Request failed: ${r.body}`, fix: 'Create the same read-only user on the backup server.' })
          else {
            const n = (x: unknown) => Array.isArray(x) ? x.length : 0
            let prim = -1
            if (hasConfigApi(vals)) { try { const pr = await deps.fetcher(kepwareCfgFromValues(vals), '/project/channels'); if (pr.status === 200) prim = n(JSON.parse(pr.body)) } catch { /* primary down */ } }
            const bn = n((() => { try { return JSON.parse(r.body) } catch { return [] } })())
            add({ id: 'backup_config_login', title: 'Backup server: Configuration API login', status: prim >= 0 && prim !== bn ? 'warn' : 'pass',
              detail: prim >= 0 && prim !== bn ? `Logged in, but the backup project has ${bn} channel(s) and the primary ${prim}: the projects differ, so answers would change after a failover.` : `Logged in as ${bcfg.username}; ${bn} channel(s)${prim >= 0 ? ', same as the primary' : ''}.`,
              ...(prim >= 0 && prim !== bn ? { fix: 'Copy the primary project to the backup server (File → Save As, then open it on the backup), or use Kepware Media Level Redundancy to keep them in step.' } : {}) })
          }
        }
      } catch (e) { add({ id: 'backup_config_api', title: 'Backup server: Configuration API', status: 'warn', detail: `No HTTPS answer from ${bcfg.url}: ${(e as Error).message}.` }) }
    }
  }

  res.ok = !steps.some(s => s.status === 'fail' && !s.id.startsWith('cfg_') && !s.id.startsWith('ev_'))
  return res
}

/** Commissioning record of a Kepware connection, from the setup checks (markdown, for the site file). */
export function kepwareReportMarkdown(r: KepwareCheckResult, meta: { site?: string; by?: string; mosaicVersion?: string; opcEndpoint?: string; configUrl?: string } = {}): string {
  const mark = { pass: 'PASS', warn: 'CHECK', fail: 'FIX', skip: 'LATER' } as const
  const lines = [
    `# Kepware connection commissioning record${meta.site ? `: ${meta.site}` : ''}`, '',
    `| | |`, `|---|---|`,
    `| Checked | ${r.at} |`, `| By | ${meta.by || ''} |`, `| Mosaic | ${meta.mosaicVersion || ''} |`,
    `| OPC UA endpoint | ${meta.opcEndpoint || ''} |`, `| Configuration API | ${meta.configUrl || 'not used'} |`,
    ...(r.inventory ? [`| Project | ${r.inventory.channels} channels, ${r.inventory.devices} devices, ${r.inventory.tags} tags |`, `| Drivers | ${r.inventory.drivers.join(', ')} |`] : []),
    ...(r.config_cert ? [`| Configuration API certificate | SHA-256 ${r.config_cert.sha256.replace(/(..)(?!$)/g, '$1:')}, valid to ${r.config_cert.valid_to} |`] : []),
    `| Overall | ${r.ok ? 'Ready to connect' : 'Not ready: items marked FIX'} |`, '',
    '## Checks', '', '| Result | Check | Detail | What to do |', '|---|---|---|---|',
    ...r.steps.map(s => `| ${mark[s.status]} | ${s.title} | ${s.detail.replace(/\|/g, '/').replace(/\n/g, ' ')} | ${(s.fix || '').replace(/\|/g, '/').replace(/\n/g, ' ')} |`),
    '', 'Mosaic reads Kepware only: GET requests on the Configuration API and OPC UA reads. Nothing in Kepware was changed by these checks.',
  ]
  return lines.join('\n') + '\n'
}
