// Managed OPC UA connector built on the OPC Foundation's official OPC UA MCP server
// (ghcr.io/opcfoundation/uanetstandard/mcpserver). The server exposes OPC UA Part 4 services as MCP
// tools; Mosaic wraps it so that:
//   * the plant's OPC UA login never reaches the AI: Mosaic itself calls Connect (server to server)
//     with the login stored encrypted in the connection, under one fixed session name, and the AI
//     only ever passes that session name (injected here; Connect/Disconnect are hidden from it);
//   * the plant server's certificate is pinned: Mosaic reads the thumbprint the server presents
//     (lib/opcua-endpoints) and connects only if it matches the one an administrator confirmed;
//   * a curated tool policy pre-approves the read tools and blocks everything that writes, calls
//     methods, changes history, subscriptions, configuration, discovery or server registration.

import { getServerEndpoints, normThumb, serverThumbprints } from './opcua-endpoints'
import type { ToolDecision } from './mcp-policy'
import net from 'node:net'

export const OPCUA_CATALOG_ID = 'opcua'
/** The one OPC UA session Mosaic opens on the MCP server for a connection. */
export const OPCUA_SESSION = 'plant'

/** Tools the AI never sees or calls on this connector — Mosaic manages sessions itself, and the rest
 *  reach other hosts (discovery, registration) or change the MCP server's own configuration. */
export const OPCUA_HIDDEN = new Set([
  'Connect', 'ConnectCertificate', 'ConnectJwt', 'Disconnect',
  'GetEndpoints', 'FindServers', 'FindServersOnNetwork', 'RegisterServer', 'RegisterServer2',
  'GetConfiguration', 'SetConfiguration', 'SetTransportConfiguration', 'SetClientConfiguration', 'SetSecurityConfiguration',
  'Cancel',
])
/** Pre-approved: browsing, attribute/value reads and history READS only. */
export const OPCUA_READ_TOOLS = new Set([
  'Browse', 'BrowseNext', 'BrowseAll', 'TranslateBrowsePaths', 'QueryFirst', 'QueryNext',
  'Read', 'ReadValue', 'ReadValues', 'ReadNode', 'GetConnectionStatus',
  'HistoryRead', 'history_capabilities', 'history_configuration', 'history_read_raw', 'history_read_processed',
  'history_read_at_time', 'history_read_modified', 'history_read_events', 'history_read_annotations', 'history_next', 'history_release',
])

/** Built-in decision for a tool on this connector (everything not a known read is blocked). */
export function opcuaDecision(tool: string): ToolDecision {
  if (OPCUA_HIDDEN.has(tool)) return 'block'
  return OPCUA_READ_TOOLS.has(tool) ? 'allow' : 'block'
}

/** The connection settings an administrator enters (stored encrypted; never sent to the AI or the sidecar). */
export interface OpcUaSessionCfg {
  endpoint: string
  securityMode?: string          // None | Sign | SignAndEncrypt; blank = strongest offered
  authType?: string              // Anonymous | Username
  username?: string
  password?: string
  thumbprint?: string            // confirmed server certificate (SHA-1, hex)
  backup?: { endpoint: string; thumbprint?: string }   // second server (e.g. a redundant Kepware), tried when the primary is unreachable
}
export function opcuaCfgFromValues(v: Record<string, string>): OpcUaSessionCfg {
  return {
    endpoint: String(v.OPCUA_ENDPOINT || '').trim(),
    securityMode: String(v.OPCUA_SECURITY_MODE || '').trim() || undefined,
    authType: /^user/i.test(String(v.OPCUA_AUTH || '')) || (v.OPCUA_USERNAME && !v.OPCUA_AUTH) ? 'Username' : 'Anonymous',
    username: v.OPCUA_USERNAME || undefined,
    password: v.OPCUA_PASSWORD || undefined,
    thumbprint: normThumb(v.OPCUA_CERT_THUMBPRINT) || undefined,
    ...(String(v.OPCUA_ENDPOINT_BACKUP || '').trim() ? { backup: { endpoint: String(v.OPCUA_ENDPOINT_BACKUP).trim(), thumbprint: normThumb(v.OPCUA_CERT_THUMBPRINT_BACKUP) || undefined } } : {}),
  }
}

/** Arguments with Mosaic's session injected (whatever the AI passed). */
export function withSession(args: Record<string, unknown> | undefined, schema: unknown, sessionName: string = OPCUA_SESSION): Record<string, unknown> {
  const out = { ...(args || {}) }
  const props = (schema && typeof schema === 'object' ? (schema as { properties?: Record<string, unknown> }).properties : undefined) || {}
  if ('sessionName' in props) out.sessionName = sessionName
  else delete out.sessionName
  // The server rejects an integer above its declared maximum (history_read_raw maxResults ≤ 500) rather
  // than capping it: clamp to the schema's own limit so a too-large page size still returns a page.
  for (const [k, v] of Object.entries(out)) {
    const p = props[k] as { type?: unknown; maximum?: unknown } | undefined
    if (typeof v === 'number' && p && typeof p.maximum === 'number' && v > p.maximum) out[k] = p.maximum
  }
  return out
}

/** Does a tool reply say our OPC UA session is gone (server restart, idle timeout, network drop)? */
export function sessionLost(text: string): boolean {
  return /no active sessions?|session ['"]?\w*['"]? (was )?not found|unknown session|not connected|BadSession(IdInvalid|Closed|NotActivated)|BadSecureChannel(Closed|IdInvalid)|BadConnectionClosed|BadNotConnected|BadServerNotConnected|disconnected/i.test(text)
}

type Rpc = (tool: string, args: Record<string, unknown>, timeoutMs: number) => Promise<{ isError: boolean; text: string }>

/** Connected sessions per connection (keyed by the sidecar endpoint + login fingerprint). */
const live = new Map<string, { key: string; at: number }>()
const opening = new Map<string, Promise<void>>()
/** Session name per connection. After a lost session the MCP server can keep the old one in its own reconnect
 *  loop for minutes (seen with Kepware: 13 attempts over ~7 min after a runtime restart), and a Connect under the
 *  same name does not replace it. Reopening therefore uses a new name; the old one is disconnected best-effort. */
const names = new Map<string, { name: string; gen: number; stale: string[] }>()
export function sessionNameFor(connId: string): string { return names.get(connId)?.name || OPCUA_SESSION }
/** TCP reachability of an opc.tcp:// address (a few seconds at most). */
export function tcpReachable(endpoint: string, timeoutMs = 3_000): Promise<boolean> {
  const m = /^opc\.tcp:\/\/(\[[^\]]+\]|[^:/]+)(?::(\d+))?/i.exec(endpoint)
  if (!m) return Promise.resolve(false)
  return new Promise(resolve => {
    const sock = net.connect({ host: m[1].replace(/^\[|\]$/g, ''), port: Number(m[2] || 4840) })
    const done = (ok: boolean) => { sock.destroy(); resolve(ok) }
    sock.setTimeout(timeoutMs, () => done(false))
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}

/** For a connection with a backup server: should the session be reopened before the next call?
 *  Yes when the server it is on no longer answers (fail over now instead of hanging on the call), or when it is on the
 *  backup and the primary has answered again for at least 5 minutes since the failover (fail back). */
export async function needsReopen(connId: string, cfg: OpcUaSessionCfg, probe: (ep: string) => Promise<boolean> = ep => tcpReachable(ep)): Promise<string | null> {
  if (!cfg.backup?.endpoint) return null
  const a = active.get(connId)
  if (!a) return null
  if (!(await probe(a.endpoint))) return `the ${a.role} server ${a.endpoint} stopped answering`
  if (a.role === 'backup' && Date.now() - a.at > 5 * 60_000 && await probe(cfg.endpoint)) return `the primary server ${cfg.endpoint} answers again`
  return null
}

/** Which server the open session is on (primary or backup), for answers and the audit trail. */
const active = new Map<string, { endpoint: string; role: 'primary' | 'backup'; failedOver: string[]; at: number }>()
export function activeOpcServer(connId: string) { return active.get(connId) }
export function forgetOpcSession(connId: string, opts: { rotate?: boolean } = {}) {
  live.delete(connId)
  if (opts.rotate) {
    const cur = names.get(connId) || { name: OPCUA_SESSION, gen: 0, stale: [] }
    const gen = cur.gen + 1
    names.set(connId, { name: `${OPCUA_SESSION}-${gen}`, gen, stale: [...cur.stale, cur.name].slice(-4) })
  }
}
export function _resetOpcSessions() { live.clear(); opening.clear(); names.clear(); active.clear() }

export class OpcUaSetupError extends Error {}

/** What an OPC UA server administrator must trust for Mosaic's connector to connect. */
export const CLIENT_CERT_HINT = (clientUri?: string) =>
  `the OPC UA server does not trust Mosaic's client certificate yet. On that server (e.g. Kepware's OPC UA Configuration Manager, the PLC's certificate settings) trust the client certificate named "OPC UA MCP Server"${clientUri ? ` (application URI ${clientUri})` : ''} from its rejected or untrusted list, then try again.`
/** Application URI of the connector's OPC UA client: the sidecar's (stable) host name. */
export const clientUriFor = (sidecarName?: string | null) => sidecarName ? `urn:${sidecarName}:UA:McpServer` : undefined

/** Why a connect hung, from the OPC UA status codes the server logged (most recent last). */
export function connectTimeoutMessage(cfg: OpcUaSessionCfg, timeoutMs: number, codes: string[], clientUri?: string): string {
  const head = `The OPC UA server at ${cfg.endpoint} did not accept a session within ${Math.round(timeoutMs / 1000)} s`
  const last = (re: RegExp) => [...codes].reverse().find(c => re.test(c))
  const login = last(/^Bad(UserAccessDenied|IdentityToken(Rejected|Invalid)|UserSignatureInvalid|IdentityChangeNotSupported)$/)
  const cert = last(/^Bad(Certificate[A-Za-z]*|SecurityChecksFailed)$/)
  const mode = last(/^Bad(SecurityModeRejected|SecurityPolicyRejected|NoValidCertificates)$/)
  const net = last(/^Bad(NotConnected|ConnectionRejected|CommunicationError|ServerNotConnected|Tcp[A-Za-z]+|Timeout|ConnectionClosed|HostUnknown|ResourceUnavailable)$/)
  if (login) return `${head}: it rejected the login (${login}). ${cfg.authType === 'Username' ? `Check the username${cfg.username ? ` "${cfg.username}"` : ''} and password, and that the account may use OPC UA` : 'This server does not allow anonymous access: set a username and password'} (Settings → MCP servers → Edit).`
  if (cert) return `${head}: ${cert}: ${CLIENT_CERT_HINT(clientUri)}`
  if (mode) return `${head}: it refused the security settings (${mode}). Pick a security mode the server offers ("Read server certificate" lists them) in Settings → MCP servers → Edit.`
  if (net) return `${head}: the connection failed (${net}). Check that the server is running and that its port is reachable from Mosaic.`
  return `${head}. The usual cause on a first connection: ${CLIENT_CERT_HINT(clientUri)} Otherwise check the security mode and the login.`
}

/** One sentence on why OPC UA reads fail, from the status codes the MCP server logged recently ('' if none apply). */
export function opcErrorDiagnosis(codes: string[]): string {
  const last = (re: RegExp) => [...codes].reverse().find(c => re.test(c))
  const login = last(/^Bad(UserAccessDenied|IdentityToken(Rejected|Invalid)|UserSignatureInvalid)$/)
  if (login) return `Diagnosis from the OPC UA server's recent status codes: it is rejecting Mosaic's login (${login}). The account may be disabled, its password changed, or it may have lost permission. Nothing was read; do not present any value as current.`
  const cert = last(/^Bad(Certificate[A-Za-z]*|SecurityChecksFailed)$/)
  if (cert) return `Diagnosis from the OPC UA server's recent status codes: ${cert}, the server does not trust Mosaic's client certificate (or the certificate is invalid). Nothing was read.`
  const net = last(/^Bad(NotConnected|ConnectionRejected|CommunicationError|ServerNotConnected|Tcp[A-Za-z]+|Timeout|ConnectionClosed|HostUnknown|ResourceUnavailable|SecureChannelClosed)$/)
  if (net) return `Diagnosis from the OPC UA server's recent status codes: the connection to the server is failing (${net}); the server may be down, restarting or unreachable. Nothing was read.`
  return ''
}

async function connectOne(connId: string, cfg: OpcUaSessionCfg, rpc: Rpc, deps: { readThumbprints?: (endpoint: string) => Promise<string[]>; connectTimeoutMs?: number; clientUri?: string; recentCodes?: () => Promise<string[]> }): Promise<void> {
    if (!cfg.thumbprint) throw new OpcUaSetupError(`The certificate of the OPC UA server at ${cfg.endpoint} has not been confirmed. Edit the connection in Settings → MCP servers and confirm the certificate thumbprint.`)
    // Pin: the server must still present the certificate the administrator confirmed.
    const read = deps.readThumbprints || (async (ep: string) => serverThumbprints(await getServerEndpoints(ep, { timeoutMs: 10_000 })))
    let thumbs: string[]
    try { thumbs = await read(cfg.endpoint) }
    catch (e) { throw new OpcUaSetupError(`Could not reach the OPC UA server at ${cfg.endpoint}: ${(e as Error).message}`) }
    if (!thumbs.includes(cfg.thumbprint)) {
      throw new OpcUaSetupError(`The OPC UA server's certificate has CHANGED (now ${thumbs.join(', ') || 'none'}; confirmed ${cfg.thumbprint}). Mosaic will not connect until an administrator confirms the new certificate in Settings → MCP servers — it may be a legitimate renewal, or a different machine answering at that address.`)
    }
    // Drop any stale session of ours first (ignored if none), then connect with the stored login.
    const sess = sessionNameFor(connId)
    for (const old of names.get(connId)?.stale || []) await rpc('Disconnect', { sessionName: old }, 5_000).catch(() => null)
    if (names.get(connId)) names.get(connId)!.stale = []
    await rpc('Disconnect', { sessionName: sess }, 10_000).catch(() => null)
    const args: Record<string, unknown> = {
      endpointUrl: cfg.endpoint, name: sess, autoAcceptCerts: true,   // accepted only because the thumbprint was just verified above
      authType: cfg.authType === 'Username' ? 'Username' : 'Anonymous',
      ...(cfg.securityMode ? { securityMode: cfg.securityMode } : {}),
      ...(cfg.authType === 'Username' ? { username: cfg.username || '', password: cfg.password || '' } : {}),
    }
    let r: { isError: boolean; text: string }
    try { r = await rpc('Connect', args, deps.connectTimeoutMs ?? 25_000) }
    catch (e) {
      // The server keeps retrying a failed connect in the background; stop it.
      await rpc('Disconnect', { sessionName: sess }, 10_000).catch(() => null)
      const m = (e as Error).message
      if (!/timed? ?out|aborted/i.test(m)) throw new OpcUaSetupError(`Could not open an OPC UA session: ${m.slice(0, 200)}`)
      // The MCP server swallows the reason into its retry loop; its log has the OPC UA status code.
      const codes = deps.recentCodes ? await deps.recentCodes().catch(() => [] as string[]) : []
      throw new OpcUaSetupError(connectTimeoutMessage(cfg, deps.connectTimeoutMs ?? 25_000, codes, deps.clientUri))
    }
    if (r.isError || !/connected/i.test(r.text)) {
      await rpc('Disconnect', { sessionName: sess }, 10_000).catch(() => null)
      const t = r.text
      const hint = /BadUserAccessDenied|BadIdentityTokenRejected|BadIdentityTokenInvalid/i.test(t) ? ' The username or password was rejected.'
        : /BadCertificate|untrusted|BadSecurityChecksFailed/i.test(t) ? ` ${CLIENT_CERT_HINT(deps.clientUri)}`
        : ''
      throw new OpcUaSetupError(`The OPC UA server refused the session.${hint} (${t.replace(/\s+/g, ' ').slice(0, 200)})`)
    }
}

/** Make sure Mosaic's OPC UA session is open on the MCP server for this connection. */
export async function ensureOpcSession(connId: string, key: string, cfg: OpcUaSessionCfg, rpc: Rpc,
  deps: { readThumbprints?: (endpoint: string) => Promise<string[]>; connectTimeoutMs?: number; clientUri?: string; recentCodes?: () => Promise<string[]> } = {}): Promise<void> {
  const cur = live.get(connId)
  if (cur && cur.key === key) return
  const inflight = opening.get(connId)
  if (inflight) return inflight
  const job = (async () => {
    if (!cfg.endpoint) throw new OpcUaSetupError('This OPC UA connection has no server address. Edit it in Settings → MCP servers.')
    // Primary first, then the backup server (if configured). Fail over only when a server cannot be reached
    // or does not answer; a changed certificate or a rejected login stops here (those need an administrator).
    const targets = [{ endpoint: cfg.endpoint, thumbprint: cfg.thumbprint, role: 'primary' as const },
      ...(cfg.backup?.endpoint ? [{ endpoint: cfg.backup.endpoint, thumbprint: cfg.backup.thumbprint, role: 'backup' as const }] : [])]
    const failures: string[] = []
    for (const t of targets) {
      try {
        await connectOne(connId, { ...cfg, endpoint: t.endpoint, thumbprint: t.thumbprint }, rpc, deps)
        live.set(connId, { key, at: Date.now() })
        active.set(connId, { endpoint: t.endpoint, role: t.role, failedOver: t.role === 'backup' ? failures.slice() : [], at: Date.now() })
        return
      } catch (e) {
        const m = (e as Error).message
        const unreachable = /^Could not reach|the connection failed/i.test(m) || (/did not accept a session within/i.test(m) && !/certificate|password|username|login|trust/i.test(m))
        const reachable = !unreachable
        if (reachable || targets.length === 1 || t.role === 'backup') {
          if (failures.length) throw new OpcUaSetupError(`${failures.join(' ')} Backup server: ${m}`)
          throw e
        }
        failures.push(`Primary server ${t.endpoint}: ${m}`)
      }
    }
  })()
  opening.set(connId, job)
  try { await job } finally { opening.delete(connId) }
}

/** Guidance added to the MCP prompt for an OPC UA connection. */
export const OPCUA_PROMPT = 'OPC UA (official OPC Foundation server): Mosaic keeps the session open for you, so never pass sessionName and never try to connect. '
  + 'Find tags with Browse from the Objects folder (nodeId "i=85") or BrowseAll with a small maxDepth; read live values with ReadValues (many nodeIds in one call). '
  + 'History is OPTIONAL in OPC UA: many PLCs and gateways keep none. Before a history question call history_capabilities; if AccessHistoryDataCapability is false, say plainly that this server holds no history and answer from live values (or a historian source) instead of guessing. '
  + 'For trends use history_read_processed with an advertised aggregate (from history_capabilities) and a sensible processingIntervalMilliseconds, not thousands of raw samples. '
  + 'To tell which variables keep history, Read their Historizing attribute (attributeId 16) or look for a "HA Configuration" child in BrowseAll; do not probe with raw history reads. '
  + 'history_read_raw accepts maxResults up to 500 per call: page with history_next and the returned cursor while hasMore is true, and prefer history_read_processed for anything longer than a few hours. '
  + 'For one tag across many machines use screen_fleet_tags with a display-name pattern such as "Plant/**/SpindleTemp" or "**/SpindleTemp". '
  + 'Report the StatusCode: values whose status is not Good are not trustworthy measurements.'
