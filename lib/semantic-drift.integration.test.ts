import { describe, it, expect, beforeAll } from 'vitest'
import Database from 'better-sqlite3'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomBytes } from 'crypto'

const dbPath = join(tmpdir(), `sem-drift-${randomBytes(6).toString('hex')}.db`)
process.env.DATABASE_URL = `sqlite://${dbPath}`

beforeAll(() => {
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE semantic_descriptions (
      id TEXT PRIMARY KEY DEFAULT (hex(randomblob(16))), source_type TEXT NOT NULL DEFAULT 'database',
      source_id TEXT NOT NULL, object_type TEXT NOT NULL, object_key TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', created_by TEXT, updated_at TEXT,
      role TEXT, data_type TEXT, unit TEXT, default_aggregation TEXT, additivity TEXT,
      accumulation TEXT, time_grain TEXT, status TEXT, confidence REAL, evidence TEXT );
    CREATE TABLE semantic_sources (
      source_type TEXT NOT NULL, source_id TEXT NOT NULL, schema_fingerprint TEXT,
      model_version INTEGER NOT NULL DEFAULT 1, last_introspected_at TEXT, updated_at TEXT,
      prev_fields TEXT, drift_added TEXT, drift_removed TEXT, drift_retyped TEXT, drift_at TEXT,
      cube_serving TEXT, cube_reason TEXT, cube_checked_at TEXT,
      PRIMARY KEY (source_type, source_id) );
    INSERT INTO semantic_descriptions (source_type,source_id,object_type,object_key,description,role,status)
      VALUES ('database','s1','column','t.a','energy','measure','verified'),
             ('database','s1','column','t.b','temp','measure','proposed'),
             ('database','s1','table','t','a table','',NULL);
  `)
  db.close()
})

describe('semantic-drift DB helpers (integration)', () => {
  it('records and reads a fingerprint, bumping model_version on change', async () => {
    const { recordFingerprint, getStoredFingerprint } = await import('./semantic-drift')
    expect(await getStoredFingerprint('database', 's1')).toBeNull()
    await recordFingerprint('database', 's1', 'fp-1')
    expect(await getStoredFingerprint('database', 's1')).toBe('fp-1')
    await recordFingerprint('database', 's1', 'fp-2')
    expect(await getStoredFingerprint('database', 's1')).toBe('fp-2')
  })

  it('summarises semantic health (structured/verified/proposed + coverage)', async () => {
    const { getSemanticHealth } = await import('./semantic-drift')
    const h = await getSemanticHealth('database', 's1', 4)   // schema has 4 fields
    expect(h.structured).toBe(2)       // two rows with role set
    expect(h.verified).toBe(1)
    expect(h.proposed).toBe(1)
    expect(h.coverage_pct).toBe(50)    // 2 of 4
    expect(h.last_introspected_at).not.toBeNull()
  })
})

describe('recordSchemaState (drift state machine)', () => {
  // Tolerate SQLite auto-parse (lib/db.ts): a JSON TEXT column may read back as a string
  // (raw) or an already-parsed array. Normalise before asserting.
  const asArr = (v: unknown): unknown[] => (typeof v === 'string' ? JSON.parse(v) : (Array.isArray(v) ? v : []))

  it('baseline is silent; a real change sets sticky drift; acknowledge clears it', async () => {
    const { recordSchemaState, acknowledgeDrift } = await import('./semantic-drift')
    const { getDb } = await import('./db')
    const sql = getDb()
    const read = async () => (await sql`SELECT prev_fields, drift_added, drift_removed, drift_retyped, drift_at
      FROM semantic_sources WHERE source_type='database' AND source_id='d1'`)[0] as Record<string, unknown>

    const v1 = [{ object_key: 't.a', data_type: 'int' }, { object_key: 't.b', data_type: 'text' }]
    // First observation → baseline only, no drift.
    let diff = await recordSchemaState('database', 'd1', v1)
    expect(diff.changed).toBe(false)
    let row = await read()
    expect(row.drift_at).toBeNull()
    expect(asArr(row.prev_fields)).toHaveLength(2)

    // Add a column + retype another → drift detected.
    const v2 = [{ object_key: 't.a', data_type: 'int' }, { object_key: 't.b', data_type: 'int' }, { object_key: 't.c', data_type: 'int' }]
    diff = await recordSchemaState('database', 'd1', v2)
    expect(diff.added).toEqual(['t.c'])
    expect(diff.retyped).toEqual(['t.b'])
    row = await read()
    expect(asArr(row.drift_added)).toEqual(['t.c'])
    expect(asArr(row.drift_retyped)).toEqual(['t.b'])
    expect(row.drift_at).not.toBeNull()

    // Re-run unchanged → drift stays sticky (not cleared by a quiet refresh).
    diff = await recordSchemaState('database', 'd1', v2)
    expect(diff.changed).toBe(false)
    row = await read()
    expect(asArr(row.drift_added)).toEqual(['t.c'])

    // Acknowledge → cleared.
    await acknowledgeDrift('database', 'd1')
    row = await read()
    expect(row.drift_at).toBeNull()
    expect(row.drift_added).toBeNull()
  })

  it('ignores an empty field list so a transient introspection miss cannot clobber the baseline', async () => {
    const { recordSchemaState } = await import('./semantic-drift')
    const { getDb } = await import('./db')
    const sql = getDb()
    await recordSchemaState('database', 'd2', [{ object_key: 'x.a', data_type: 'int' }])
    const diff = await recordSchemaState('database', 'd2', [])
    expect(diff.changed).toBe(false)
    const row = (await sql`SELECT prev_fields FROM semantic_sources WHERE source_id='d2'`)[0] as Record<string, unknown>
    expect(asArr(row.prev_fields)).toEqual([{ object_key: 'x.a', data_type: 'int' }])
  })

  it('surfaces drift through getCoverageSummary', async () => {
    const { recordSchemaState, getCoverageSummary } = await import('./semantic-drift')
    const { getDb } = await import('./db')
    const sql = getDb()
    // getCoverageSummary reads db_connections — ensure the table + a row exist.
    await sql`CREATE TABLE IF NOT EXISTS db_connections (id TEXT PRIMARY KEY, label TEXT, dialect TEXT, created_at TEXT)`
    await sql`INSERT INTO db_connections (id, label, dialect, created_at) VALUES ('d3', 'Cov Source', 'postgres', datetime('now'))`
    await recordSchemaState('database', 'd3', [{ object_key: 'q.a', data_type: 'int' }])
    await recordSchemaState('database', 'd3', [{ object_key: 'q.a', data_type: 'int' }, { object_key: 'q.b', data_type: 'int' }])
    const summary = await getCoverageSummary()
    const cov = summary.sources.find(s => s.source_id === 'd3')
    expect(cov?.drift?.added).toEqual(['q.b'])
  })
})
