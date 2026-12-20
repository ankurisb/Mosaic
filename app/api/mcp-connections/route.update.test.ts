// A partial update of an MCP connection (e.g. only a new label) must keep the other fields — before,
// it failed on the NOT NULL endpoint_url and, had it got past that, would have disabled the connection.
import { describe, it, expect, beforeAll, vi } from 'vitest'
import Database from 'better-sqlite3'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomBytes } from 'crypto'

const dbPath = join(tmpdir(), `mcp-upd-${randomBytes(6).toString('hex')}.db`)
process.env.DATABASE_URL = `sqlite://${dbPath}`
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-0123456789abcdef0123456789'

vi.mock('@/lib/auth', () => ({ getSession: async () => ({ id: 'U1', email: 'a@x', role: 'admin' }) }))
vi.mock('@/lib/audit', () => ({ audit: async () => {}, AUDIT: new Proxy({}, { get: (_t, k) => String(k) }) }))
vi.mock('@/lib/mcp-gateway', async (orig) => ({ ...(await orig() as object), resetMcpSession: () => {} }))

type Route = typeof import('./route')
let route: Route
const post = (body: unknown) => route.POST(new Request('http://x/api/mcp-connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))
const row = (id: string) => { const d = new Database(dbPath); const r = d.prepare('SELECT label, endpoint_url, transport, description, enabled FROM mcp_connections WHERE id=?').get(id) as Record<string, unknown>; d.close(); return r }

beforeAll(async () => {
  route = await import('./route')
  const { setupDatabase } = await import('@/lib/setup'); await setupDatabase()
  const d = new Database(dbPath)
  d.prepare('INSERT INTO mcp_connections (id, label, endpoint_url, transport, description, enabled) VALUES (?,?,?,?,?,?)').run('C1', 'Plant (IST)', 'http://ign81-mcp:8811/mcp', 'http', 'old desc', 1)
  d.close()
})

describe('mcp-connections update', () => {
  it('a label/description-only update keeps endpoint, transport and enabled', async () => {
    const r = await post({ action: 'update', id: 'C1', label: 'Plant', description: 'new desc' })
    expect(r.status).toBe(200)
    expect(row('C1')).toEqual({ label: 'Plant', endpoint_url: 'http://ign81-mcp:8811/mcp', transport: 'http', description: 'new desc', enabled: 1 })
  })
  it('an explicit enabled:false still disables', async () => {
    await post({ action: 'update', id: 'C1', enabled: false })
    expect(row('C1').enabled).toBe(0)
    expect(row('C1').label).toBe('Plant')
  })
  it('an unknown id is a 404, not a 500', async () => {
    const r = await post({ action: 'update', id: 'NOPE', label: 'x' })
    expect(r.status).toBe(404)
  })
})
