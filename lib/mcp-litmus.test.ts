// Managed Litmus Edge connector (official Litmus MCP server 1.5.0): policy against the real 62-tool list,
// argument stripping, credential headers, certificate pinning and the sidecar's trust file.
import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  LITMUS_READ_TOOLS, litmusDecision, litmusArgs, litmusCfgFromValues, litmusHeaders, tlsWarningIn, parseLitmusUrl,
  nameCovers, ensureLitmusPin, _resetLitmusChecks, LitmusSetupError, litmusSidecarExtras, trustBundle, type EdgeCert,
} from './mcp-litmus'
import { classifyTool } from './mcp-policy'

const TOOLS = JSON.parse(fs.readFileSync(path.join(__dirname, 'test-fixtures/litmus-official-mcp-tools.json'), 'utf8')) as Array<{ name: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean } }>
const FP = 'AC0563F8DB2E889ACB7FCCFEFFF2E2B25D922225BF19DBF023B3DE3FF519FEA4'
const vals = (o: Record<string, string> = {}) => ({ LITMUS_URL: 'https://litmusedge', LITMUS_CLIENT_ID: 'cid', LITMUS_CLIENT_SECRET: 'sec', LITMUS_DB_USER: 'mosaic_ro', LITMUS_DB_PASSWORD: 'dbpw', LITMUS_CERT_SHA256: FP.match(/../g)!.join(':'), ...o })
const cert = (o: Partial<EdgeCert> = {}): EdgeCert => ({ sha256: FP, subject: 'CN=litmusedge', issuer: 'CN=litmusedge', names: ['litmusedge'], validFrom: '', validTo: '', selfSigned: true,
  chainPem: ['-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n'], coversAddress: true, ...o })

describe('Litmus read-only preset on the real tool list', () => {
  it('allows exactly the 26 curated reads, all of which exist and are read-only per Litmus', () => {
    const names = new Set(TOOLS.map(t => t.name))
    expect(TOOLS).toHaveLength(62)
    for (const n of LITMUS_READ_TOOLS) { expect(names.has(n), n).toBe(true); expect(TOOLS.find(t => t.name === n)!.annotations?.readOnlyHint, n).toBe(true) }
    expect(TOOLS.filter(t => litmusDecision(t.name) === 'allow')).toHaveLength(26)
  })
  it('blocks every write, container, packet capture, network, LEM, SDK and the server-info tool (it can install a CLI)', () => {
    for (const n of ['create_devicehub_device', 'create_devicehub_tag', 'update_devicehub_tag', 'delete_devicehub_tag', 'set_litmusedge_friendly_name',
      'run_docker_container_on_litmusedge', 'get_all_containers_on_litmusedge', 'start_packet_capture', 'stop_packet_capture', 'get_packet_capture_status',
      'get_firewall_rules', 'get_network_interface_info', 'lem_list_devices', 'lem_bridge_get_le_info', 'litmus_sdk_read', 'litmus_sdk_write', 'litmus_sdk_discover',
      'get_mcp_server_info', 'save_digital_twin_hierarchy', 'create_digital_twin_model']) expect([n, litmusDecision(n)]).toEqual([n, 'block'])
  })
  it('agrees with the generic classifier: nothing allowed here is classified as a write', () => {
    for (const t of TOOLS.filter(x => litmusDecision(x.name) === 'allow')) {
      const k = classifyTool({ name: t.name, description: t.description || '', input_schema: t.inputSchema })
      expect([t.name, k.cls]).toEqual([t.name, 'read'])
    }
  })
})

describe('arguments and headers', () => {
  it('strips routing arguments so a call cannot be sent to another edge or broker', () => {
    expect(litmusArgs({ device_name: 'plc-lab', project_id: 'p', lem_device_id: 'x', device_id: 'y', nats_source: '10.0.0.9', nats_port: 4222, topic: 't' }))
      .toEqual({ device_name: 'plc-lab', topic: 't' })
  })
  it('builds the headers the server reads, verification always on, DataHub/NATS on the same host', () => {
    const h = litmusHeaders(litmusCfgFromValues(vals({ LITMUS_NATS_TOKEN: 'nt' })))
    expect(h).toMatchObject({ EDGE_URL: 'https://litmusedge', EDGE_API_CLIENT_ID: 'cid', EDGE_API_CLIENT_SECRET: 'sec', VALIDATE_CERTIFICATE: 'true',
      INFLUX_HOST: 'litmusedge', INFLUX_PORT: '8086', INFLUX_DB_NAME: 'tsdata', INFLUX_USERNAME: 'mosaic_ro', INFLUX_PASSWORD: 'dbpw', NATS_SOURCE: 'litmusedge', NATS_PASSWORD: 'nt' })
  })
  it('with a certificate name set, every header uses that name (the sidecar maps it to the address)', () => {
    const h = litmusHeaders(litmusCfgFromValues(vals({ LITMUS_URL: 'https://10.2.0.40:8443', LITMUS_TLS_NAME: 'LE-Pune-01' })))
    expect(h.EDGE_URL).toBe('https://le-pune-01:8443'); expect(h.INFLUX_HOST).toBe('le-pune-01'); expect(h.NATS_SOURCE).toBe('le-pune-01')
  })
  it('accepts HTTPS host[:port] only', () => {
    expect(parseLitmusUrl('https://le.plant.local:8443/').port).toBe(8443)
    for (const bad of ['http://le', 'https://le/api', 'le', 'https://le:99999']) expect(() => parseLitmusUrl(bad), bad).toThrow()
  })
  it('recognises the server\'s unverified-fallback marker', () => {
    expect(tlsWarningIn('{"success":true,"tls_warning":"TLS certificate verification FAILED for https://x"}')).toBe(true)
    expect(tlsWarningIn('{"success":true,"data":[]}')).toBe(false)
  })
  it('matches certificate names exactly or by one-level wildcard', () => {
    expect(nameCovers(['litmusedge'], 'litmusedge')).toBe(true)
    expect(nameCovers(['*.plant.local'], 'le1.plant.local')).toBe(true)
    expect(nameCovers(['*.plant.local'], 'a.b.plant.local')).toBe(false)
    expect(nameCovers(['litmusedge'], '10.2.0.40')).toBe(false)
  })
})

describe('certificate pin', () => {
  beforeEach(() => _resetLitmusChecks())
  it('passes for the confirmed certificate and caches the check', async () => {
    let reads = 0
    const read = async () => { reads++; return cert() }
    await ensureLitmusPin('c1', litmusCfgFromValues(vals()), read)
    await ensureLitmusPin('c1', litmusCfgFromValues(vals()), read)
    expect(reads).toBe(1)
  })
  it('refuses a changed certificate with the fix', async () => {
    await expect(ensureLitmusPin('c2', litmusCfgFromValues(vals()), async () => cert({ sha256: 'FF'.repeat(32) }))).rejects.toThrow(/certificate has CHANGED/)
  })
  it('says the edge is unreachable rather than "certificate changed"', async () => {
    await expect(ensureLitmusPin('c3', litmusCfgFromValues(vals()), async () => { throw new Error('connect ECONNREFUSED') })).rejects.toThrow(/Could not reach Litmus Edge/)
  })
})

describe('sidecar trust file (before anything starts)', () => {
  const ok = async () => ({ ok: true })
  it('builds the trust file from the presented chain (plus a company CA when given)', async () => {
    const r = await litmusSidecarExtras(vals(), async () => cert(), ok)
    expect(r.trust_pem).toContain('BEGIN CERTIFICATE'); expect(r.extra_hosts).toBeUndefined()
    expect(r.trust_dirs).toEqual(['/etc/ssl/certs'])   // litmus-cli (Go) gets a clean env: it must find the trust file as the system store
    expect(trustBundle(cert(), '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----')).toMatch(/AAAA[\s\S]*CA/)
  })
  it('refuses a certificate that is not the confirmed one', async () => {
    await expect(litmusSidecarExtras(vals(), async () => cert({ sha256: '00'.repeat(32) }), ok)).rejects.toThrow(/not the one confirmed/)
  })
  it('an IP URL the certificate does not cover gets the exact fix', async () => {
    await expect(litmusSidecarExtras(vals({ LITMUS_URL: 'https://10.2.0.40' }), async () => cert(), ok)).rejects.toThrow(/certificate is for litmusedge, not "10.2.0.40"[\s\S]*Name on the certificate/)
  })
  it('with the certificate name set, maps that name to the IP for the sidecar', async () => {
    const r = await litmusSidecarExtras(vals({ LITMUS_URL: 'https://10.2.0.40', LITMUS_TLS_NAME: 'litmusedge' }), async () => cert(), ok)
    expect(r.extra_hosts).toEqual([{ name: 'litmusedge', ip: '10.2.0.40' }])
  })
  it('a company-CA certificate without its chain asks for the root CA', async () => {
    await expect(litmusSidecarExtras(vals(), async () => cert({ selfSigned: false, issuer: 'CN=Plant Issuing CA' }), async () => ({ ok: false, reason: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' })))
      .rejects.toThrow(/Company root CA/)
  })
  it('errors are LitmusSetupError (shown to the admin as-is)', async () => {
    await expect(litmusSidecarExtras(vals({ LITMUS_URL: 'http://x' }))).rejects.toBeInstanceOf(LitmusSetupError)
  })
})

describe('Litmus history completeness (the server never says when it hit its limit)', () => {
  const rows = (n: number, startMs: number, stepMs: number, desc = false) => Array.from({ length: n }, (_, i) => ({ time: new Date(desc ? startMs - i * stepMs : startMs + i * stepMs).toISOString(), value: i }))
  const T0 = Date.parse('2026-12-24T00:00:00Z')
  it('query_tag_data at its 500 cap keeps the newest: marked incomplete, window start missing, span given', async () => {
    const { litmusPartial } = await import('./mcp-litmus')
    const p = litmusPartial('query_tag_data', { device_name: 'plc-lab', tag_name: 'SlowDouble1', time_range: '2h', limit: 10000 }, { count: 500, data: rows(500, T0, 10_000, true) })!
    expect(p.limit).toBe(500); expect(p.how_to_get_all).toMatch(/NEWEST[\s\S]*get_tag_statistics/)
    expect(p.covers).toEqual({ from: new Date(T0 - 499 * 10_000).toISOString(), to: new Date(T0).toISOString() })
    expect(litmusPartial('query_tag_data', { limit: 1000 }, { count: 499, data: rows(499, T0, 1000) })).toBeNull()
  })
  it('full-history tool: limit read from the echoed query; keeps the OLDEST, so it must not give a latest value', async () => {
    const { litmusPartial } = await import('./mcp-litmus')
    const p = litmusPartial('get_historical_data_from_influxdb', { measurement: 'm', time_range: '24h' }, { query: 'SELECT * FROM "m" WHERE time > now() - 24h LIMIT 10000', count: 10000, data: rows(10000, T0, 400) })!
    expect(p.limit).toBe(10000); expect(p.how_to_get_all).toMatch(/OLDEST[\s\S]*do not report any value from this as the latest/)
    expect(litmusPartial('get_historical_data_from_influxdb', { limit: 100000 }, { query: 'SELECT * FROM "m" WHERE time > now() - 2h LIMIT 100000', count: 18712, data: [] })).toBeNull()
  })
  it('device history: per-measurement cap, and a loosely matched name is flagged as NOT that device', async () => {
    const { litmusPartial, litmusFuzzyWarning } = await import('./mcp-litmus')
    const reply = { device_query: 'press-2', matched_measurements: ['press-1.AB12'], results: [{ measurement: 'press-1.AB12', count: 1000, data: rows(1000, T0, 1000) }] }
    expect(litmusPartial('get_device_historical_data', { device_query: 'press-2' }, reply)?.limit).toBe(1000)
    expect(litmusFuzzyWarning('get_device_historical_data', { device_query: 'press-2' }, reply)).toMatch(/no device is named "press-2"[\s\S]*press-1\.AB12[\s\S]*NOT for "press-2"/)
    expect(litmusFuzzyWarning('get_device_historical_data', { device_query: 'plc-lab' }, { matched_measurements: ['plc-lab.C005'] })).toBeNull()
    expect(litmusFuzzyWarning('get_device_historical_data', { device_query: 'x' }, { matched_measurements: [] })).toBeNull()
  })
})
