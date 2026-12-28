// lib/report-pdf-not-kept.test.ts — report PDFs are not stored; old ones are removed at boot.
import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

describe('report PDFs are not kept', () => {
  it('the runner writes no PDF file and records no path', () => {
    const src = readFileSync(join(__dirname, 'report-runner.ts'), 'utf8')
    expect(src).not.toMatch(/writeFile|mkdir/)
    expect(src).toMatch(/pdf_path = NULL/)
  })

  it('boot data migration deletes stored PDFs and clears their paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rpdf-'))
    const reports = join(dir, 'data', 'reports'); require('fs').mkdirSync(reports, { recursive: true })
    const old = join(reports, 'report-OLD1.pdf'); writeFileSync(old, 'x')
    const dbPath = join(dir, 'm.db')
    process.env.DATABASE_URL = `sqlite://${dbPath}`
    const d = new Database(dbPath)
    d.exec(`CREATE TABLE report_instances (id TEXT PRIMARY KEY, name TEXT, status TEXT, pdf_path TEXT);
            CREATE TABLE integration_rules (id TEXT, name TEXT, source_id TEXT, query TEXT, created_by TEXT, saved_query_id TEXT, source_type TEXT);
            CREATE TABLE report_templates (id TEXT, sections TEXT, created_by TEXT);`)
    d.prepare('INSERT INTO report_instances VALUES (?,?,?,?)').run('OLD1', 'old', 'completed', old)
    d.prepare('INSERT INTO report_instances VALUES (?,?,?,?)').run('RCA1', 'rca', 'completed', '/data/rca/x.pdf')
    const { getDb } = await import('./db')
    const { runDataMigrations } = await import('./migrate-data')
    await runDataMigrations(getDb())
    expect(existsSync(old)).toBe(false)
    const rows = d.prepare('SELECT id, pdf_path FROM report_instances ORDER BY id').all()
    expect(rows).toEqual([{ id: 'OLD1', pdf_path: null }, { id: 'RCA1', pdf_path: '/data/rca/x.pdf' }])
  })
})
