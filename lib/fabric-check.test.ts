import { describe, it, expect } from 'vitest'
import { runFabricChecks, fabricKind, explainAadsts, explainSqlError, fabricReportMarkdown, type FabricDeps, type FabricInput } from './fabric-check'

const HOST = 'rwwm5z6iddmejosynptmq7wu7a-zdci66rxz35efntoywmtzkazfi.datawarehouse.fabric.microsoft.com'
const IN: FabricInput = { host: HOST, database: 'lh_gold', tenantId: 'e7ceac8d-18c8-44d8-ba58-6be6c87ed4f8', clientId: '3e564354-b7b0-49b1-874e-55372241ffcc', clientSecret: 's3cret' }

type Over = Partial<FabricDeps> & { sqlMap?: Record<string, unknown[] | Error> }
function deps(o: Over = {}): FabricDeps {
  let t = 1000
  const sqlMap: Record<string, unknown[] | Error> = {
    'DB_NAME()': [{ db: 'lh_gold', principal: 'Mosaic Fabric reader', edition: 'SQL Analytics Endpoint' }],
    'INFORMATION_SCHEMA.TABLES': [{ s: 'dbo', t: 'dim_asset', k: 'BASE TABLE' }, { s: 'dbo', t: 'fact_oee', k: 'BASE TABLE' }],
    'fn_my_permissions': [{ p: 'CONNECT' }, { p: 'SELECT' }],
    'COUNT_BIG': [{ n: 8 }],
    ...(o.sqlMap || {}),
  }
  return {
    resolve: async () => ['52.136.48.228'],
    tcp: async () => 35,
    token: async () => ({ ok: true, token: 'tok' }),
    sql: async (_i, q) => { const k = Object.keys(sqlMap).find(x => q.includes(x)); const v = k ? sqlMap[k] : []; if (v instanceof Error) throw v; return v as Record<string, unknown>[] },
    rest: async () => ({ status: 200, body: JSON.stringify({ value: [{ displayName: 'FOS-CES-Cerence' }, { displayName: 'FOS-JIS-SiMa' }] }) }),
    now: () => (t += 50),
    ...o,
  }
}
const step = (r: Awaited<ReturnType<typeof runFabricChecks>>, id: string) => r.steps.find(s => s.id === id)

describe('fabric-check', () => {
  it('classifies hosts', () => {
    expect(fabricKind(HOST)).toBe('fabric')
    expect(fabricKind('x.database.windows.net')).toBe('azure_sql')
    expect(fabricKind('ws.sql.azuresynapse.net')).toBe('synapse')
    expect(fabricKind('sql01.plant.local')).toBe('other')
  })
  it('passes end to end on a healthy Viewer connection', async () => {
    const r = await runFabricChecks(IN, deps())
    expect(r.ok).toBe(true)
    expect(r.steps.map(s => `${s.id}:${s.status}`)).toEqual(['address:pass', 'network:pass', 'sign_in:pass', 'database:pass', 'tables:pass', 'read_only:pass', 'workspaces:pass', 'response_time:pass'])
    expect(r.tables).toEqual(['dbo.dim_asset', 'dbo.fact_oee'])
    expect(r.workspaces).toEqual(['FOS-CES-Cerence', 'FOS-JIS-SiMa'])
  })
  it('strips tcp: prefix and ,port suffix from a pasted connection string host', async () => {
    const r = await runFabricChecks({ ...IN, host: `tcp:${HOST},1433` }, deps())
    expect(step(r, 'address')?.detail).toContain(HOST)
    expect(r.ok).toBe(true)
  })
  it('refuses to start without ids, secret or database', async () => {
    expect((await runFabricChecks({ ...IN, tenantId: 'nope' }, deps())).steps.find(s => s.id === 'ids')?.status).toBe('fail')
    expect((await runFabricChecks({ ...IN, clientSecret: '' }, deps())).steps.find(s => s.id === 'secret')?.status).toBe('fail')
    expect((await runFabricChecks({ ...IN, database: '' }, deps())).ok).toBe(false)
  })
  it('names DNS and firewall failures', async () => {
    const dnsFail = await runFabricChecks(IN, deps({ resolve: async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }) } }))
    expect(step(dnsFail, 'network')?.detail).toMatch(/does not resolve/)
    const fw = await runFabricChecks(IN, deps({ tcp: async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) } }))
    expect(step(fw, 'network')?.fix).toMatch(/outbound TCP 1433/)
  })
  it('turns AADSTS codes into causes', async () => {
    const cases: Array<[string, RegExp]> = [['AADSTS7000215', /secret is wrong/], ['AADSTS7000222', /expired/], ['AADSTS700016', /No app with this client ID/], ['AADSTS90002', /tenant was not found/], ['AADSTS53003', /Conditional Access/]]
    for (const [code, re] of cases) {
      const r = await runFabricChecks(IN, deps({ token: async () => ({ ok: false, status: 400, body: `{"error":"invalid_client","error_description":"${code}: whatever"}` }) }))
      expect(r.ok).toBe(false)
      expect(step(r, 'sign_in')?.detail).toMatch(re)
      expect(r.steps.some(s => s.id === 'database')).toBe(false)   // stops before SQL
    }
    expect(explainAadsts('AADSTS999999: odd').cause).toMatch(/AADSTS999999/)
  })
  it('explains Fabric access refusals, missing items, paused capacity and throttling', async () => {
    const run = (msg: string) => runFabricChecks(IN, deps({ sqlMap: { 'DB_NAME()': new Error(msg) } }))
    expect(step(await run("Login failed for user '<token-identified principal>'."), 'database')?.fix).toMatch(/Manage access → Viewer[\s\S]*Service principals can call Fabric public APIs/)
    expect(step(await run('Cannot open database "lh_gld" requested by the login.'), 'database')?.detail).toMatch(/"lh_gold" was not found/)
    expect(step(await run('The capacity for this workspace is paused.'), 'database')?.fix).toMatch(/Resume the capacity/)
    expect(step(await run('Request was throttled: TooManyRequests for capacity'), 'database')?.detail).toMatch(/throttling/)
    expect(step(await run('Connection lost - socket hang up'), 'database')?.detail).toMatch(/closed the connection before sign-in finished/)
  })
  it('warns on an empty endpoint (metadata not synced) and on write permissions', async () => {
    const empty = await runFabricChecks(IN, deps({ sqlMap: { 'INFORMATION_SCHEMA.TABLES': [] } }))
    expect(step(empty, 'tables')?.status).toBe('warn')
    expect(step(empty, 'tables')?.fix).toMatch(/not have synced/)
    expect(empty.ok).toBe(true)
    const writer = await runFabricChecks(IN, deps({ sqlMap: { fn_my_permissions: [{ p: 'SELECT' }, { p: 'INSERT' }, { p: 'ALTER' }] } }))
    expect(step(writer, 'read_only')?.status).toBe('warn')
    expect(step(writer, 'read_only')?.fix).toMatch(/Viewer role/)
  })
  it('flags broad workspace visibility, and skips the REST step when the tenant blocks it', async () => {
    const many = await runFabricChecks(IN, deps({ rest: async () => ({ status: 200, body: JSON.stringify({ value: Array.from({ length: 9 }, (_, i) => ({ displayName: `ws${i}` })) }) }) }))
    expect(step(many, 'workspaces')?.status).toBe('warn')
    const blocked = await runFabricChecks(IN, deps({ rest: async () => ({ status: 401, body: '' }) }))
    expect(step(blocked, 'workspaces')?.status).toBe('skip')
    expect(blocked.ok).toBe(true)
  })
  it('azure sql login failure points at a contained user, not workspace access', () => {
    expect(explainSqlError(new Error("Login failed for user '<token-identified principal>'"), { database: 'db' }, 'azure_sql').fix).toMatch(/CREATE USER/)
  })
  it('report has no secret', async () => {
    const r = await runFabricChecks(IN, deps())
    const md = fabricReportMarkdown(r, 'CES')
    expect(md).not.toContain('s3cret')
    expect(md).toContain('| Sign-in (Entra) | PASS |')
  })
})

describe('fabric-check address mistakes', () => {
  it('stops at the web address with a copy-the-SQL-string fix', async () => {
    const r = await runFabricChecks({ host: 'app.fabric.microsoft.com', port: 1433, database: 'lh_gold', tenantId: '00000000-0000-0000-0000-000000000000', clientId: '00000000-0000-0000-0000-000000000000', clientSecret: 'x' }, {} as never)
    expect(r.ok).toBe(false)
    expect(r.steps).toHaveLength(1)
    expect(r.steps[0].detail).toMatch(/web address/)
    expect(r.steps[0].fix).toMatch(/SQL connection string/)
  })
})
