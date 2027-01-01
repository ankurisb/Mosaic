// Maximo sign-in without API keys: native user/password ("maxauth") as on Maximo 7.6, HTTP Basic (7.6 behind LDAP),
// the old /oslc route, session reuse, and that credentials never reach a URL, a log line or a tool answer.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import net from 'node:net'
// @ts-ignore plain ES module
import { startSim, makeData } from '../tools/maximo-connector/sim/maximo-sim.mjs'
import { runMaximoChecks } from './maximo-check'

type Row = Record<string, any>
const TOKEN = 'tok-0123456789abcdef-signin'
const USERS = { MXREADER: 'Read only 2026!', LDAPUSER: ' spaced pass ' }
const DATA = makeData({ wo: 3000, assets: 300, locations: 30, pms: 30, srs: 100, items: 50 }) as Row
const freePort = () => new Promise<number>(r => { const s = net.createServer(); s.listen(0, () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)) }) })

async function bridge(env: Record<string, string>) {
  const port = await freePort()
  let log = ''
  const p = spawn(process.execPath, [path.resolve('tools/maximo-connector/maximo-mcp.mjs')], { env: { PATH: process.env.PATH || '', PORT: String(port), MCP_TOKEN: TOKEN, MAXIMO_ALLOW_HTTP: '1', ...env } as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] }) as ChildProcess
  p.stdout?.on('data', (d: Buffer) => { log += d }); p.stderr?.on('data', (d: Buffer) => { log += d })
  await new Promise<void>((res, rej) => { const t = setTimeout(() => rej(new Error(`bridge did not start: ${log}`)), 5000); const chk = setInterval(() => { if (/MCP on/.test(log)) { clearTimeout(t); clearInterval(chk); res() } }, 20); p.on('exit', c => { clearTimeout(t); clearInterval(chk); rej(new Error(`bridge exited ${c}: ${log}`)) }) })
  const call = async (name: string, args: Row = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
    const j = await r.json() as Row
    const text = j.result?.content?.[0]?.text || ''
    return { error: j.result?.isError ? text : undefined, value: j.result?.isError ? undefined : (() => { try { return JSON.parse(text) } catch { return text } })(), raw: JSON.stringify(j) }
  }
  return { call, log: () => log, stop: () => p.kill() }
}
async function exitOf(env: Record<string, string>) {
  const p = spawn(process.execPath, [path.resolve('tools/maximo-connector/maximo-mcp.mjs')], { env: { PATH: process.env.PATH || '', PORT: '1', MCP_TOKEN: TOKEN, ...env } as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''; p.stderr?.on('data', (d: Buffer) => { out += d })
  const code = await new Promise<number | null>(r => p.on('exit', r))
  return { code, out }
}

let sim76: Row, simLdap: Row
beforeAll(async () => {
  sim76 = await startSim({ data: DATA, users: USERS, apikeys: false, auth: 'maxauth' })     // Maximo 7.6, native sign-in, no API keys
  simLdap = await startSim({ data: DATA, users: USERS, apikeys: false, auth: 'basic' })    // 7.6 behind LDAP
})
afterAll(async () => { await sim76?.close(); await simLdap?.close() })

describe('Maximo sign-in: native user and password (maxauth), /oslc route', () => {
  it('answers through the connector, reuses the session, never puts credentials in a URL or a log', async () => {
    const b = await bridge({ MAXIMO_URL: `http://127.0.0.1:${sim76.port}/maximo`, MAXIMO_API_PATH: '/oslc', MAXIMO_AUTH: 'maxauth', MAXIMO_USER: 'MXREADER', MAXIMO_PASSWORD: USERS.MXREADER })
    try {
      const before = sim76.stats.logins
      const c = await b.call('count_records', { object: 'workorders' })
      expect(c.error).toBeUndefined()
      expect(c.value.total).toBe(DATA.mxapiwodetail.length)
      for (let i = 0; i < 5; i++) await b.call('count_records', { object: 'assets' })
      expect(sim76.stats.logins - before).toBeLessThanOrEqual(2)          // one session (discovery may race the first call)
      expect(sim76.stats.session_reuse).toBeGreaterThan(3)
      expect(sim76.stats.credentials_in_url || 0).toBe(0)
      expect(b.log()).not.toContain(USERS.MXREADER)
      expect(b.log()).not.toContain(Buffer.from(`MXREADER:${USERS.MXREADER}`).toString('base64'))
      expect(c.raw).not.toContain(USERS.MXREADER)
    } finally { b.stop() }
  })
  it('a wrong password is refused with a fix for this sign-in mode', async () => {
    const b = await bridge({ MAXIMO_URL: `http://127.0.0.1:${sim76.port}/maximo`, MAXIMO_AUTH: 'maxauth', MAXIMO_USER: 'MXREADER', MAXIMO_PASSWORD: 'WrongPw-XYZ' })
    try {
      const c = await b.call('count_records', { object: 'workorders' })
      expect(c.error).toMatch(/401|log in/i)
      expect(c.error).not.toContain('WrongPw-XYZ'); expect(c.error).toMatch(/user or password/)
    } finally { b.stop() }
  })
  it('an API key is refused by a Maximo without API keys', async () => {
    const b = await bridge({ MAXIMO_URL: `http://127.0.0.1:${sim76.port}/maximo`, MAXIMO_APIKEY: sim76.key })
    try { expect((await b.call('count_records', { object: 'workorders' })).error).toMatch(/401/) } finally { b.stop() }
  })
})

describe('Maximo sign-in: HTTP Basic (LDAP)', () => {
  it('works, with a password that has spaces kept exactly', async () => {
    const b = await bridge({ MAXIMO_URL: `http://127.0.0.1:${simLdap.port}/maximo`, MAXIMO_AUTH: 'basic', MAXIMO_USER: 'LDAPUSER', MAXIMO_PASSWORD: USERS.LDAPUSER })
    try {
      const c = await b.call('count_records', { object: 'srs' })
      expect(c.error).toBeUndefined(); expect(c.value.total).toBe(DATA.mxapisr.length)
      expect(simLdap.stats.auth_seen).toContain('basic')
    } finally { b.stop() }
  })
  it('maxauth against a Basic-only Maximo is refused', async () => {
    const b = await bridge({ MAXIMO_URL: `http://127.0.0.1:${simLdap.port}/maximo`, MAXIMO_AUTH: 'maxauth', MAXIMO_USER: 'LDAPUSER', MAXIMO_PASSWORD: USERS.LDAPUSER })
    try { expect((await b.call('count_records', { object: 'srs' })).error).toMatch(/401/) } finally { b.stop() }
  })
})

describe('Maximo sign-in: configuration mistakes stop the connector with a plain reason', () => {
  it('missing password, unknown mode, missing key', async () => {
    expect((await exitOf({ MAXIMO_URL: 'https://m.example/maximo', MAXIMO_AUTH: 'maxauth', MAXIMO_USER: 'X' })).out).toMatch(/MAXIMO_USER and MAXIMO_PASSWORD are required/)
    expect((await exitOf({ MAXIMO_URL: 'https://m.example/maximo', MAXIMO_AUTH: 'kerberos', MAXIMO_USER: 'X', MAXIMO_PASSWORD: 'y' })).out).toMatch(/must be apikey, maxauth or basic/)
    expect((await exitOf({ MAXIMO_URL: 'https://m.example/maximo', MAXIMO_AUTH: 'apikey' })).out).toMatch(/MAXIMO_APIKEY is required/)
  })
})

describe('Maximo setup checks with user and password', () => {
  it('native sign-in passes; names the mode; warns about a password over plain HTTP', async () => {
    const r = await runMaximoChecks({ MAXIMO_URL: `http://127.0.0.1:${sim76.port}/maximo`, MAXIMO_API_PATH: '/oslc', MAXIMO_AUTH: 'maxauth', MAXIMO_USER: 'MXREADER', MAXIMO_PASSWORD: USERS.MXREADER, MAXIMO_ALLOW_HTTP: '1' })
    const s = r.steps.find(x => x.id === 'api_key')!
    expect(s).toMatchObject({ title: 'Sign-in (Maximo user)', status: 'pass' })
    expect(r.steps.find(x => x.id === 'plain_http_password')?.status).toBe('warn')
    expect(JSON.stringify(r)).not.toContain(USERS.MXREADER)
  })
  it('wrong password: fail with the mode-specific fix; user but no password: says what is missing', async () => {
    const r = await runMaximoChecks({ MAXIMO_URL: `http://127.0.0.1:${simLdap.port}/maximo`, MAXIMO_AUTH: 'basic', MAXIMO_USER: 'LDAPUSER', MAXIMO_PASSWORD: 'nope', MAXIMO_ALLOW_HTTP: '1' })
    const s = r.steps.find(x => x.id === 'api_key')!
    expect(s.status).toBe('fail'); expect(s.fix).toMatch(/native sign-in|SSO/)
    const m = await runMaximoChecks({ MAXIMO_URL: `http://127.0.0.1:${simLdap.port}/maximo`, MAXIMO_AUTH: 'basic', MAXIMO_USER: 'LDAPUSER', MAXIMO_ALLOW_HTTP: '1' })
    expect(m.steps.find(x => x.id === 'api_key')!.detail).toMatch(/not entered/)
  })
})

describe('Maximo connection form: sign-in fields', () => {
  it('shows and requires the API key or the user and password, by the sign-in chosen', async () => {
    const { getCatalogEntry, fieldActive } = await import('./mcp-catalog')
    const e = getCatalogEntry('maximo')!
    const req = (vals: Record<string, string>) => e.fields.filter(f => f.required && fieldActive(f, vals)).map(f => f.key)
    expect(req({})).toEqual(['MAXIMO_URL', 'MAXIMO_APIKEY'])
    expect(req({ MAXIMO_AUTH: 'apikey' })).toEqual(['MAXIMO_URL', 'MAXIMO_APIKEY'])
    expect(req({ MAXIMO_AUTH: 'maxauth' })).toEqual(['MAXIMO_URL', 'MAXIMO_USER', 'MAXIMO_PASSWORD'])
    expect(req({ MAXIMO_AUTH: 'basic' })).toEqual(['MAXIMO_URL', 'MAXIMO_USER', 'MAXIMO_PASSWORD'])
    expect(e.fields.find(f => f.key === 'MAXIMO_PASSWORD')?.secret).toBe(true)
  })
})
