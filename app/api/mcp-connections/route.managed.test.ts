// Managed Ignition connector: Mosaic generates the sidecar's bearer token (passed as env, stored encrypted as
// the connection token, never returned), applies field defaults, and keeps the same token on re-provisioning.
import { describe, it, expect, beforeAll, vi } from 'vitest'
import Database from 'better-sqlite3'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomBytes } from 'crypto'

const dbPath = join(tmpdir(), `mcp-man-${randomBytes(6).toString('hex')}.db`)
process.env.DATABASE_URL = `sqlite://${dbPath}`
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789abcdef0123456789'

const provisioned: Array<{ name: string; image: string; env: Record<string, string>; port: number }> = []
vi.mock('@/lib/auth', () => ({ getSession: async () => ({ id: 'U1', email: 'a@x', role: 'admin' }) }))
vi.mock('@/lib/audit', () => ({ audit: async () => {}, AUDIT: new Proxy({}, { get: (_t, k) => String(k) }) }))
vi.mock('@/lib/mcp-gateway', async (orig) => ({ ...(await orig() as object), resetMcpSession: () => {} }))
vi.mock('@/lib/mcp-manager', () => ({
  managerConfigured: () => true,
  provisionSidecar: async (a: { name: string; image: string; env: Record<string, string>; port: number }) => { provisioned.push(a); return { ok: true } },
  removeSidecar: async () => {}, sidecarStatus: async () => ({}),
}))

vi.mock('@/lib/mcp-litmus', async (orig) => ({ ...(await orig() as object),
  litmusSidecarExtras: async (v: Record<string, string>) => {
    if (v.LITMUS_CERT_SHA256 === 'BAD') { const { LitmusSetupError } = await orig() as typeof import('@/lib/mcp-litmus'); throw new LitmusSetupError('The certificate Litmus Edge presents now is not the one confirmed') }
    return { trust_pem: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n', trust_dirs: ['/etc/ssl/certs'], ...(v.LITMUS_TLS_NAME ? { extra_hosts: [{ name: v.LITMUS_TLS_NAME, ip: '10.2.0.40' }] } : {}) }
  } }))
type Route = typeof import('./route')
let route: Route
const post = async (body: unknown) => { const r = await route.POST(new Request('http://x/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })); return { status: r.status, data: await r.json() as Record<string, any> } }
const dbRow = (id: string) => { const d = new Database(dbPath); const r = d.prepare('SELECT endpoint_url, transport, token_enc, managed, catalog_id FROM mcp_connections WHERE id=?').get(id) as Record<string, any>; d.close(); return r }

beforeAll(async () => {
  route = await import('./route')
  const { setupDatabase } = await import('@/lib/setup'); await setupDatabase()
})

describe('managed Ignition connector', () => {
  let id = ''
  it('is in the catalog with a setup guide, and needs URL + token', async () => {
    const { data } = await post({ action: 'catalog' })
    const ign = (data.catalog as Array<Record<string, any>>).find(e => e.id === 'ignition')!
    expect(ign.guide).toBe('/docs/ignition')
    expect(ign.fields.filter((f: { required?: boolean }) => f.required).map((f: { key: string }) => f.key)).toEqual(['IGNITION_URL', 'IGNITION_KEY'])
    const r = await post({ action: 'provision', catalog_id: 'ignition', values: { IGNITION_URL: 'https://gw:8043' } })
    expect(r.status).toBe(400)
  })
  it('provision: generated bearer token to the sidecar and the connection; default connector path', async () => {
    const r = await post({ action: 'provision', catalog_id: 'ignition', label: 'Pune plant', values: { IGNITION_URL: 'https://gw:8043', IGNITION_KEY: 'k'.repeat(40) } })
    expect(r.status).toBe(200)
    id = r.data.id
    expect(JSON.stringify(r.data)).not.toMatch(/k{40}/)               // no secret echoed back
    const p = provisioned.at(-1)!
    expect(p.image).toMatch(/mosaic-ignition-mcp/)
    expect(p.port).toBe(8811)
    expect((p as Record<string, unknown>).memory_mb).toBe(256)
    expect((p as Record<string, unknown>).read_only).toBe(true)
    expect(p.env.IGNITION_BASE_PATH).toBe('/data/mosaic-connector')   // field default applied
    expect(p.env.MCP_TOKEN).toMatch(/^[0-9a-f]{64}$/)
    const row = dbRow(id)
    expect(row.managed).toBe(1)
    expect(row.endpoint_url).toMatch(/^http:\/\/mcp-ignition-[a-z0-9]+:8811\/mcp$/)
    const { decrypt } = await import('@/lib/encrypt')
    expect(decrypt(row.token_enc)).toBe(p.env.MCP_TOKEN)              // Mosaic presents the same token
  })
  it('managed-update keeps the same generated token and a user value overrides the default', async () => {
    const first = provisioned.at(-1)!.env.MCP_TOKEN
    const r = await post({ action: 'managed-update', id, values: { IGNITION_BASE_PATH: '/system/webdev/Edge' } })
    expect(r.status).toBe(200)
    const p = provisioned.at(-1)!
    expect(p.env.MCP_TOKEN).toBe(first)
    expect(p.env.IGNITION_BASE_PATH).toBe('/system/webdev/Edge')
    expect(p.env.IGNITION_KEY).toBe('k'.repeat(40))                   // stored secret carried over
  })
})

describe('managed OPC UA connector (official OPC Foundation server)', () => {
  let id = ''
  const vals = { OPCUA_ENDPOINT: 'opc.tcp://kepware01:49320', OPCUA_AUTH: 'Username', OPCUA_USERNAME: 'mosaic-ro', OPCUA_PASSWORD: 'P'.repeat(20), OPCUA_CERT_THUMBPRINT: '2648322CF8B771CDA363CF2E2773DD96A3A3983A' }
  it('catalog: pinned image, cert pin, choices; address + thumbprint required', async () => {
    const { data } = await post({ action: 'catalog' })
    const e = (data.catalog as Array<Record<string, any>>).find(x => x.id === 'opcua')!
    expect(e.certPin).toBe('opcua')
    expect(e.guide).toBe('/docs/opcua')
    expect(e.fields.find((f: { key: string }) => f.key === 'OPCUA_AUTH').options).toEqual(['Anonymous', 'Username'])
    expect(e.fields.filter((f: { required?: boolean }) => f.required).map((f: { key: string }) => f.key)).toEqual(['OPCUA_ENDPOINT', 'OPCUA_CERT_THUMBPRINT'])
    expect((await post({ action: 'provision', catalog_id: 'opcua', values: { OPCUA_ENDPOINT: 'opc.tcp://x:4840' } })).status).toBe(400)
  })
  it('provision: the sidecar never receives the OPC UA login, address or thumbprint', async () => {
    const r = await post({ action: 'provision', catalog_id: 'opcua', label: 'Line 3 PLC', values: vals })
    expect(r.status).toBe(200)
    id = r.data.id
    const p = provisioned.at(-1)! as Record<string, any>
    expect(p.image).toMatch(/^ghcr\.io\/opcfoundation\/uanetstandard\/mcpserver@sha256:[0-9a-f]{64}$/)
    for (const k of Object.keys(vals)) expect(p.env[k], k).toBeUndefined()
    expect(JSON.stringify(p.env)).not.toMatch(/P{20}|mosaic-ro|kepware01/)
    expect(p.env.McpServer__Http__AllowedHosts__0).toBe(p.name)          // host check = its own name on the network
    expect(p.env.Kestrel__Endpoints__Http__Url).toBe('http://0.0.0.0:5100')
    expect(p.env.OPCUA_MCP_TOOL_PROFILE).toBe('services,history')
    expect(p.env.OPCUA_MCP_HTTP_TOKEN).toMatch(/^[0-9a-f]{64}$/)
    expect(p.data_dir).toBe('/home/app')
    expect(p.cmd).toEqual(['--transport', 'http', '--port', '5100'])
    expect(p.read_only).toBe(true)
    expect(dbRow(id).endpoint_url).toBe(`http://${p.name}:5100/mcp`)
  })
  it('managed-update keeps the login (blank password = unchanged) and still keeps it out of the sidecar', async () => {
    const r = await post({ action: 'managed-update', id, values: { OPCUA_SECURITY_MODE: 'Sign', OPCUA_PASSWORD: '' } })
    expect(r.status).toBe(200)
    const p = provisioned.at(-1)! as Record<string, any>
    expect(JSON.stringify(p.env)).not.toMatch(/P{20}|Sign"/)
    const d = new Database(dbPath); const row = d.prepare('SELECT env_enc FROM mcp_connections WHERE id=?').get(id) as { env_enc: string }; d.close()
    const { decrypt } = await import('@/lib/encrypt')
    expect(JSON.parse(decrypt(row.env_enc))).toMatchObject({ OPCUA_PASSWORD: 'P'.repeat(20), OPCUA_SECURITY_MODE: 'Sign' })
  })
  it('opcua-cert validates the address and blocks loopback/metadata', async () => {
    expect((await post({ action: 'opcua-cert', endpoint: 'http://plc:4840' })).status).toBe(400)
    expect((await post({ action: 'opcua-cert', endpoint: 'opc.tcp://127.0.0.1:4840' })).status).toBe(400)
    expect((await post({ action: 'opcua-cert', endpoint: 'opc.tcp://169.254.169.254:4840' })).status).toBe(400)
  })
})

describe('managed Litmus Edge connector', () => {
  const lv = { LITMUS_URL: 'https://10.2.0.40', LITMUS_TLS_NAME: 'le-pune-01', LITMUS_CLIENT_ID: 'cid-123', LITMUS_CLIENT_SECRET: 'sec-456', LITMUS_DB_USER: 'mosaic_ro', LITMUS_DB_PASSWORD: 'dbpw-789', LITMUS_CERT_SHA256: 'AB'.repeat(32) }
  it('is in the catalog with the wizard, the guide and certificate pinning', async () => {
    const { data } = await post({ action: 'catalog' })
    const e = (data.catalog as Array<Record<string, any>>).find(x => x.id === 'litmus')!
    expect(e.certPin).toBe('litmus'); expect(e.wizard).toBe('litmus'); expect(e.guide).toBe('/docs/litmus')
    expect(e.fields.filter((f: { required?: boolean }) => f.required).map((f: { key: string }) => f.key)).toEqual(['LITMUS_URL', 'LITMUS_CLIENT_ID', 'LITMUS_CLIENT_SECRET', 'LITMUS_CERT_SHA256'])
  })
  it('provision: trust file + name mapping to the manager; NO Litmus credential in the sidecar; MCP server only', async () => {
    provisioned.length = 0
    const r = await post({ action: 'provision', catalog_id: 'litmus', label: 'Pune Litmus', values: lv })
    expect(r.status).toBe(200)
    const p = provisioned[0] as unknown as Record<string, any>
    expect(p.trust_pem).toContain('BEGIN CERTIFICATE'); expect(p.trust_dirs).toEqual(['/etc/ssl/certs'])
    expect(p.extra_hosts).toEqual([{ name: 'le-pune-01', ip: '10.2.0.40' }])
    expect(p.cmd).toEqual(['/app/.venv/bin/python3', 'src/server.py'])
    expect(p.data_dir).toBe('/data')
    expect(p.env.REQUESTS_CA_BUNDLE).toBe('/data/mosaic-trust.pem'); expect(p.env.VALIDATE_CERTIFICATE).toBe('true')
    const envText = JSON.stringify(p.env)
    for (const secret of ['cid-123', 'sec-456', 'dbpw-789', 'mosaic_ro', '10.2.0.40']) expect(envText).not.toContain(secret)
    expect(dbRow(r.data.id).token_enc).toBeNull()
  })
  it('a certificate that does not match the confirmed one stops provisioning with the reason', async () => {
    provisioned.length = 0
    const r = await post({ action: 'provision', catalog_id: 'litmus', values: { ...lv, LITMUS_CERT_SHA256: 'BAD' } })
    expect(r.status).toBe(400); expect(r.data.error).toMatch(/not the one confirmed/); expect(provisioned).toHaveLength(0)
  })
  it('refuses loopback and cloud-metadata addresses', async () => {
    for (const u of ['https://127.0.0.1', 'https://169.254.169.254']) {
      const r = await post({ action: 'provision', catalog_id: 'litmus', values: { ...lv, LITMUS_URL: u } })
      expect([u, r.status]).toEqual([u, 400])
    }
  })
  it('litmus-check refuses loopback/metadata addresses and non-Litmus connections', async () => {
    for (const u of ['https://127.0.0.1', 'https://169.254.169.254', 'http://le']) expect((await post({ action: 'litmus-check', values: { ...lv, LITMUS_URL: u } })).status).toBe(400)
    const ign = await post({ action: 'provision', catalog_id: 'ignition', label: 'x', values: { IGNITION_URL: 'https://gw:8043', IGNITION_KEY: 'k'.repeat(40) } })
    expect((await post({ action: 'litmus-check', id: ign.data.id, values: {} })).status).toBe(400)
  })
})
