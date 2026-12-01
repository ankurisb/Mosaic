import fs from 'fs'
import path from 'path'
export const runtime = 'nodejs'

// /api/deployment is near-static (it changes on deploy, when the process
// restarts) but was fetched by the app shell and several pages. It used to spawn
// a git subprocess AND hit GitHub's API on EVERY request (~1.5 s). Now: build
// date is read once, the GitHub update-check is cached for 6 h, and the whole
// response is memoised for 60 s.
const DEPLOY_TTL_MS = 60_000
let deployCache: { at: number; body: Record<string, unknown> } | null = null
const GH_TTL_MS = 6 * 3600_000
let ghCache: { at: number; latestVersion: string | null; latestReleaseUrl: string | null } | null = null

let buildDateMemo: string | null = null
function getBuildDate(): string {
  // No git subprocess — read a build-time env var if present, else today
  // (memoised for the process lifetime; the process restarts on deploy).
  if (buildDateMemo) return buildDateMemo
  buildDateMemo = (process.env.MOSAIC_BUILD_DATE || '').trim() || new Date().toISOString().slice(0, 10).replace(/-/g, '')
  return buildDateMemo
}

function parseChangelog(md: string) {
  const releases: Array<{ version: string; date: string; sections: Record<string, string[]> }> = []
  let current: typeof releases[0] | null = null
  let currentSection = ''
  for (const line of md.split('\n')) {
    const releaseMatch = line.match(/^## \[(\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})/)
    if (releaseMatch) {
      current = { version: releaseMatch[1], date: releaseMatch[2], sections: {} }
      releases.push(current)
      continue
    }
    const sectionMatch = line.match(/^### (.+)/)
    if (sectionMatch && current) { currentSection = sectionMatch[1]; current.sections[currentSection] = []; continue }
    const itemMatch = line.match(/^- (.+)/)
    if (itemMatch && current && currentSection) current.sections[currentSection].push(itemMatch[1])
  }
  return releases
}

export async function GET() {
  if (deployCache && Date.now() - deployCache.at < DEPLOY_TTL_MS) return Response.json(deployCache.body)
  const isVercel = !!process.env.VERCEL
  const dbUrl = process.env.DATABASE_URL || ''
  const isNeon = dbUrl.includes('neon.tech') || dbUrl.includes('neondb.net') || dbUrl.includes('postgresql')
  const isSqlite = dbUrl.startsWith('sqlite')

  let changelog: ReturnType<typeof parseChangelog> = []
  try {
    const md = fs.readFileSync(path.join(process.cwd(), 'CHANGELOG.md'), 'utf8')
    changelog = parseChangelog(md)
  } catch { /* CHANGELOG.md not found */ }

  // Read current version from package.json
  let currentVersion = '1.0.0'
  // Real installed dependency versions, read from package.json at runtime (honest —
  // no hardcoded "up to date" claim). We surface a curated set of the notable
  // runtime deps; versions are whatever is actually pinned/installed in this build.
  let dependencies: { name: string; version: string }[] = []
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'))
    currentVersion = pkg.version || '1.0.0'
    const deps: Record<string, string> = { ...(pkg.dependencies || {}) }
    const NOTABLE = ['next', 'react', '@anthropic-ai/sdk', 'better-sqlite3', '@neondatabase/serverless', 'jose', 'bcryptjs', 'react-markdown', 'typescript']
    dependencies = NOTABLE
      .filter(n => deps[n] || (pkg.devDependencies && pkg.devDependencies[n]))
      .map(n => ({ name: n, version: String(deps[n] || pkg.devDependencies[n]).replace(/^[\^~]/, '') }))
  } catch { /* use fallback */ }

  // Check for updates via GitHub releases API
  let latestVersion: string | null = null
  let latestReleaseUrl: string | null = null
  let updateAvailable = false
  try {
    if (ghCache && Date.now() - ghCache.at < GH_TTL_MS) {
      latestVersion = ghCache.latestVersion
      latestReleaseUrl = ghCache.latestReleaseUrl
    } else {
      const { getKey } = await import('@/lib/keys')
      const token = await getKey('GITHUB_TOKEN')
      const repo  = await getKey('GITHUB_REPO') || 'ankurisb/Mosaic'
      if (token && repo) {
        const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
          signal: AbortSignal.timeout(5000),
        })
        if (res.ok) {
          const data = await res.json() as { tag_name: string; html_url: string }
          latestVersion = data.tag_name?.replace(/^v/, '') || null
          latestReleaseUrl = data.html_url || null
        }
      }
      ghCache = { at: Date.now(), latestVersion, latestReleaseUrl }   // cache even a null/offline result (6 h) so we don't retry per request
    }
    if (latestVersion) {
      const [lMaj, lMin, lPat] = latestVersion.split('.').map(Number)
      const [cMaj, cMin, cPat] = currentVersion.split('.').map(Number)
      updateAvailable = lMaj > cMaj || (lMaj === cMaj && lMin > cMin) || (lMaj === cMaj && lMin === cMin && lPat > cPat)
    }
  } catch { /* offline or no token */ }

  // Edition drives the update UX. Prefer the explicit MOSAIC_EDITION the installer
  // sets (authoritative); otherwise infer from how Mosaic is served:
  //  - localhost / no real domain (internal TLS) => Personal (Electron DMG on a
  //    laptop, can self-update).
  //  - a real hostname with public TLS (CADDY_TLS) => Enterprise (server, updates
  //    are an IT operation, not a self-service button).
  // The client additionally requires the Electron updater bridge before offering an
  // in-app "Update now"; this flag drives the messaging either way.
  let edition = (process.env.MOSAIC_EDITION || '').toLowerCase()
  if (edition !== 'personal' && edition !== 'enterprise') {
    const hostname = (process.env.MOSAIC_HOSTNAME || 'localhost').toLowerCase()
    const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '' || hostname.endsWith('.local')
    edition = (isLocalHost && !process.env.CADDY_TLS) ? 'personal' : 'enterprise'
  }

  let defaultModel = ''
  try { const { getDefaultModelId } = await import('@/lib/models'); defaultModel = await getDefaultModelId() } catch { /* leave blank */ }

  const body = {
    mode: isVercel ? 'vercel' : 'self-hosted',
    edition,
    defaultModel,
    scheduler: isVercel ? 'Vercel Cron' : 'Built-in',
    database: isSqlite ? 'SQLite (local)' : isNeon ? 'Neon Postgres (cloud)' : 'Postgres',
    appUrl: process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000',
    nodeEnv: process.env.NODE_ENV || 'development',
    buildDate: getBuildDate(),
    changelog,
    currentVersion,
    dependencies,
    license: await (async () => {
      // Surface a compact license status for the UI gate/banner (no key material).
      try {
        const { getLicenseStateAsync } = await import('@/lib/license')
        const s = await getLicenseStateAsync()
        return { status: s.status, message: s.message, seats_ok: s.seats_ok, seat_limit: s.seat_limit, active_seats: s.active_seats, expires_at: s.expires_at }
      } catch { return { status: 'unconfigured' } }
    })(),
    latestVersion,
    latestReleaseUrl,
    updateAvailable,
  }
  deployCache = { at: Date.now(), body }
  return Response.json(body)
}
