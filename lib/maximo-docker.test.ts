// The Maximo connector image copies its files one by one; a module imported but not copied starts locally and
// in tests but fails in production (caught before 1.6.233: maximo-catalog.mjs).
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const dir = path.join(__dirname, '..', 'tools', 'maximo-connector')
describe('Maximo connector image', () => {
  it('copies every module the connector imports', () => {
    const copied = new Set((fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8').match(/^COPY ([^\n]+)\/app\//m)?.[1] || '').trim().split(/\s+/))
    const seen = new Set<string>(), todo = ['maximo-mcp.mjs']
    while (todo.length) {
      const f = todo.pop()!
      if (seen.has(f)) continue
      seen.add(f)
      const src = fs.readFileSync(path.join(dir, f), 'utf8')
      for (const m of src.matchAll(/from '\.\/([a-z0-9-]+\.mjs)'/g)) todo.push(m[1])
    }
    expect([...seen].filter(f => !copied.has(f))).toEqual([])
  })
})
