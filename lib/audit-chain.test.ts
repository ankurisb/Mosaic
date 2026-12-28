// lib/audit-chain.test.ts — audit hash chain: serialised writes, link-following
// verification, historical forks, tamper detection, purge anchors.
import { describe, it, expect, beforeAll, vi } from 'vitest'
import Database from 'better-sqlite3'
import { readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomBytes, createHash } from 'crypto'

const dbPath = join(tmpdir(), `audit-chain-${randomBytes(6).toString('hex')}.db`)
process.env.DATABASE_URL = `sqlite://${dbPath}`
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
let A: typeof import('./audit')
let d: Database.Database

beforeAll(async () => {
  d = new Database(dbPath)
  d.exec(readFileSync(join(__dirname, '..', 'migrations', '003_audit_trail.sql'), 'utf8'))
  d.exec(readFileSync(join(__dirname, '..', 'migrations', '004_audit_retention.sql'), 'utf8'))
  A = await import('./audit')
})

const actor = { id: 'U1', email: 'a@x', role: 'admin' }

describe('audit hash chain', () => {
  it('parallel writes form one unbroken chain (no forks)', async () => {
    await Promise.all(Array.from({ length: 40 }, (_, i) => A.audit(null, actor, 'MCP_CALL', `mcp:${i}`, 'success', { i })))
    const rows = d.prepare('SELECT prev_hash FROM audit_events').all() as { prev_hash: string }[]
    expect(new Set(rows.map(r => r.prev_hash)).size).toBe(rows.length)
    const r = await A.verifyAuditChain()
    expect(r).toMatchObject({ valid: true, totalRows: 40, historicalForks: 0 })
  })

  it('a fork from before serialised writing is counted, not a failure; one after fails', async () => {
    const tip = (d.prepare('SELECT checksum, timestamp FROM audit_events ORDER BY timestamp DESC LIMIT 1').get() as { checksum: string; timestamp: string })
    const parent = (d.prepare('SELECT checksum, timestamp FROM audit_events ORDER BY timestamp ASC LIMIT 1 OFFSET 5').get() as { checksum: string; timestamp: string })
    // A sibling written "historically": same parent as an existing event, timestamp before chain_serialised_since.
    // Pretend serialised writing began after every event so far: forks among them are historical.
    const since = new Date(Date.parse(tip.timestamp) + 1).toISOString()
    d.prepare("UPDATE audit_settings SET value=? WHERE key='chain_serialised_since'").run(since)
    const ts = new Date(Date.parse(parent.timestamp) + 1).toISOString()
    const payload = [ts, '', 'old@x', 'MCP_CALL', 'mcp:old', 'success', ''].join('|')
    d.prepare('INSERT INTO audit_events (timestamp, actor_email, action, resource, outcome, prev_hash, checksum) VALUES (?,?,?,?,?,?,?)')
      .run(ts, 'old@x', 'MCP_CALL', 'mcp:old', 'success', parent.checksum, sha(parent.checksum + payload))
    expect(await A.verifyAuditChain()).toMatchObject({ valid: true, historicalForks: 1 })

    const ts2 = new Date(Date.parse(tip.timestamp) + 5).toISOString()
    const p2 = [ts2, '', 'new@x', 'MCP_CALL', 'mcp:new', 'success', ''].join('|')
    d.prepare('INSERT INTO audit_events (id, timestamp, actor_email, action, resource, outcome, prev_hash, checksum) VALUES (?,?,?,?,?,?,?,?)')
      .run('FORKNEW', ts2, 'new@x', 'MCP_CALL', 'mcp:new', 'success', parent.checksum, sha(parent.checksum + p2))
    const r = await A.verifyAuditChain()
    expect(r.valid).toBe(false)
    expect(r.brokenAt?.reason).toBe('fork')
    d.prepare("DELETE FROM audit_events WHERE id='FORKNEW'").run()
    expect(await A.verifyAuditChain()).toMatchObject({ valid: true, historicalForks: 1 })
  })

  it('detects a modified event', async () => {
    const row = d.prepare("SELECT id, detail FROM audit_events WHERE resource='mcp:7'").get() as { id: string; detail: string }
    d.prepare('UPDATE audit_events SET detail=? WHERE id=?').run('{"i":999}', row.id)
    const r = await A.verifyAuditChain()
    expect(r.brokenAt?.reason).toBe('modified')
    d.prepare('UPDATE audit_events SET detail=? WHERE id=?').run(row.detail, row.id)
    expect((await A.verifyAuditChain()).valid).toBe(true)
  })

  it('detects an event deleted from the middle', async () => {
    const row = d.prepare("SELECT * FROM audit_events WHERE resource='mcp:20'").get() as Record<string, unknown>
    d.prepare('DELETE FROM audit_events WHERE id=?').run(row.id)
    expect((await A.verifyAuditChain()).brokenAt?.reason).toBe('missing_predecessor')
    const cols = Object.keys(row)
    d.prepare(`INSERT INTO audit_events (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(c => row[c]))
    expect((await A.verifyAuditChain()).valid).toBe(true)
  })

  it('retention purge keeps the chain verifiable without rewriting events', async () => {
    // Fresh chain: 5 events two years old, then 3 current ones written by audit().
    d.prepare('DELETE FROM audit_events').run()
    d.prepare("DELETE FROM audit_settings WHERE key IN ('chain_serialised_since','chain_anchors')").run()
    d.prepare("UPDATE audit_settings SET value='365' WHERE key='retention_days'").run()
    let prev = '0'
    const base = Date.now() - 730 * 86400_000
    for (let i = 0; i < 5; i++) {
      const ts = new Date(base + i * 1000).toISOString()
      const sum = sha(prev + [ts, '', 'old@x', 'LOGIN', `user:${i}`, 'success', ''].join('|'))
      d.prepare('INSERT INTO audit_events (timestamp, actor_email, action, resource, outcome, prev_hash, checksum) VALUES (?,?,?,?,?,?,?)').run(ts, 'old@x', 'LOGIN', `user:${i}`, 'success', prev, sum)
      prev = sum
    }
    vi.resetModules()
    const B = await import('./audit')
    for (let i = 0; i < 3; i++) await B.audit(null, actor, 'UI_ACTION', `ui:${i}`)
    expect(await B.verifyAuditChain()).toMatchObject({ valid: true, totalRows: 8 })
    const survivorsBefore = d.prepare("SELECT id, prev_hash, checksum FROM audit_events WHERE action='UI_ACTION'").all()

    const res = await B.purgeOldAuditEvents()
    expect(res.purged).toBe(5)
    // Surviving events are untouched (no prev_hash rewrite); the cut link is recorded as an anchor.
    expect(d.prepare("SELECT id, prev_hash, checksum FROM audit_events WHERE action='UI_ACTION'").all()).toEqual(survivorsBefore)
    expect(JSON.parse((d.prepare("SELECT value FROM audit_settings WHERE key='chain_anchors'").get() as { value: string }).value)).toEqual([prev])
    expect(await B.verifyAuditChain()).toMatchObject({ valid: true, totalRows: 4, historicalForks: 0 }) // 3 + AUDIT_PURGE
  })
})
