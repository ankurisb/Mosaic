// Every production package must run on the Node version the Docker image ships. npm skips an optional package
// whose install fails, so an engines mismatch can silently remove a driver from the image (1.6.224: tedious 20
// needs Node 22, the image runs Node 20, and SQL Server/Fabric support vanished from the build).
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import semver from 'semver'

const root = path.resolve(__dirname, '..')
const major = Number((fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8').match(/FROM node:(\d+)/) || [])[1])
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string; dev?: boolean; optional?: boolean; engines?: { node?: string } | string[] }> }

describe('runtime engines', () => {
  it('the Dockerfile pins a Node major', () => { expect(major).toBeGreaterThanOrEqual(18) })
  it('every non-dev package supports the image\'s Node version', () => {
    const runtime = `${major}.18.0`
    const bad: string[] = []
    for (const [k, v] of Object.entries(lock.packages)) {
      if (!k || v.dev) continue
      const range = !Array.isArray(v.engines) ? v.engines?.node : undefined
      if (!range) continue
      if (!semver.satisfies(runtime, range, { includePrerelease: true })) bad.push(`${k.replace(/^.*node_modules\//, '')}@${v.version} needs node ${range}${v.optional ? ' (optional: would be silently skipped)' : ''}`)
    }
    expect(bad).toEqual([])
  })
  it('SQL Server driver is a required dependency', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    expect(pkg.dependencies?.mssql).toBeTruthy()
    expect(pkg.optionalDependencies?.mssql).toBeUndefined()
  })
})
