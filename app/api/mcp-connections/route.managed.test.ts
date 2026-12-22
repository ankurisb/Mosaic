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
