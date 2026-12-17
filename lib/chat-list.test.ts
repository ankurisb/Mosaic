import { describe, it, expect } from 'vitest'
import { browseQuery, searchQuerySqlite, filterClause, encodeCursor, decodeCursor, chatToMarkdown } from './chat-list'
import { ftsQuery, messageFlags } from './chat-index'

describe('chat list queries', () => {
  it('scopes every query to the user and applies filters', () => {
    const f = filterClause({ userId: 'U', folder: 'none', from: '2026-12-01', to: '2026-12-10', chart: true, research: true })
    expect(f.sql).toContain('c.user_id = ?')
    expect(f.sql).toContain('c.folder_id IS NULL')
    expect(f.sql).toContain('c.has_chart = 1')
    expect(f.params).toEqual(['U', '2026-12-01', '2026-12-11'])
    expect(filterClause({ userId: 'U', from: 'x' }).params).toEqual(['U']) // bad dates ignored
  })
  it('keyset-pages browse queries in the sort direction', () => {
    const first = browseQuery({ userId: 'U' })
    expect(first.sql).toMatch(/ORDER BY c.updated_at DESC, c.id DESC LIMIT 51/)
    const next = browseQuery({ userId: 'U', cursor: encodeCursor(['2026-12-01 10:00:00', 'ID9']) })
    expect(next.sql).toContain('(c.updated_at < ? OR (c.updated_at = ? AND c.id < ?))')
    expect(next.params.slice(-3)).toEqual(['2026-12-01 10:00:00', '2026-12-01 10:00:00', 'ID9'])
    const az = browseQuery({ userId: 'U', sort: 'az', cursor: encodeCursor(['M', 'x']) })
    expect(az.sql).toContain('c.title > ?')
  })
  it('ranks search hits per chat and offset-pages them', () => {
    const s = searchQuerySqlite({ userId: 'U', cursor: encodeCursor([50]) }, '"oee"*')
    expect(s.sql).toContain('chat_fts MATCH ?')
    expect(s.sql).toContain('ORDER BY h.rank ASC')
    expect(s.sql).toContain('OFFSET 50')
    expect(s.params[0]).toBe('"oee"*')
  })
  it('makes safe FTS queries and classifies messages', () => {
    expect(ftsQuery('VMC-89 "downtime" OR x*')).toBe('"vmc-89"* "downtime"* "or"* "x"*')
    expect(ftsQuery('  ')).toBe('')
    expect(messageFlags([{ name: 'render_chart' }])).toEqual({ chart: true, research: false })
    expect(messageFlags('[{"name":"deep_research"}]')).toEqual({ chart: false, research: true })
    expect(decodeCursor('garbage!!')).toBeNull()
  })
  it('exports a chat as readable markdown', () => {
    const md = chatToMarkdown({ title: 'OEE at ASK', folder_name: 'Demo' }, [{ role: 'user', content: 'why?' }, { role: 'assistant', content: 'because', tool_calls: '[{"name":"call_api"}]' }])
    expect(md).toContain('## OEE at ASK'); expect(md).toContain('folder: Demo'); expect(md).toContain('_(tools: call_api)_')
  })
})
