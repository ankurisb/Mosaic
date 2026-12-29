// PTC Kepware connector: Configuration API inventory, findings, GET-only guard, and the query_kepware tool.
// The fake project mirrors the Kepware 7.1 lab (Modbus, Siemens S7, ControlLogix, Simulator; Dec 2026).
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  allowedPath, readInventory, selectTags, configFindings, eventFindings, readEvents, deviceHost, dataTypeName, suspectFloat,
  parseReadValues, parseKepwareUrl, kepwareCfgFromValues, isOpcUaCatalog, httpError, _resetKepwareCache, type KepwareCfg, type KepwareFetch,
} from './mcp-kepware'

const N = 'common.ALLTYPES_NAME'
const tag = (name: string, addr: string, dt: number, rw = 0, scan = 1000) => ({ [N]: name, 'servermain.TAG_ADDRESS': addr, 'servermain.TAG_DATA_TYPE': dt, 'servermain.TAG_READ_WRITE_ACCESS': rw, 'servermain.TAG_SCAN_RATE_MILLISECONDS': scan })
const PROJECT: Record<string, unknown> = {
  '/project': { 'uaserverinterface.PROJECT_OPC_UA_ANONYMOUS_LOGIN': false },
  '/project/channels': [
    { [N]: 'ModbusLab', 'servermain.MULTIPLE_TYPES_DEVICE_DRIVER': 'Modbus TCP/IP Ethernet' },
    { [N]: 'S7Lab', 'servermain.MULTIPLE_TYPES_DEVICE_DRIVER': 'Siemens TCP/IP Ethernet' },
    { [N]: 'LogixLab', 'servermain.MULTIPLE_TYPES_DEVICE_DRIVER': 'Allen-Bradley ControlLogix Ethernet' },
    { [N]: 'Local', 'servermain.MULTIPLE_TYPES_DEVICE_DRIVER': 'Modbus TCP/IP Ethernet' },
    { [N]: 'SimLab', 'servermain.MULTIPLE_TYPES_DEVICE_DRIVER': 'Simulator' },
  ],
  '/project/channels/ModbusLab/devices': [{ [N]: 'Press01', 'servermain.DEVICE_ID_STRING': '<10.20.1.75>.1', 'modbus_ethernet.DEVICE_FIRST_WORD_LOW': false }],
  '/project/channels/ModbusLab/devices/Press01/tags': [tag('Parts', '400001', 5), tag('Temperature', '400004', 8), tag('Running', '000001', 1)],
  '/project/channels/ModbusLab/devices/Press01/tag_groups': [{ [N]: 'Bulk' }],
  '/project/channels/ModbusLab/devices/Press01/tag_groups/Bulk/tags': Array.from({ length: 1000 }, (_, i) => tag(`R${String(i + 10).padStart(4, '0')}`, String(400011 + i), 5)),
  '/project/channels/ModbusLab/devices/Press01/tag_groups/Bulk/tag_groups': [],
  '/project/channels/S7Lab/devices': [{ [N]: 'Press02', 'servermain.DEVICE_ID_STRING': '10.20.1.75', 'servermain.DEVICE_MODEL': 1 }],
  '/project/channels/S7Lab/devices/Press02/tags': [tag('Counter', 'DB1.DBW0', 5), tag('Pressure', 'DB1.DBD4', 8), tag('LineName', 'DB1.STRING20.10', 0)],
  '/project/channels/S7Lab/devices/Press02/tag_groups': [],
  '/project/channels/LogixLab/devices': [{ [N]: 'Line2PLC', 'servermain.DEVICE_ID_STRING': '<10.20.1.75>,1,0' }],
  '/project/channels/LogixLab/devices/Line2PLC/tags': [tag('Counter', 'Counter', 6), tag('ArrAll', 'Arr{5}', 26)],
  '/project/channels/LogixLab/devices/Line2PLC/tag_groups': [],
  '/project/channels/Local/devices': [{ [N]: 'Loop', 'servermain.DEVICE_ID_STRING': '<127.0.0.1>.1', 'modbus_ethernet.DEVICE_FIRST_WORD_LOW': true }],
  '/project/channels/Local/devices/Loop/tags': [tag('Value', '400001', 4)],
  '/project/channels/Local/devices/Loop/tag_groups': [],
  '/project/channels/SimLab/devices': [{ [N]: 'Line1', 'servermain.DEVICE_ID_STRING': '1', 'servermain.DEVICE_SIMULATED': true }],
  '/project/channels/SimLab/devices/Line1/tags': [tag('Ramp', 'RAMP (120, 0, 100, 1)', 8)],
  '/project/channels/SimLab/devices/Line1/tag_groups': [],
  '/event_log?limit=500': [
    { timestamp: '2026-12-28T20:00:01.000', event: 'Warning', source: 'Allen-Bradley ControlLogix Ethernet', message: 'LogixLab.Line2PLC | Device is not responding.' },
    { timestamp: '2026-12-28T20:05:01.000', event: 'Warning', source: 'Allen-Bradley ControlLogix Ethernet', message: 'LogixLab.Line2PLC | Device is not responding.' },
    { timestamp: '2026-12-28T19:00:00.000', event: 'Warning', source: 'Kepware Server', message: 'Feature Modbus Ethernet is time limited and will expire at the end of the demo period.' },
    { timestamp: '2026-12-28T18:00:00.000', event: 'Information', source: 'Kepware Server', message: 'Runtime service started.' },
  ],
}
const cfg: KepwareCfg = { url: 'https://10.20.1.104:57512', host: '10.20.1.104', port: 57512, username: 'mosaic-reader', password: 'x', certSha256: 'AB'.repeat(32) }
const seen: string[] = []
const fake: KepwareFetch = async (_c, path) => {
  seen.push(path)
  if (!allowedPath(path)) throw new Error('guard')
  const key = decodeURIComponent(path).replace(/limit=\d+/, 'limit=500')
  const body = PROJECT[key]
  return body === undefined ? { status: 404, body: '{"message":"not found"}' } : { status: 200, body: JSON.stringify(body) }
}

beforeEach(() => { _resetKepwareCache(); seen.length = 0 })

describe('Kepware Configuration API client', () => {
  it('reads only project, event-log and status paths (never admin, never write)', () => {
    for (const p of ['/project', '/project/channels/A/devices', '/event_log?limit=10', '/status']) expect(allowedPath(p), p).toBe(true)
    for (const p of ['/admin', '/admin/server_users', '/admin/ua_endpoints', '/doc', '/project/../admin', 'project', '/config/v1/project']) expect(allowedPath(p), p).toBe(false)
  })
  it('requires HTTPS and parses the address', () => {
    expect(parseKepwareUrl('10.20.1.104:57512')).toEqual({ url: 'https://10.20.1.104:57512', host: '10.20.1.104', port: 57512 })
    expect(parseKepwareUrl('https://kep01.plant.local')).toMatchObject({ port: 57512 })
    expect(() => parseKepwareUrl('http://10.20.1.104:57412')).toThrow(/HTTPS/)
  })
  it('uses the OPC UA login for the Configuration API unless one is given', () => {
    const a = kepwareCfgFromValues({ KEPWARE_CONFIG_URL: 'https://k:57512', OPCUA_USERNAME: 'mosaic-reader', OPCUA_PASSWORD: 'p1', KEPWARE_CONFIG_CERT_SHA256: 'ab:cd' })
    expect(a).toMatchObject({ username: 'mosaic-reader', password: 'p1', certSha256: 'ABCD' })
    const b = kepwareCfgFromValues({ KEPWARE_CONFIG_URL: 'https://k', OPCUA_USERNAME: 'u', OPCUA_PASSWORD: 'p1', KEPWARE_API_USER: 'api', KEPWARE_API_PASSWORD: 'p2' })
    expect(b).toMatchObject({ username: 'api', password: 'p2' })
  })
  it('explains 401 as login or permission (Kepware does not send 403 for a known user)', () => {
    expect(httpError(401, '/project', '')).toMatch(/username and password.*permission/)
  })
  it('kepware values travel the OPC UA path', () => { expect(isOpcUaCatalog('kepware')).toBe(true); expect(isOpcUaCatalog('opcua')).toBe(true); expect(isOpcUaCatalog('litmus')).toBe(false) })
})

describe('inventory: driver-agnostic', () => {
  it('lists every channel, device and tag across protocols, with nested groups and node ids', async () => {
    const inv = await readInventory('c1', cfg, { fetcher: fake })
    expect(inv.channels.map(c => c.driver)).toEqual(['Modbus TCP/IP Ethernet', 'Siemens TCP/IP Ethernet', 'Allen-Bradley ControlLogix Ethernet', 'Modbus TCP/IP Ethernet', 'Simulator'])
    expect(inv.tags.length).toBe(3 + 1000 + 3 + 2 + 1 + 1)
    const p = inv.tags.find(t => t.tag === 'Pressure')!
    expect(p).toMatchObject({ channel: 'S7Lab', device: 'Press02', address: 'DB1.DBD4', data_type: 'Float', node_id: 'ns=2;s=S7Lab.Press02.Pressure' })
    expect(inv.tags.find(t => t.tag === 'R1009')!.node_id).toBe('ns=2;s=ModbusLab.Press01.Bulk.R1009')
    expect(inv.tags.find(t => t.tag === 'ArrAll')!.data_type).toBe('Long Array')
    // cached
    const n = seen.length; await readInventory('c1', cfg, { fetcher: fake }); expect(seen.length).toBe(n)
  })
  it('filters and pages', async () => {
    const inv = await readInventory('c1', cfg, { fetcher: fake })
    expect(selectTags(inv, { match: '*Pressure' }).rows.map(r => r.tag)).toEqual(['Pressure'])
    const pg = selectTags(inv, { device: 'Press01', limit: 400 })
    expect(pg).toMatchObject({ total: 1003, complete: false })
    expect(pg.rows.length).toBe(400)
    expect(selectTags(inv, { device: 'press01', offset: 800, limit: 400 }).complete).toBe(true)
    expect(selectTags(inv, { match: 'DB1.' }).total).toBe(3)
  })
  it('data types', () => { expect(dataTypeName(8)).toBe('Float'); expect(dataTypeName(6)).toBe('Long'); expect(dataTypeName(0)).toBe('String'); expect(dataTypeName(21)).toBe('Boolean Array') })
})

describe('findings: wrong values with Good quality', () => {
  it('flags Modbus server mode, simulated devices and word order', async () => {
    const inv = await readInventory('c1', cfg, { fetcher: fake })
    const f = configFindings(inv, ['10.20.1.104'])
    const codes = f.map(x => `${x.code}@${x.where}`)
    expect(codes).toContain('modbus_server_mode@Local.Loop')
    expect(codes).toContain('device_simulated@SimLab.Line1')
    expect(codes).toContain('modbus_word_order@ModbusLab.Press01')   // has a Float tag
    expect(codes).not.toContain('modbus_server_mode@ModbusLab.Press01')
    expect(codes.filter(c => c.startsWith('modbus_server_mode'))).toHaveLength(1)
  })
  it('server mode also when the device ID is the Kepware server\'s own address', async () => {
    const inv = await readInventory('c1', cfg, { fetcher: fake })
    inv.devices[0] = { ...inv.devices[0], id: '<10.20.1.104>.1' }
    expect(configFindings(inv, ['10.20.1.104']).some(x => x.code === 'modbus_server_mode' && x.where === 'ModbusLab.Press01')).toBe(true)
  })
  it('anonymous OPC UA', async () => {
    const inv = await readInventory('c1', cfg, { fetcher: fake })
    inv.project = { 'uaserverinterface.PROJECT_OPC_UA_ANONYMOUS_LOGIN': true }
    expect(configFindings(inv, []).some(x => x.code === 'opcua_anonymous')).toBe(true)
  })
  it('device host parsing per driver format', () => {
    expect(deviceHost('<10.0.0.5>.1')).toBe('10.0.0.5'); expect(deviceHost('10.0.0.5')).toBe('10.0.0.5'); expect(deviceHost('<10.0.0.5>,1,0')).toBe('10.0.0.5'); expect(deviceHost('plc7.local')).toBe('plc7.local')
  })
  it('event log: folds repeats, finds licence limits and devices not responding', async () => {
    const ev = await readEvents(cfg, { limit: 500, level: 'warning' }, fake)
    expect(ev.matched).toBe(3); expect(ev.distinct).toBe(2)
    expect(ev.events.find(e => /not responding/.test(e.message))!.count).toBe(2)
    const f = eventFindings(ev.events)
    expect(f.find(x => x.code === 'licence_time_limited')!.message).toMatch(/Modbus Ethernet/)
    expect(f.find(x => x.code === 'device_comms')!.where).toBe('LogixLab.Line2PLC')
  })
  it('suspect floats (word order) — real readings pass', () => {
    for (const v of [21.5, 0, -40, 37.25, 1e6]) expect(suspectFloat(v), String(v)).toBe(false)
    for (const v of [1.2e-41, 3.4e38, -2.1e35]) expect(suspectFloat(v), String(v)).toBe(true)
  })
  it('parses ReadValues replies (array, wrapped or JSON text)', () => {
    const ids = ['ns=2;s=A._System._Error', 'ns=2;s=B._System._Error']
    const a = parseReadValues({ result: [{ nodeId: ids[0], value: false, statusCode: 'Good' }, { nodeId: ids[1], value: true, statusCode: 'Good' }] }, ids)
    expect(a.get(ids[1])!.value).toBe(true)
    const b = parseReadValues({ result: JSON.stringify({ values: [{ value: true, statusCode: 'Good' }, { value: null, statusCode: 'BadNodeIdUnknown' }] }) }, ids)
    expect(b.get(ids[0])!.value).toBe(true); expect(b.get(ids[1])!.status).toBe('BadNodeIdUnknown')
  })
})

// ── query_kepware end to end (DB, decrypt and OPC UA reads faked) ───────────────────────────────────
const conn = { id: 'K1', label: 'Kepware lab', enabled: 1, catalog_id: 'kepware', env_enc: 'ENC' }
let vals: Record<string, string> = {}
vi.mock('./db', () => ({ getDb: () => async () => [conn] }))
vi.mock('./encrypt', () => ({ decrypt: () => JSON.stringify(vals), encrypt: (s: string) => s }))
vi.mock('./audit', () => ({ audit: async () => {} }))
const reads: Array<{ tool: string; args: Record<string, unknown> }> = []
vi.mock('./mcp-gateway', () => ({
  callMcpTool: async (_id: string, tool: string, args: { nodeIds: string[] }) => {
    reads.push({ tool, args })
    return { result: args.nodeIds.map(n => n.includes('LogixLab') ? { nodeId: n, value: true, statusCode: 'Good' }
      : n.endsWith('Temperature') ? { nodeId: n, value: 1.4e-41, statusCode: 'Good' }
      : n.endsWith('_Error') ? { nodeId: n, value: false, statusCode: 'Good' } : { nodeId: n, value: 37.25, statusCode: 'Good' }) }
  },
}))

describe('query_kepware tool', () => {
  beforeEach(async () => {
    vals = { OPCUA_ENDPOINT: 'opc.tcp://10.20.1.104:49320', OPCUA_USERNAME: 'mosaic-reader', OPCUA_PASSWORD: 'x', KEPWARE_CONFIG_URL: 'https://10.20.1.104:57512', KEPWARE_CONFIG_CERT_SHA256: 'AB'.repeat(32) }
    reads.length = 0
    const { _kepInternal, _resetKepwareServerCache } = await import('./kepware-tools'); _kepInternal.fetcher = fake
    _kepInternal.sleep = async () => {}; _kepInternal.opcCertValidTo = async () => '2036-12-25T00:00:00.000Z'; _kepInternal.cfgCertValidTo = async () => '2036-12-25T00:00:00.000Z'
    _resetKepwareServerCache(); _resetKepwareCache()
  })
  it('inventory returns node ids to read and pages large projects', async () => {
    const { queryKepware } = await import('./kepware-tools')
    const r = await queryKepware({ connection_id: 'K1', action: 'inventory', match: '*Temperature' }) as Record<string, unknown>
    expect(r.tags_total_in_project).toBe(1010)
    expect((r.tags as Array<{ node_id: string }>).map(t => t.node_id)).toEqual(['ns=2;s=ModbusLab.Press01.Temperature'])
    const all = await queryKepware({ connection_id: 'K1', action: 'inventory' }) as Record<string, unknown>
    expect(all.complete).toBe(false); expect(String(all.continuation)).toMatch(/offset 200/)
  })
  it('health: device error flag over OPC UA, word-order float, server mode, licence, comms', async () => {
    const { queryKepware } = await import('./kepware-tools')
    const r = await queryKepware({ connection_id: 'K1', action: 'health' }) as { summary: Record<string, number>; findings: Array<{ code: string; where: string; severity: string }> }
    expect(reads.every(r => r.tool === 'ReadValues')).toBe(true)
    expect(reads.some(r => (r.args.nodeIds as string[]).includes('ns=2;s=LogixLab.Line2PLC._System._Error'))).toBe(true)
    const codes = r.findings.map(f => `${f.code}@${f.where}`)
    expect(codes).toContain('device_error@LogixLab.Line2PLC')
    expect(codes).toContain('float_word_order@ModbusLab.Press01.Temperature')
    expect(codes).toContain('modbus_server_mode@Local.Loop')
    expect(codes).toContain('licence_time_limited@Licensing')
    expect(r.summary.devices_with_errors).toBe(1)
    // ModbusLab.Press01 had no comms errors; LogixLab is failing now, so its event-log errors stay as a warning
    expect(r.findings.find(f => f.where === 'LogixLab.Line2PLC' && f.code === 'device_comms')!.severity).toBe('warning')
    expect(r.findings[0].severity).toBe('error')
  })
  it('with a backup: names the server that answered, and says so when the answer came from cache', async () => {
    const { queryKepware, _kepInternal } = await import('./kepware-tools')
    vals = { ...vals, KEPWARE_CONFIG_URL_BACKUP: 'https://10.20.1.65:57512', KEPWARE_CONFIG_CERT_SHA256_BACKUP: 'CD'.repeat(32), OPCUA_ENDPOINT_BACKUP: 'opc.tcp://10.20.1.65:49320', OPCUA_CERT_THUMBPRINT_BACKUP: 'EF' }
    const { _resetKepwareFailover } = await import('./mcp-kepware'); _resetKepwareFailover()
    _kepInternal.fetcher = (async (c: KepwareCfg, p: string) => { if (c.host === '10.20.1.104') throw new Error('ETIMEDOUT'); return fake(c, p) }) as KepwareFetch
    _kepInternal.probe = async (h: string) => h !== '10.20.1.104'
    const r1 = await queryKepware({ connection_id: 'K1', action: 'inventory', match: '*Temperature' }) as { servers: Record<string, string> }
    expect(r1.servers.configuration_api).toMatch(/^BACKUP server https:\/\/10.20.1.65:57512 \(primary https:\/\/10.20.1.104:57512 unreachable/)
    const r2 = await queryKepware({ connection_id: 'K1', action: 'inventory', match: '*Temperature' }) as { servers: Record<string, string> }
    expect(r2.servers.configuration_api).toMatch(/not contacted for this answer/)
    _resetKepwareFailover(); _kepInternal.probe = undefined
  })
  it('event-log errors for a device that communicates now are reported as resolved', async () => {
    const { queryKepware, _kepInternal } = await import('./kepware-tools')
    _kepInternal.read = (async (_id: string, _t: string, args: { nodeIds: string[] }) => ({ result: args.nodeIds.map(n => ({ nodeId: n, value: n.endsWith('_Error') ? false : 21.5, statusCode: 'Good' })) })) as never
    const r = await queryKepware({ connection_id: 'K1', action: 'health' }) as { summary: Record<string, unknown>; findings: Array<{ code: string; where: string; severity: string }> }
    _kepInternal.read = undefined
    expect(r.findings.find(f => f.where === 'LogixLab.Line2PLC')).toMatchObject({ code: 'device_comms_resolved', severity: 'info' })
    expect(r.summary.devices_with_errors).toBe(0)
  })
  it('if device status cannot be read, it does not claim zero device errors', async () => {
    const { queryKepware, _kepInternal } = await import('./kepware-tools')
    _kepInternal.read = (async () => ({ error: 'BadSecurityChecksFailed' })) as never
    const r = await queryKepware({ connection_id: 'K1', action: 'health' }) as { summary: Record<string, unknown>; findings: Array<{ code: string }> }
    _kepInternal.read = undefined
    expect(r.summary.devices_with_errors).toBeNull()
    expect(r.findings.some(f => f.code === 'opcua_unreadable')).toBe(true)
  })
  it('read: every matching tag in batches of 500, counts and min/max computed in code', async () => {
    const { queryKepware, _kepInternal } = await import('./kepware-tools')
    const calls: number[] = []
    _kepInternal.read = (async (_id: string, _t: string, args: { nodeIds: string[] }) => { calls.push(args.nodeIds.length); return { result: args.nodeIds.map(n => ({ nodeId: n, value: Number(n.slice(-4)), statusCode: n.endsWith('R0500') ? 'BadCommunicationError' : 'Good' })) } }) as never
    const r = await queryKepware({ connection_id: 'K1', action: 'read', device: 'Press01', match: '*.Bulk.*' }) as Record<string, unknown>
    _kepInternal.read = undefined
    expect(calls.filter(n => n > 3)).toEqual([500, 500])   // after the namespace and clock reads
    expect(r.tags_read).toBe(1000)
    expect(r.by_status).toEqual({ Good: 999, BadCommunicationError: 1 })
    expect(r.numeric_stats_good_fresh_only).toMatchObject({ numeric_good_fresh: 999, min: 10, max: 1009, max_tag: 'ModbusLab.Press01.Bulk.R1009' })
    expect((r.rows as unknown[]).length).toBe(1)
    const unfiltered = await queryKepware({ connection_id: 'K1', action: 'read' }) as { error: string }
    expect(unfiltered.error).toMatch(/narrow/)
  })
  it('without the Configuration API it says what still works', async () => {
    delete vals.KEPWARE_CONFIG_URL
    const { queryKepware } = await import('./kepware-tools')
    const r = await queryKepware({ connection_id: 'K1', action: 'health' }) as { error: string }
    expect(r.error).toMatch(/not set up.*ReadValues/)
  })
  it('refuses non-Kepware connections', async () => {
    conn.catalog_id = 'opcua'
    const { queryKepware } = await import('./kepware-tools')
    expect(((await queryKepware({ connection_id: 'K1', action: 'inventory' })) as { error: string }).error).toMatch(/not a Kepware connection/)
    conn.catalog_id = 'kepware'
  })
})

// ── Hardening (1.6.209) ─────────────────────────────────────────────────────────────────────────────
import { qualityClass, isStale, certExpiryFinding, eventUtc, offsetMinutes, kepwareNamespaceIndex, normTs } from './mcp-kepware'
import * as M from './mcp-kepware'

describe('hardening helpers', () => {
  it('quality classes keep Uncertain apart', () => {
    expect(qualityClass('Good')).toBe('good'); expect(qualityClass('GoodLocalOverride')).toBe('good')
    expect(qualityClass('UncertainLastUsableValue')).toBe('uncertain'); expect(qualityClass('BadCommunicationError')).toBe('bad'); expect(qualityClass('not returned')).toBe('bad')
  })
  it('stale after 3 × scan rate, at least 60 s', () => {
    const now = Date.parse('2026-12-29T01:00:00Z')
    expect(isStale('2026-12-29T00:59:30Z', 1000, now)).toBe(false)
    expect(isStale('2026-12-29T00:58:30Z', 1000, now)).toBe(true)
    expect(isStale('2026-12-29T00:58:30Z', 60_000, now)).toBe(false)   // 3 min allowed for a 60 s scan
    expect(isStale(undefined, 1000, now)).toBe(false)
    expect(normTs('2026-12-29T00:58:30.1234567Z')).toBe('2026-12-29T00:58:30.123Z')
  })
  it('certificate expiry: warning within 30 days, error when expired', () => {
    const now = Date.parse('2026-12-29T00:00:00Z')
    expect(certExpiryFinding('2027-01-10T00:00:00Z', 'X', now)!.severity).toBe('warning')
    expect(certExpiryFinding('2026-12-01T00:00:00Z', 'X', now)!.severity).toBe('error')
    expect(certExpiryFinding('2036-12-25T00:00:00Z', 'X', now)).toBeNull()
  })
  it('Kepware local event times to UTC (IST server)', () => {
    expect(offsetMinutes('2026-12-29T00:00:00.000Z', '2026-12-29T05:30:00.000')).toBe(330)
    expect(eventUtc('2026-12-29T05:45:10.500', 330)).toBe('2026-12-29T00:15:10.500Z')
    expect(eventUtc('2026-12-29T05:45:10', null)).toBeUndefined()
  })
  it('namespace index from the NamespaceArray', () => {
    expect(kepwareNamespaceIndex(['http://opcfoundation.org/UA/', 'urn:x:server', 'KEPServerEX'])).toBe(2)
    // Kepware 7.1 live: the server URI also contains KEPServerEX and comes first
    expect(kepwareNamespaceIndex(['http://opcfoundation.org/UA/', 'urn:EC2AMAZ-LHVAHNI:PTC.KepwareServer:UA%20Server', 'KEPServerEX'])).toBe(2)
    expect(kepwareNamespaceIndex(['http://opcfoundation.org/UA/', 'urn:host:KEPServerEX:UA Server', 'KEPServerEX'])).toBe(2)
    expect(kepwareNamespaceIndex(['http://opcfoundation.org/UA/', 'KEPServerEX'])).toBe(1)
    expect(kepwareNamespaceIndex('nope')).toBeNull()
  })
  it('event log reach: a full page covering under an hour is flagged busy', async () => {
    const flood = Array.from({ length: 1000 }, (_, i) => ({ timestamp: new Date(Date.parse('2026-12-29T00:00:00Z') + i * 1000).toISOString().replace('Z', ''), event: 'Warning', source: 'Modbus TCP/IP Ethernet', message: `ModbusLab.Press01 | Device is not responding. ${i % 3}` }))
    const f: KepwareFetch = async () => ({ status: 200, body: JSON.stringify(flood) })
    const ev = await readEvents(cfg, { limit: 1000 }, f)
    expect(ev.reach_warning).toMatch(/less than an hour/)
    expect(ev.distinct).toBe(3)
  })
})

describe('read: stale and uncertain values', () => {
  beforeEach(async () => {
    vals = { OPCUA_ENDPOINT: 'opc.tcp://10.20.1.104:49320', OPCUA_USERNAME: 'mosaic-reader', OPCUA_PASSWORD: 'x', KEPWARE_CONFIG_URL: 'https://10.20.1.104:57512', KEPWARE_CONFIG_CERT_SHA256: 'AB'.repeat(32) }
    const { _kepInternal, _resetKepwareServerCache } = await import('./kepware-tools'); _kepInternal.fetcher = fake; _kepInternal.sleep = async () => {}
    _resetKepwareServerCache(); _resetKepwareCache()
  })
  it('uses Kepware\'s clock and namespace, flags stale Good values and keeps Uncertain apart', async () => {
    const { queryKepware, _kepInternal } = await import('./kepware-tools')
    const NOW = '2026-12-29T01:00:00.0000000Z'
    _kepInternal.read = (async (_id: string, _t: string, args: { nodeIds: string[] }) => ({ result: args.nodeIds.map(n =>
      n === 'i=2255' ? { nodeId: n, value: ['http://opcfoundation.org/UA/', 'urn:kep', 'KEPServerEX'], statusCode: 'Good' }
      : n.endsWith('_System._DateTime') ? { nodeId: n, value: '2026-12-29T01:00:00', statusCode: 'Good' }
      : n.endsWith('_DateTimeLocal') ? { nodeId: n, value: '2026-12-29T06:30:00', statusCode: 'Good' }
      : n.endsWith('Pressure') ? { nodeId: n, value: 37.25, statusCode: 'Good', sourceTimestamp: '2026-12-29T00:50:00.0000000Z' }
      : n.endsWith('Counter') ? { nodeId: n, value: 5, statusCode: 'UncertainLastUsableValue', sourceTimestamp: NOW }
      : { nodeId: n, value: 1, statusCode: 'Good', sourceTimestamp: NOW }) })) as never
    const r = await queryKepware({ connection_id: 'K1', action: 'read', device: 'Press02' }) as Record<string, any>
    const ev = await queryKepware({ connection_id: 'K1', action: 'events' }) as Record<string, any>
    _kepInternal.read = undefined
    expect(r.by_quality).toMatchObject({ good: 2, uncertain: 1, stale_good: 1 })
    expect(r.stale_note).toMatch(/cached/); expect(r.uncertain_note).toMatch(/Uncertain/)
    expect(r.numeric_stats_good_fresh_only).toMatchObject({ numeric_good_fresh: 1 })   // stale Pressure and Uncertain Counter left out
    expect(r.kepware_clock_utc).toBe('2026-12-29T01:00:00.000Z')
    expect(ev.kepware_time_zone).toBe('UTC+05:30')
    expect(ev.events[0].last_utc).toBeDefined()
  })
  it('data-access rules gate query_kepware in the tool dispatcher', async () => {
    const src = (await import('node:fs')).readFileSync(require('node:path').join(__dirname, 'tools.ts'), 'utf8')
    const block = src.slice(src.indexOf("case 'query_kepware'"), src.indexOf("case 'query_kepware'") + 600)
    expect(block).toMatch(/applyDataAccessRules/)
  })
})

describe('inventory via content=serialize', () => {
  it('reads a channel in one request (nested groups, defaults omitted) and shares concurrent reads', async () => {
    _resetKepwareCache()
    let calls = 0
    const ser: KepwareFetch = async (_c, path) => {
      calls++
      if (path === '/project') return { status: 200, body: '{}' }
      if (path === '/project/channels') return { status: 200, body: JSON.stringify([{ [N]: 'Plant Area 1', 'servermain.MULTIPLE_TYPES_DEVICE_DRIVER': 'Simulator' }]) }
      if (path === '/project/channels/Plant%20Area%201?content=serialize') return { status: 200, body: JSON.stringify({ channels: { [N]: 'Plant Area 1', devices: [
        { [N]: 'Line A Robot', 'servermain.DEVICE_ID_STRING': '1', tag_groups: [{ [N]: 'Cell 3', tag_groups: [{ [N]: 'Station 7', tag_groups: [{ [N]: 'Axis Group', tag_groups: [{ [N]: 'Motor Set', tags: [tag('Motor Temp 1', 'RAMP (1000, 20, 80, 1)', 8)] }] }] }] }] },
      ] } }) }
      return { status: 404, body: '{}' }
    }
    const [a, b] = await Promise.all([readInventory('S1', cfg, { fetcher: ser }), readInventory('S1', cfg, { fetcher: ser })])
    expect(a).toBe(b)
    expect(calls).toBe(3)
    expect(a.tags[0].node_id).toBe('ns=2;s=Plant Area 1.Line A Robot.Cell 3.Station 7.Axis Group.Motor Set.Motor Temp 1')
    expect(a.devices[0]).toMatchObject({ simulated: false, collecting: true })
  })
})

describe('licence expiry from the event log', () => {
  const ev = (last: string, message: string) => ({ event: 'Warning', source: 'Licensing', message, count: 1, last })
  it('expired and not restarted → error naming the drivers', () => {
    const f = eventFindings([
      ev('2026-12-29T03:55:24', 'Stopping Modbus TCP/IP Ethernet device driver.'),
      ev('2026-12-29T03:55:13', 'Time limited usage period on feature Modbus TCP/IP Ethernet has expired.'),
      ev('2026-12-29T01:54:30', 'Starting Modbus TCP/IP Ethernet device driver.'),
      ev('2026-12-29T01:54:30', 'Feature Modbus TCP/IP Ethernet is time limited and will expire on 12/29/2026 at  3:55 AM.'),
    ])
    expect(f.find(x => x.code === 'licence_expired')).toMatchObject({ severity: 'error' })
    expect(f.find(x => x.code === 'licence_expired')!.message).toMatch(/Modbus TCP\/IP Ethernet/)
    expect(f.some(x => x.code === 'licence_time_limited')).toBe(false)
  })
  it('driver started again after the expiry → no expiry error', () => {
    const f = eventFindings([
      ev('2026-12-29T04:05:00', 'Starting Modbus TCP/IP Ethernet device driver.'),
      ev('2026-12-29T03:55:13', 'Time limited usage period on feature Modbus TCP/IP Ethernet has expired.'),
    ])
    expect(f.some(x => x.code === 'licence_expired')).toBe(false)
  })
})

describe('backup Kepware server', () => {
  const vals = { KEPWARE_CONFIG_URL: 'https://kep-a:57512', KEPWARE_CONFIG_CERT_SHA256: 'aa', KEPWARE_USERNAME: 'reader', KEPWARE_PASSWORD: 'pw',
    KEPWARE_CONFIG_URL_BACKUP: 'https://kep-b:57512', KEPWARE_CONFIG_CERT_SHA256_BACKUP: 'bb' }
  it('takes the login from the primary and its own pinned certificate', () => {
    const b = M.kepwareBackupCfg(vals)!
    expect(b).toMatchObject({ host: 'kep-b', port: 57512, certSha256: 'BB' })
    expect(M.kepwareBackupCfg({ KEPWARE_CONFIG_URL: 'https://kep-a:57512' })).toBeNull()
  })
  it('fails over only when the primary cannot be reached; a slow or failing but reachable primary is not a failover', async () => {
    M._resetKepwareFailover()
    const prim = M.kepwareCfgFromValues(vals), back = M.kepwareBackupCfg(vals)!
    const hits: string[] = []
    const base: M.KepwareFetch = async (c) => { hits.push(c.host); if (c.host === 'kep-a') throw new Error('connect ETIMEDOUT'); return { status: 200, body: '[]' } }
    const served: string[] = []
    // unreachable primary: straight to the backup, and the probe result is remembered briefly
    let probes = 0
    const f = M.failoverFetcher(prim, back, base, r => served.push(r), async () => { probes++; return false })
    await f(prim, '/project/channels'); await f(prim, '/project/channels')
    expect(hits).toEqual(['kep-b', 'kep-b']); expect(served).toEqual(['backup', 'backup']); expect(probes).toBe(1)
    // reachable primary that errors: the error is reported, no failover
    M._resetKepwareFailover()
    const g = M.failoverFetcher(prim, back, async (c) => { if (c.host === 'kep-a') throw new Error('socket hang up'); return { status: 200, body: '[]' } }, () => {}, async () => true)
    await expect(g(prim, '/project/channels')).rejects.toThrow(/hang up/)
    // primary dies mid-request (reachable, then not): fails over
    M._resetKepwareFailover()
    let n = 0
    const h = M.failoverFetcher(prim, back, base, () => {}, async () => n++ === 0)
    await expect(h(prim, '/project/channels')).resolves.toMatchObject({ status: 200 })
    // a changed certificate never fails over
    M._resetKepwareFailover()
    const k = M.failoverFetcher(prim, back, async (c) => { if (c.host === 'kep-a') throw new M.KepwareSetupError('certificate has CHANGED'); return { status: 200, body: '[]' } }, () => {}, async () => true)
    await expect(k(prim, '/project/channels')).rejects.toThrow(/CHANGED/)
  })
})

describe('inventory resilience', () => {
  it('a channel that is listed but gone when read is left out and named, not fatal', async () => {
    _resetKepwareCache()
    const cfg = kepwareCfgFromValues({ KEPWARE_CONFIG_URL: 'https://a:57512', KEPWARE_CONFIG_CERT_SHA256: 'AA', KEPWARE_USERNAME: 'r', KEPWARE_PASSWORD: 'p' })
    const N2 = 'common.ALLTYPES_NAME'
    const f: KepwareFetch = async (_c, p) => {
      if (p === '/project/channels') return { status: 200, body: JSON.stringify([{ [N2]: 'Good' }, { [N2]: 'Gone' }]) }
      if (p.startsWith('/project/channels/Gone')) return { status: 404, body: '' }
      if (p === '/project/channels/Good?content=serialize') return { status: 200, body: JSON.stringify({ channels: { [N2]: 'Good', devices: [{ [N2]: 'D1', tags: [{ [N2]: 'T1', 'servermain.TAG_ADDRESS': '40001', 'servermain.TAG_DATA_TYPE': 3 }] }] } }) }
      if (p === '/project') return { status: 200, body: '{}' }
      return { status: 404, body: '' }
    }
    const inv = await readInventory('res1', cfg, { fetcher: f, maxAgeMs: 0 })
    expect(inv.tags.map(t => t.tag)).toEqual(['T1'])
    expect(inv.unreadable_channels?.map(c => c.channel)).toEqual(['Gone'])
  })
})
