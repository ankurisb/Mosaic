// Every source, one contract: nothing large is silently cut, the full data is kept as a file the
// analysis tools read by id, and a partial result always says so first.
//
// Seeded fakes: a ThingsBoard (PRISM) with a month of 1-minute telemetry and 250 devices, a REST API
// that pages by next-link (1,250 records) and one that ignores paging, a 120,000-row CSV and a JSON
// file on a local file server, and a 5,000-row SQLite database.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'http'
import Database from 'better-sqlite3'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const dir = mkdtempSync(join(tmpdir(), 'mosaic-src-'))
process.env.DATABASE_URL = `sqlite://${join(dir, 'm.db')}`
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'testsecret0123456789abcdef0123456789'
process.env.MOSAIC_DATA_DIR = dir

const T0 = Date.parse('2026-11-18T00:00:00Z'), MIN = 60_000, N_MIN = 30 * 24 * 60
let tb: http.Server, api: http.Server, tbUrl = '', apiUrl = ''
let tools: typeof import('./tools')
const ctx = { userId: 'U1', userEmail: 'u@x', userRole: 'admin', conversationId: 'C1' }
type R = Record<string, any>

function listen(s: http.Server): Promise<string> { return new Promise(r => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`))) }

beforeAll(async () => {
  // ThingsBoard-like PRISM: limit per key, oldest first; PageData lists.
  tb = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x'); const send = (o: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)) }
    if (u.pathname === '/api/auth/login') { req.resume(); return send({ token: 'tok', refreshToken: 'ref' }) }
    if (u.pathname.endsWith('/values/timeseries')) {
      const keys = (u.searchParams.get('keys') || '').split(','), lim = Number(u.searchParams.get('limit')), a = Number(u.searchParams.get('startTs')), b = Number(u.searchParams.get('endTs'))
      const out: R = {}
      for (const k of keys) {
        const pts: R[] = []
        for (let i = Math.max(0, Math.ceil((a - T0) / MIN)); i < N_MIN && pts.length < lim; i++) { const ts = T0 + i * MIN; if (ts >= b) break; if (ts >= a) pts.push({ ts, value: i % 100 }) }
        out[k] = pts
      }
      return send(out)
    }
    if (u.pathname === '/api/tenant/devices') {
      const size = Number(u.searchParams.get('pageSize')), page = Number(u.searchParams.get('page'))
      const all = Array.from({ length: 250 }, (_, i) => ({ id: { id: `d${i}` }, name: `DEV-${i}`, type: 'meter' }))
      return send({ data: all.slice(page * size, page * size + size), totalElements: 250, totalPages: Math.ceil(250 / size), hasNext: (page + 1) * size < 250 })
    }
    res.statusCode = 404; res.end('{}')
  })
  // REST API: /orders pages by next link (100 per page, 1,250 records); /stuck ignores paging.
  api = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x'); res.setHeader('content-type', 'application/json')
    if (u.pathname === '/orders') {
      const off = Number(u.searchParams.get('offset') || 0)
      const items = Array.from({ length: Math.min(100, 1250 - off) }, (_, i) => ({ order_id: off + i + 1, qty: (off + i) % 7 }))
      return res.end(JSON.stringify({ items, next: off + 100 < 1250 ? `${apiUrl}/orders?offset=${off + 100}` : null }))
    }
    if (u.pathname === '/stuck') return res.end(JSON.stringify({ items: Array.from({ length: 100 }, (_, i) => ({ id: i })), total: 900 }))
    res.statusCode = 404; res.end('{}')
  })
  tbUrl = await listen(tb); apiUrl = await listen(api)

  // Files: 120k-row CSV, 3k-row JSON
  writeFileSync(join(dir, 'big.csv'), 'ts,line,count\n' + Array.from({ length: 120_000 }, (_, i) => `${i},L${i % 3},${i % 10}`).join('\n'))
  writeFileSync(join(dir, 'events.json'), JSON.stringify(Array.from({ length: 3000 }, (_, i) => ({ id: i, sev: i % 4 }))))
  // SQLite source with 5,000 rows
  const src = new Database(join(dir, 'plant.db')); src.exec('CREATE TABLE prod(id INTEGER, machine TEXT, day TEXT, units INTEGER)')
  const ins = src.prepare('INSERT INTO prod VALUES (?,?,?,?)'); src.transaction(() => { for (let i = 0; i < 5000; i++) ins.run(i, `M${i % 10}`, `2026-11-${String(1 + (i % 30)).padStart(2, '0')}`, i % 13) })(); src.close()

  const { setupDatabase } = await import('./setup'); await setupDatabase()
  const { getDb } = await import('./db'); const { encrypt } = await import('./encrypt'); const sql = getDb()
  await sql`INSERT INTO prism_instances (id, label, base_url, username, password_enc) VALUES ('P1', 'Plant TB', ${tbUrl}, 'u', ${encrypt('p')})`
  await sql`INSERT INTO api_services (id, label, base_url, auth_type, auth_config) VALUES ('S1', 'Orders API', ${apiUrl}, 'none', '{}')`
  await sql`INSERT INTO api_connections (id, service_id, label, base_path) VALUES ('A1', 'S1', 'orders', '')`
  await sql`INSERT INTO file_servers (id, label, transport, share_path, file_types, max_rows) VALUES ('F1', 'Exports', 'local', ${dir}, 'csv,json', 100000)`
  await sql`INSERT INTO file_servers (id, label, transport, share_path, file_types, max_rows) VALUES ('F2', 'Old share', 'local', ${dir}, 'csv,json', 500)`
  await sql`INSERT INTO db_connections (id, label, dialect, database_name) VALUES ('D1', 'Plant DB', 'sqlite', ${join(dir, 'plant.db')})`
  tools = await import('./tools')
}, 60_000)
afterAll(() => { tb?.close(); api?.close() })

const first = (o: unknown) => Object.keys(o as object)[0]

describe('PRISM / ThingsBoard', () => {
  it('a month of 1-minute telemetry is read whole (not the first 1,000 points), kept in a file, previewed with exact stats', async () => {
    const r = await tools.runToolForModel('query_prism', { instance_id: 'P1', operation: 'telemetry_history', entity_id: 'dev1', keys: ['kw'], startTs: T0, endTs: T0 + N_MIN * MIN }, ctx) as R
    expect(first(r)).toBe('incomplete_result')
    expect(r.incomplete_result.total).toBe(N_MIN)
    expect(r.incomplete_result.data_file_id).toBeTruthy()
    expect(r.series_stats.kw.points).toBe(N_MIN)
    expect(r.series_stats.kw.mean).toBeCloseTo(49.5, 1)   // i % 100 over whole hundreds
    expect(r.points.kw).toBe(N_MIN)
    expect(JSON.stringify(r).length).toBeLessThan(30_000)
    // The saved file feeds analysis tools in full
    const c = await tools.runToolForModel('combine_sources', { tables: { t: { data_file_id: r.incomplete_result.data_file_id } }, sql: 'SELECT COUNT(*) AS n, AVG(value) AS m FROM t' }, ctx) as R
    expect(c.rows[0].n).toBe(N_MIN); expect(c.rows[0].m).toBeCloseTo(49.5, 1)
  }, 60_000)

  it('device lists follow every page (250, not the first 100)', async () => {
    const r = await tools.runTool('query_prism', { instance_id: 'P1', operation: 'devices' }, ctx) as R
    expect(r.devices).toHaveLength(250); expect(r.total).toBe(250); expect(r.incomplete_result).toBeUndefined()
  })
})

describe('REST API (call_api)', () => {
  it('follows next links to all 1,250 records and keeps them in a file', async () => {
    const r = await tools.runToolForModel('call_api', { connection_id: 'A1', method: 'GET', path: '/orders' }, ctx) as R
    expect(first(r)).toBe('incomplete_result')
    expect(r.incomplete_result.total).toBe(1250)
    const c = await tools.runToolForModel('combine_sources', { tables: { o: { data_file_id: r.incomplete_result.data_file_id } }, sql: 'SELECT COUNT(*) AS n, SUM(qty) AS q FROM o' }, ctx) as R
    const q = Array.from({ length: 1250 }, (_, i) => i % 7).reduce((a, b) => a + b, 0)
    expect([c.rows[0].n, c.rows[0].q]).toEqual([1250, q])
  }, 60_000)

  it('an API that ignores paging is reported partial, never repeated', async () => {
    const r = await tools.runToolForModel('call_api', { connection_id: 'A1', method: 'GET', path: '/stuck' }, ctx) as R
    expect(first(r)).toBe('incomplete_result')
    expect(r.items).toHaveLength(100)
    expect(JSON.stringify(r)).toMatch(/same page again|of 900/)
  }, 60_000)
})

describe('Files', () => {
  it('a 120,000-row CSV reports its true size and is flagged (100k read, rest beyond the limit)', async () => {
    const r = await tools.runToolForModel('read_file_server', { server_id: 'F1', file_hint: 'big.csv' }, ctx) as R
    expect(first(r)).toBe('incomplete_result')
    expect(JSON.stringify(r.incomplete_result)).toMatch(/source itself had more|120000|120,000/)
    const c = await tools.runToolForModel('combine_sources', { tables: { t: { data_file_id: r.incomplete_result.data_file_id } }, sql: 'SELECT COUNT(*) AS n FROM t' }, ctx) as R
    expect(c.rows[0].n).toBe(100_000)
  }, 120_000)

  it("a server left at the old 500-row admin limit is flagged, with the true size and who can raise it", async () => {
    const r = await tools.runToolForModel('read_file_server', { server_id: 'F2', file_hint: 'events.json' }, ctx) as R
    expect(first(r)).toBe('incomplete_result')
    expect(r.incomplete_result.total).toBe(3000)
    expect(r.incomplete_result.how_to_get_all).toMatch(/Max rows per file/)
  }, 60_000)

  it('a 3,000-record JSON file is read whole and kept in a file', async () => {
    const r = await tools.runToolForModel('read_file_server', { server_id: 'F1', file_hint: 'events.json' }, ctx) as R
    expect(r.incomplete_result.total).toBe(3000)
    const c = await tools.runToolForModel('combine_sources', { tables: { e: { data_file_id: r.incomplete_result.data_file_id } }, sql: 'SELECT sev, COUNT(*) AS n FROM e GROUP BY sev ORDER BY sev' }, ctx) as R
    expect(c.rows.map((x: R) => x.n)).toEqual([750, 750, 750, 750])
  }, 60_000)
})

describe('Databases', () => {
  it('a capped query is flagged first, with how to get everything', async () => {
    const r = await tools.runToolForModel('query_database', { connection_id: 'D1', sql: 'SELECT * FROM prod' }, ctx) as R
    expect(first(r)).toBe('incomplete_result')
    expect(r.rows).toHaveLength(200)
    expect(r.incomplete_result.how_to_get_all).toMatch(/GROUP BY|to_file/)
  })

  it('to_file pulls all 5,000 rows into a file; totals over it are exact', async () => {
    const r = await tools.runToolForModel('query_database', { connection_id: 'D1', sql: 'SELECT * FROM prod', to_file: true }, ctx) as R
    expect(r.incomplete_result.total).toBe(5000)
    const c = await tools.runToolForModel('combine_sources', { tables: { p: { data_file_id: r.incomplete_result.data_file_id } }, sql: 'SELECT SUM(units) AS u FROM p' }, ctx) as R
    expect(c.rows[0].u).toBe(Array.from({ length: 5000 }, (_, i) => i % 13).reduce((a, b) => a + b, 0))
  })

  it('programmatic callers (dashboards) still get real rows, not a preview', async () => {
    const r = await tools.runTool('query_database', { connection_id: 'D1', sql: 'SELECT * FROM prod', max_rows: 1000 }, ctx) as R
    expect(r.rows).toHaveLength(1000)
  })
})

describe('Scope and directory', () => {
  it('a pinned scope bounds MCP tools too', async () => {
    const r = await tools.runToolForModel('query_mcp', { connection_id: 'OTHER', tool_name: 'x', arguments: {} }, { ...ctx, allowedSources: ['D1'] }) as R
    expect(JSON.stringify(r)).toMatch(/scope|not in|selected|allowed/i)
  })

  it('research/diagnose/agents see every source type, scoped, with the completeness rule', async () => {
    const { sourceDirectory } = await import('./source-directory')
    const all = await sourceDirectory()
    for (const s of ['Plant DB', 'Orders API', 'Plant TB', 'Exports', 'Completeness:']) expect(all).toContain(s)
    await tools.getOrFetchSchema('D1'); await new Promise(r => setTimeout(r, 500))   // schema cache fills in the background on first use, as in chat
    const scoped = await sourceDirectory(['D1'])
    expect(scoped).toContain('Plant DB'); expect(scoped).not.toContain('Plant TB')
    expect(scoped).toMatch(/prod/)   // pinned → schema inline
    const unpinned = await sourceDirectory()
    expect(unpinned).toMatch(/tables: prod/)   // every database lists its tables, scoped or not
  })
})
