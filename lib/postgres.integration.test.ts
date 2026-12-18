// Postgres check for the new tables and code paths (skipped unless PG_TEST_URL is set).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
const URL_ = process.env.PG_TEST_URL
if (URL_) process.env.DATABASE_URL = URL_
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'pg-test-secret-0123456789abcdef0123456789'
vi.mock('./ssrf-guard', () => ({ assertUrlSafe: async () => ({ ok: true }) }))
import { startFakeMcp, text, type FakeMcp } from './test-fixtures/fake-mcp'

const ctx = { userId: 'U1', userEmail: 'u@x', userRole: 'admin', conversationId: 'C1' }
let srv: FakeMcp

describe.skipIf(!URL_)('Postgres: MCP gateway, approvals, quality reports, chat search', () => {
  beforeAll(async () => {
    const { setupDatabase } = await import('./setup'); await setupDatabase()
    const { ensureChatIndex } = await import('./chat-index'); await ensureChatIndex()
    srv = await startFakeMcp({ tools: [{ name: 'list_tags', description: 'List tags' }, { name: 'create_work_order', description: 'Create a work order' }, { name: 'write_tag', description: 'Write tag' }],
      handlers: { list_tags: () => text(['A']), create_work_order: () => text({ id: 'WO-1' }) } })
  }, 120_000)
  afterAll(async () => { const gw = await import('./mcp-gateway'); gw._resetCaches(); await srv?.close() })

  it('gateway: baseline, policy, blocking, approval and execution on Postgres', async () => {
    const { getDb } = await import('./db'); const sql = getDb()
    const { queryRaw } = await import('./db')
    await queryRaw(`INSERT INTO users (id, email, name, role, password_hash) VALUES ('U1','u@x','U','admin','x') ON CONFLICT (id) DO NOTHING`).catch(async () => { await queryRaw(`INSERT INTO users (id, email, name, role) VALUES ('U1','u@x','U','admin') ON CONFLICT (id) DO NOTHING`) })
    const rows = await sql`INSERT INTO mcp_connections (label, endpoint_url, transport) VALUES ('PG plant', ${srv.url}, 'http') RETURNING id` as Array<{ id: string }>
    const id = rows[0].id
    const gw = await import('./mcp-gateway')
    expect(await gw.callMcpTool(id, 'list_tags', {}, ctx)).toMatchObject({ via: 'mcp', result: ['A'] })   // legacy baseline grandfathers reads
    expect(await gw.callMcpTool(id, 'write_tag', {}, ctx)).toMatchObject({ blocked: true, rule: 'ot_write' })
    await gw.setToolPolicy(id, { create_work_order: 'confirm' }, ctx)
    const req = await gw.callMcpTool(id, 'create_work_order', { asset: 'P1' }, ctx) as Record<string, any>
    expect(req.approval?.pending_id).toBeTruthy()
    const ok = await gw.resolvePendingMcp(req.approval.pending_id, true, ctx)
    expect(ok).toMatchObject({ ok: true, status: 'executed' })
    expect(srv.stats.calls.create_work_order).toBe(1)
    const review = await gw.toolReview(id, ctx)
    expect(review.tools.find(t => t.name === 'write_tag')?.decision).toBe('block')
    const { saveAssetMaps, getAssetMaps } = await import('./mcp-oee')
    expect(await saveAssetMaps(id, [{ name: 'M', tags: { count: 'c', state: 's' }, states: { running: ['R'] }, ideal_cycle_s: 5 }], ctx)).toMatchObject({ ok: true })
    expect((await getAssetMaps(id))[0].name).toBe('M')
  }, 60_000)

  it('quality reports: NCR + 8D + approval on Postgres', async () => {
    vi.stubEnv('MOSAIC_FILE_DIR', '/tmp/pg-genfiles')
    const qr = await import('./quality-report')
    const n = await qr.draftQualityReport({ report_type: 'ncr', ncr: { title: 'PG NCR', part_number: 'P-PG', requirement: { document: 'D1', characteristic: 'Len', lower: 1, upper: 2 }, measurements: [{ value: 1.5 }, { value: 2.5 }], quantity_inspected: 2, description: 'x', containment: ['hold'] } }, ctx) as Record<string, any>
    expect(n.facts).toMatchObject({ nonconforming: 1, rate_pct: 50 })
    const n2 = await qr.draftQualityReport({ report_type: 'ncr', ncr: { title: 'PG NCR 2', part_number: 'P-PG', requirement: { document: 'D1', characteristic: 'Len', lower: 1, upper: 2 }, measurements: [{ value: 0.5 }], description: 'y' } }, ctx) as Record<string, any>
    expect(n2.facts.recurrence.length).toBeGreaterThanOrEqual(1)
    const e = await qr.draftQualityReport({ report_type: '8d', eight_d: { title: '8D', ncr_id: n.report.ref, d4_causes: [{ cause: 'Wrong stop', evidence_for: ['log'], confidence: 0.8, kind: 'occurrence' }], d5_actions: [{ action: 'Fix stop', addresses: 'Wrong stop' }] } }, ctx) as Record<string, any>
    expect(e.report.from_ncr).toBe(n.report.ref)
    expect(await qr.setReportStatus(n.report.id, 'approved', ctx)).toMatchObject({ ok: true })
  }, 60_000)

  it('chat search (tsvector) and keyset browse run on Postgres', async () => {
    const { getDb, queryRaw } = await import('./db'); const sql = getDb()
    await sql`INSERT INTO conversations (id, user_id, title) VALUES ('PGC1','U1','Spindle bearing on PRESS-77') ON CONFLICT (id) DO NOTHING`
    await sql`INSERT INTO messages (conversation_id, role, content) VALUES ('PGC1','user','quench oil temperature spiked before the crack')`
    const { searchQueryPg, browseQuery } = await import('./chat-list')
    const s = searchQueryPg({ userId: 'U1' }, 'quench oil')
    const hits = await queryRaw(s.sql, s.params)
    expect(hits.map(h => h.id)).toContain('PGC1')
    expect(String(hits.find(h => h.id === 'PGC1')?.snippet || '')).toContain('[[')
    const b = browseQuery({ userId: 'U1' })
    const page = await queryRaw(b.sql, b.params)
    expect(page.some(r => r.id === 'PGC1')).toBe(true)
  }, 60_000)
})
