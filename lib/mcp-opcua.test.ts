import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { classifyTool } from './mcp-policy'
import {
  opcuaDecision, OPCUA_HIDDEN, OPCUA_READ_TOOLS, withSession, sessionLost, ensureOpcSession, opcuaCfgFromValues,
  forgetOpcSession, _resetOpcSessions, OPCUA_SESSION, OpcUaSetupError, activeOpcServer, needsReopen,
} from './mcp-opcua'

// The real tools/list of the OPC Foundation OPC UA MCP Server 2.0.4.3 (profile services,history).
const TOOLS = JSON.parse(fs.readFileSync(path.join(__dirname, 'test-fixtures/opcua-official-mcp-tools.json'), 'utf8')) as Array<{ name: string; description?: string; inputSchema?: unknown; annotations?: Record<string, unknown> }>

describe('curated policy for the official OPC UA MCP server', () => {
  it('covers the real 72-tool list: only reads allowed, every write/method/history-change blocked', () => {
    expect(TOOLS).toHaveLength(72)
    const allowed = TOOLS.filter(t => opcuaDecision(t.name) === 'allow').map(t => t.name)
    for (const n of allowed) {
      const cls = classifyTool({ name: n, description: TOOLS.find(t => t.name === n)!.description, input_schema: TOOLS.find(t => t.name === n)!.inputSchema, annotations: TOOLS.find(t => t.name === n)!.annotations as never }).cls
      expect(cls, n).toBe('read')                               // nothing the classifier sees as a write is pre-approved
    }
    for (const n of ['Write', 'WriteValue', 'Call', 'CallMethod', 'AddNodes', 'DeleteNodes', 'AddReferences', 'DeleteReferences',
      'HistoryUpdate', 'history_insert_values', 'history_delete_range', 'history_update_events', 'CreateSubscription', 'CreateMonitoredItems',
      'Publish', 'SetSecurityConfiguration', 'RegisterServer', 'RegisterNodes', 'TransferSubscriptions']) expect(opcuaDecision(n), n).toBe('block')
    for (const n of ['Browse', 'ReadValues', 'history_read_processed', 'history_read_raw', 'history_capabilities']) expect(opcuaDecision(n), n).toBe('allow')
    // a tool the server adds later is blocked until reviewed
    expect(opcuaDecision('SomethingNew')).toBe('block')
  })
  it('hides session, discovery and configuration tools; every listed name exists on the server', () => {
    const names = new Set(TOOLS.map(t => t.name))
    for (const n of ['Connect', 'ConnectCertificate', 'ConnectJwt', 'Disconnect', 'FindServers', 'FindServersOnNetwork', 'GetEndpoints', 'SetConfiguration']) expect(OPCUA_HIDDEN.has(n), n).toBe(true)
    for (const n of OPCUA_READ_TOOLS) expect(names.has(n), n).toBe(true)
    for (const n of OPCUA_HIDDEN) if (n !== 'SetConfiguration') expect(names.has(n), n).toBe(true)
  })
})

describe('session handling', () => {
  beforeEach(() => _resetOpcSessions())
  const schemaOf = (n: string) => TOOLS.find(t => t.name === n)!.inputSchema

  it('injects Mosaic\'s session name, whatever the AI passed', () => {
    expect(withSession({ nodeIds: ['ns=3;s=X'], sessionName: 'other' }, schemaOf('ReadValues'))).toEqual({ nodeIds: ['ns=3;s=X'], sessionName: OPCUA_SESSION })
    expect(withSession({ cursor: 'c1', sessionName: 'x' }, schemaOf('history_next'))).toEqual({ cursor: 'c1' })   // tool has no session arg
  })
  it('recognises a lost session but not ordinary tool errors', () => {
    expect(sessionLost('No active sessions. Connect first.')).toBe(true)
    expect(sessionLost('Session \'plant\' not found')).toBe(true)
    expect(sessionLost('BadSessionIdInvalid')).toBe(true)
    expect(sessionLost('BadNodeIdUnknown: ns=3;s=Nope')).toBe(false)
  })
  it('maps the form values; Username login only when chosen', () => {
    expect(opcuaCfgFromValues({ OPCUA_ENDPOINT: ' opc.tcp://k:49320 ', OPCUA_CERT_THUMBPRINT: '26:48:32 2c' })).toMatchObject({ endpoint: 'opc.tcp://k:49320', authType: 'Anonymous', thumbprint: '2648322C' })
    expect(opcuaCfgFromValues({ OPCUA_ENDPOINT: 'opc.tcp://k', OPCUA_AUTH: 'Username', OPCUA_USERNAME: 'ro', OPCUA_PASSWORD: 'pw' })).toMatchObject({ authType: 'Username', username: 'ro', password: 'pw' })
  })

  const cfg = { endpoint: 'opc.tcp://plc:4840', authType: 'Username', username: 'reader', password: 's3cret', thumbprint: 'AAAA' }
  function fakeRpc(connectReply: { isError: boolean; text: string } | 'hang' = { isError: false, text: "Connected to opc.tcp://plc:4840 as 'plant'." }) {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
    const rpc = async (tool: string, args: Record<string, unknown>, ms: number) => {
      calls.push({ tool, args })
      if (tool === 'Connect') {
        if (connectReply === 'hang') { await new Promise(r => setTimeout(r, ms + 5)); throw new Error('request timed out') }
        return connectReply
      }
      return { isError: false, text: 'ok' }
    }
    return { calls, rpc }
  }

  it('connects once with the stored login after the certificate matches; later calls reuse it', async () => {
    const f = fakeRpc()
    await ensureOpcSession('c1', 'k1', cfg, f.rpc, { readThumbprints: async () => ['AAAA'] })
    await ensureOpcSession('c1', 'k1', cfg, f.rpc, { readThumbprints: async () => { throw new Error('must not re-check') } })
    const connect = f.calls.filter(c => c.tool === 'Connect')
    expect(connect).toHaveLength(1)
    expect(connect[0].args).toMatchObject({ endpointUrl: 'opc.tcp://plc:4840', name: OPCUA_SESSION, authType: 'Username', username: 'reader', password: 's3cret', autoAcceptCerts: true })
    // a changed login (new key) reconnects
    await ensureOpcSession('c1', 'k2', cfg, f.rpc, { readThumbprints: async () => ['AAAA'] })
    expect(f.calls.filter(c => c.tool === 'Connect')).toHaveLength(2)
  })
  it('fails over to the backup server only when the primary cannot be reached, and reports it', async () => {
    const bcfg = { ...cfg, backup: { endpoint: 'opc.tcp://plc-b:4840', thumbprint: 'BBBB' } }
    const f = fakeRpc()
    const read = async (ep: string) => { if (ep.includes('plc-b')) return ['BBBB']; throw new Error('connect ECONNREFUSED') }
    await ensureOpcSession('fo1', 'k1', bcfg, f.rpc, { readThumbprints: read })
    const connect = f.calls.filter(c => c.tool === 'Connect')
    expect(connect).toHaveLength(1)
    expect(connect[0].args.endpointUrl).toBe('opc.tcp://plc-b:4840')
    expect(activeOpcServer('fo1')).toMatchObject({ role: 'backup', endpoint: 'opc.tcp://plc-b:4840' })
    // primary reachable: primary is used
    const g = fakeRpc()
    await ensureOpcSession('fo2', 'k1', bcfg, g.rpc, { readThumbprints: async (ep: string) => ep.includes('plc-b') ? ['BBBB'] : ['AAAA'] })
    expect(activeOpcServer('fo2')).toMatchObject({ role: 'primary', endpoint: 'opc.tcp://plc:4840' })
    // a CHANGED certificate on the primary never fails over (that needs an administrator)
    await expect(ensureOpcSession('fo3', 'k1', bcfg, fakeRpc().rpc, { readThumbprints: async (ep: string) => ep.includes('plc-b') ? ['BBBB'] : ['ZZZZ'] })).rejects.toThrow(/CHANGED/)
    // both down: both reasons reported
    await expect(ensureOpcSession('fo4', 'k1', bcfg, fakeRpc().rpc, { readThumbprints: async () => { throw new Error('ETIMEDOUT') } })).rejects.toThrow(/Primary server opc.tcp:\/\/plc:4840.*Backup server/)
  })
  it('decides when to switch servers: the current one stopped answering, or the primary is back after 5 minutes', async () => {
    const bcfg = { ...cfg, backup: { endpoint: 'opc.tcp://plc-b:4840', thumbprint: 'BBBB' } }
    await ensureOpcSession('nr1', 'k1', bcfg, fakeRpc().rpc, { readThumbprints: async (ep: string) => ep.includes('plc-b') ? ['BBBB'] : ['AAAA'] })
    expect(await needsReopen('nr1', bcfg, async () => true)).toBeNull()
    expect(await needsReopen('nr1', bcfg, async ep => !ep.includes('//plc:'))).toMatch(/primary server .* stopped answering/)
    expect(await needsReopen('nr1', cfg, async () => false)).toBeNull()                      // no backup: never switch
    // on the backup: fail back only after 5 minutes, and only when the primary answers
    await ensureOpcSession('nr2', 'k1', bcfg, fakeRpc().rpc, { readThumbprints: async (ep: string) => { if (ep.includes('plc-b')) return ['BBBB']; throw new Error('ECONNREFUSED') } })
    expect(await needsReopen('nr2', bcfg, async () => true)).toBeNull()
    activeOpcServer('nr2')!.at -= 6 * 60_000
    expect(await needsReopen('nr2', bcfg, async () => true)).toMatch(/answers again/)
    expect(await needsReopen('nr2', bcfg, async ep => ep.includes('plc-b'))).toBeNull()
  })
  it('reads the backup server settings from the stored values', () => {
    expect(opcuaCfgFromValues({ OPCUA_ENDPOINT: 'opc.tcp://a:1', OPCUA_ENDPOINT_BACKUP: ' opc.tcp://b:1 ', OPCUA_CERT_THUMBPRINT_BACKUP: 'bb:cc' }).backup).toEqual({ endpoint: 'opc.tcp://b:1', thumbprint: 'BBCC' })
    expect(opcuaCfgFromValues({ OPCUA_ENDPOINT: 'opc.tcp://a:1' }).backup).toBeUndefined()
  })
  it('refuses to connect when the server presents a different certificate', async () => {
    const f = fakeRpc()
    await expect(ensureOpcSession('c2', 'k', cfg, f.rpc, { readThumbprints: async () => ['BBBB'] })).rejects.toThrow(/certificate has CHANGED \(now BBBB; confirmed AAAA\)/)
    expect(f.calls.filter(c => c.tool === 'Connect')).toHaveLength(0)
  })
  it('requires a confirmed certificate and an address', async () => {
    const f = fakeRpc()
    await expect(ensureOpcSession('c3', 'k', { ...cfg, thumbprint: undefined }, f.rpc)).rejects.toThrow(/not been confirmed/)
    await expect(ensureOpcSession('c3', 'k', { ...cfg, endpoint: '' }, f.rpc)).rejects.toThrow(/no server address/)
    expect(f.calls).toHaveLength(0)
  })
  it('a hanging connect times out, stops the server retrying, and explains', async () => {
    const f = fakeRpc('hang')
    await expect(ensureOpcSession('c4', 'k', cfg, f.rpc, { readThumbprints: async () => ['AAAA'], connectTimeoutMs: 50 })).rejects.toThrow(/did not accept a session within/)
    expect(f.calls.map(c => c.tool)).toEqual(['Disconnect', 'Connect', 'Disconnect'])
  })
  it('names the cause when the server refuses the login or the client certificate', async () => {
    const bad = fakeRpc({ isError: true, text: 'BadUserAccessDenied (0x801F0000)' })
    await expect(ensureOpcSession('c5', 'k', cfg, bad.rpc, { readThumbprints: async () => ['AAAA'] })).rejects.toThrow(/username or password was rejected/)
    const cert = fakeRpc({ isError: true, text: 'BadSecurityChecksFailed: certificate untrusted' })
    await expect(ensureOpcSession('c6', 'k', cfg, cert.rpc, { readThumbprints: async () => ['AAAA'] })).rejects.toThrow(/does not trust Mosaic's client certificate yet.*OPC UA MCP Server/)
    await expect(ensureOpcSession('c6', 'k', cfg, cert.rpc, { readThumbprints: async () => ['AAAA'] })).rejects.toBeInstanceOf(OpcUaSetupError)
  })
  it('concurrent first calls share one connect; forgetting forces a reconnect', async () => {
    const f = fakeRpc()
    await Promise.all([1, 2, 3, 4].map(() => ensureOpcSession('c7', 'k', cfg, f.rpc, { readThumbprints: async () => ['AAAA'] })))
    expect(f.calls.filter(c => c.tool === 'Connect')).toHaveLength(1)
    forgetOpcSession('c7')
    await ensureOpcSession('c7', 'k', cfg, f.rpc, { readThumbprints: async () => ['AAAA'] })
    expect(f.calls.filter(c => c.tool === 'Connect')).toHaveLength(2)
  })
  it('clamps integer args to the schema maximum', async () => {
    const { withSession } = await import('./mcp-opcua')
    const raw = TOOLS.find(t => t.name === 'history_read_raw')!
    const a = withSession({ nodeId: 'x', maxResults: 10000, sessionName: 'evil' }, raw.inputSchema)
    expect(a.maxResults).toBe(500)
    expect(a.sessionName).toBe('plant')
  })
  it('a hung connect names the real cause from the logged status codes', async () => {
    const { connectTimeoutMessage } = await import('./mcp-opcua')
    const cfg = { endpoint: 'opc.tcp://h:4840', thumbprint: 'AA', authType: 'Username' as const, username: 'bob' }
    expect(connectTimeoutMessage(cfg, 25000, ['BadCertificateUntrusted', 'BadUserAccessDenied'], 'urn:x')).toMatch(/rejected the login \(BadUserAccessDenied\).*username "bob"/)
    expect(connectTimeoutMessage({ ...cfg, authType: 'Anonymous' }, 25000, ['BadIdentityTokenRejected'])).toMatch(/does not allow anonymous/)
    expect(connectTimeoutMessage(cfg, 25000, ['BadSecurityChecksFailed'], 'urn:x')).toMatch(/trust the client certificate named "OPC UA MCP Server" \(application URI urn:x\)/)
    expect(connectTimeoutMessage(cfg, 25000, ['BadSecurityModeRejected'])).toMatch(/security settings/)
    expect(connectTimeoutMessage(cfg, 25000, ['BadNotConnected'])).toMatch(/server is running/)
    expect(connectTimeoutMessage(cfg, 25000, [])).toMatch(/usual cause on a first connection/)
  })
  it('ensureOpcSession uses recentCodes on a timeout', async () => {
    const { ensureOpcSession, _resetOpcSessions } = await import('./mcp-opcua')
    _resetOpcSessions()
    const rpc = async (tool: string) => { if (tool === 'Connect') throw new Error('timed out'); return { isError: false, text: 'ok' } }
    await expect(ensureOpcSession('cX', 'k', { endpoint: 'opc.tcp://h:4840', thumbprint: 'AA', authType: 'Username', username: 'u' }, rpc,
      { readThumbprints: async () => ['AA'], recentCodes: async () => ['BadUserAccessDenied'] })).rejects.toThrow(/rejected the login/)
  })
})

import { opcErrorDiagnosis } from './mcp-opcua'
describe('opcErrorDiagnosis', () => {
  it('names the cause from recent status codes, login first', () => {
    expect(opcErrorDiagnosis(['BadSecureChannelClosed', 'BadUserAccessDenied', 'BadSessionIdInvalid'])).toMatch(/rejecting Mosaic's login \(BadUserAccessDenied\)/)
    expect(opcErrorDiagnosis(['BadSecurityChecksFailed'])).toMatch(/does not trust/)
    expect(opcErrorDiagnosis(['BadSecureChannelClosed'])).toMatch(/connection to the server is failing/)
    expect(opcErrorDiagnosis(['BadNodeIdUnknown'])).toBe('')
  })
})

import * as O2 from './mcp-opcua'
describe('session reopen uses a new session name', () => {
  it('rotates the name on a lost session and disconnects the old one before connecting', async () => {
    O2._resetOpcSessions()
    const calls: Array<[string, Record<string, unknown>]> = []
    const rpc = async (tool: string, args: Record<string, unknown>) => { calls.push([tool, args]); return { isError: false, text: 'Connected to opc.tcp://x' } }
    const cfg = { endpoint: 'opc.tcp://k:49320', authType: 'Username', username: 'u', password: 'p', thumbprint: 'AB' } as never
    const deps = { readThumbprints: async () => ['AB'] }
    await O2.ensureOpcSession('C1', 'k1', cfg, rpc, deps)
    expect(O2.sessionNameFor('C1')).toBe('plant')
    expect(calls.find(c => c[0] === 'Connect')![1].name).toBe('plant')
    O2.forgetOpcSession('C1', { rotate: true })
    calls.length = 0
    await O2.ensureOpcSession('C1', 'k1', cfg, rpc, deps)
    expect(O2.sessionNameFor('C1')).toBe('plant-1')
    expect(calls.map(c => `${c[0]}:${c[1].sessionName ?? c[1].name}`)).toEqual(['Disconnect:plant', 'Disconnect:plant-1', 'Connect:plant-1'])
    O2.forgetOpcSession('C1')   // plain forget keeps the name
    expect(O2.sessionNameFor('C1')).toBe('plant-1')
  })
})
