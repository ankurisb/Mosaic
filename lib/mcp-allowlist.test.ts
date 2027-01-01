// Every image a catalog connector runs must be on the MCP manager's default allowlist (docker-compose.yml), or
// provisioning fails with "not on the manager allowlist" on a fresh install.
import { it, expect } from 'vitest'
import fs from 'node:fs'
import { MCP_CATALOG } from './mcp-catalog'
it('catalog images are on the default MCP_ALLOWED_IMAGES and pre-pulled when they are Mosaic\'s own', () => {
  const compose = fs.readFileSync('docker-compose.yml', 'utf8')
  const m = /MCP_ALLOWED_IMAGES=\$\{MCP_ALLOWED_IMAGES:-([^}]+)\}/.exec(compose)
  expect(m).toBeTruthy()
  const allowed = m![1].split(',').map(s => s.trim())
  for (const e of MCP_CATALOG) {
    const repo = e.image.split('@')[0].replace(/:[^/:]+$/, '')
    expect([e.id, allowed.includes(repo)]).toEqual([e.id, true])
    if (repo.startsWith('ghcr.io/ankurisb/')) expect([e.id, compose.includes(`image: ${repo}:`)]).toEqual([e.id, true])
  }
})
