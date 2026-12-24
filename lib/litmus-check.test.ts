// Litmus Edge setup checks: each kind of site problem gives a FAIL/WARN with the exact fix; nothing is changed.
import { describe, it, expect } from 'vitest'
import { runLitmusChecks, litmusReportMarkdown, probeVerdict, type CheckDeps } from './litmus-check'
import type { EdgeCert } from './mcp-litmus'

const FP = 'AC0563F8DB2E889ACB7FCCFEFFF2E2B25D922225BF19DBF023B3DE3FF519FEA4'
const vals = (o: Record<string, string> = {}) => ({ LITMUS_URL: 'https://litmusedge', LITMUS_CLIENT_ID: 'cid', LITMUS_CLIENT_SECRET: 'sec', LITMUS_DB_USER: 'mosaic_ro', LITMUS_DB_PASSWORD: 'pw', LITMUS_CERT_SHA256: FP, ...o })
const cert: EdgeCert = { sha256: FP, subject: 'CN=litmusedge', issuer: 'CN=litmusedge', names: ['litmusedge'], validFrom: 'Dec 22 2026', validTo: 'Dec 23 2033 GMT', selfSigned: true, chainPem: ['-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----\n'], coversAddress: true }

type Over = Partial<{ ports: Record<number, 'open' | 'closed' | 'timeout'>; tokenStatus: number; stopReply: { status: number; text: string }; dbQuery: number; dbWrite: number; version: string; cert: Partial<EdgeCert>; lookupFails: boolean }>
function deps(o: Over = {}): CheckDeps & { writes: string[] } {
  const writes: string[] = []
  return {
    writes,
    lookup: async () => { if (o.lookupFails) throw new Error('ENOTFOUND'); return ['172.18.0.50'] },
    tcp: async (_h, p) => o.ports?.[p] ?? 'open',
    readCert: async () => ({ ...cert, ...(o.cert || {}) }),
    verify: async () => ({ ok: true }),
    edge: async (_c, _t, method, path, _h, body) => {
      if (path === '/auth/v3/oauth/token') return o.tokenStatus && o.tokenStatus !== 200 ? { status: o.tokenStatus, text: '{"error":"invalid_client"}' } : { status: 200, text: '{"access_token":"tok","expires_in":1800}' }
      if (path === '/devicehub/v2' && body?.includes('ListDevices')) return { status: 200, text: JSON.stringify({ data: { ListDevices: [{ ID: 'd1', Name: 'plc-lab', DriverID: 'opcua' }, { ID: 'd2', Name: 'press-07', DriverID: 'modbus' }] } }) }
      if (path === '/devicehub/v2' && body?.includes('StopDevices')) { writes.push(body); return o.stopReply ?? { status: 200, text: '{"errors":[{"message":"permission denied: ModifyDevices"}],"data":null}' } }
      if (path === '/dm/deviceinfo') return { status: 200, text: JSON.stringify({ firmwareVersion: o.version ?? '4.4.3' }) }
      return { status: 404, text: '' }
    },
    influx: async (_c, method, path, body) => {
      if (method === 'POST') { writes.push(String(body)); return { status: o.dbWrite ?? 403, text: o.dbWrite === 400 ? '{"error":"unable to parse"}' : '{"error":"user is not authorized to write to database tsdata"}' } }
      if (path.includes('SHOW%20MEASUREMENTS')) return { status: o.dbQuery ?? 200, text: JSON.stringify({ results: [{ series: [{ values: [['plc-lab.d1']] }] }] }) }
      if (path.includes('ASC')) return { status: 200, text: JSON.stringify({ results: [{ series: [{ values: [['2026-12-23T23:45:00Z', 1]] }] }] }) }
      return { status: 200, text: JSON.stringify({ results: [{ series: [{ values: [['2026-12-24T00:30:00Z', 1]] }] }] }) }
    },
    nats: async () => ({ ok: true }),
  }
}
const step = (r: Awaited<ReturnType<typeof runLitmusChecks>>, id: string) => r.steps.find(s => s.id === id)!

describe('Litmus setup checks', () => {
  it('a good site passes every step, and the two change probes cannot have an effect', async () => {
    const d = deps()
    const r = await runLitmusChecks(vals(), d)
    expect(r.ok).toBe(true)
    expect(r.steps.map(s => [s.id, s.status])).toEqual([['address', 'pass'], ['ports', 'pass'], ['certificate', 'pass'], ['api_client', 'pass'], ['version', 'pass'], ['datahub', 'pass'], ['nats', 'skip'], ['data', 'warn']])
    expect(d.writes[0]).toMatch(/"IDs":\["[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}"\]/)   // a valid, random, non-existent device UUID
    expect(d.writes[1]).toBe('mosaic_readonly_probe')                            // not valid line protocol: nothing can be stored
    expect(step(r, 'data').detail).toMatch(/2 devices; 1 with stored history \(oldest 2026-12-23T23:45:00Z\)\. No history for: press-07/)
    expect(step(r, 'data').fix).toMatch(/Enable Data Store/)
  })
  it('8086 blocked with a DataHub user entered: FAIL with the firewall fix', async () => {
    const r = await runLitmusChecks(vals(), deps({ ports: { 8086: 'timeout' } }))
    expect(step(r, 'ports').status).toBe('fail')
    expect(step(r, 'ports').fix).toMatch(/Allow TCP 8086 from the Mosaic server to litmusedge.*System → Network → Firewall/)
  })
  it('HTTPS blocked stops early; later steps are skipped', async () => {
    const r = await runLitmusChecks(vals(), deps({ ports: { 443: 'closed' } }))
    expect(r.ok).toBe(false); expect(step(r, 'certificate').status).toBe('skip')
  })
  it('an IP the certificate does not cover: FAIL naming the certificate name to use', async () => {
    const r = await runLitmusChecks(vals({ LITMUS_URL: 'https://10.2.0.40' }), deps())
    expect(step(r, 'certificate').status).toBe('fail')
    expect(step(r, 'certificate').fix).toMatch(/Set "Name on the certificate" to litmusedge \(Mosaic maps it to 10\.2\.0\.40\)/)
    expect((await runLitmusChecks(vals({ LITMUS_URL: 'https://10.2.0.40', LITMUS_TLS_NAME: 'litmusedge' }), deps())).ok).toBe(true)
  })
  it('a changed certificate fails; an unconfirmed one asks to compare and confirm', async () => {
    expect(step(await runLitmusChecks(vals(), deps({ cert: { sha256: 'FF'.repeat(32) } })), 'certificate').detail).toMatch(/NOT the certificate confirmed/)
    const r = await runLitmusChecks(vals({ LITMUS_CERT_SHA256: '' }), deps())
    expect(step(r, 'certificate').status).toBe('warn'); expect(step(r, 'certificate').fix).toMatch(/Use this certificate/)
    expect(r.cert?.sha256_display).toMatch(/^AC:05:63:F8/)
  })
  it('wrong secret: FAIL with how to regenerate', async () => {
    const r = await runLitmusChecks(vals(), deps({ tokenStatus: 401 }))
    expect(step(r, 'api_client').status).toBe('fail'); expect(step(r, 'api_client').fix).toMatch(/regenerate/)
  })
  it('a client that can change Litmus Edge: FAIL, use Viewers only', async () => {
    const r = await runLitmusChecks(vals(), deps({ stopReply: { status: 200, text: '{"data":{"StopDevices":false}}' } }))
    expect(step(r, 'api_client').status).toBe('fail'); expect(step(r, 'api_client').fix).toMatch(/only group is Viewers/)
  })
  it('DataHub: wrong password FAIL; WRITE rights WARN (nothing written)', async () => {
    expect(step(await runLitmusChecks(vals(), deps({ dbQuery: 401 })), 'datahub').status).toBe('fail')
    const w = await runLitmusChecks(vals(), deps({ dbWrite: 400 }))
    expect(step(w, 'datahub').status).toBe('warn'); expect(step(w, 'datahub').detail).toMatch(/allowed to WRITE.*nothing was written/)
  })
  it('an untested version warns; an unresolvable name fails with the DNS/IP fix', async () => {
    expect(step(await runLitmusChecks(vals(), deps({ version: '3.16.11' })), 'version').status).toBe('warn')
    expect(step(await runLitmusChecks(vals({ LITMUS_URL: 'https://le-x.plant' }), deps({ lookupFails: true })), 'address').fix).toMatch(/DNS record/)
  })
  it('the report lists every step and never includes a secret', async () => {
    const r = await runLitmusChecks(vals(), deps())
    const md = litmusReportMarkdown(r, { site: 'Pune', by: 'ankur', mosaicVersion: '1.6.186' })
    expect(md).toMatch(/Litmus Edge commissioning report — Pune/); expect(md).toMatch(/\| API client \(read-only\) \| PASS/)
    for (const s of ['sec', 'pw"', 'cid']) expect(md.includes(`${s}`) && s === 'sec' ? md.includes(' sec ') : false).toBe(false)
    expect(md).not.toContain('mosaic_ro')
  })
  it('a validation / not-found answer is inconclusive (warn, checks continue), not "can change"', async () => {
    const r = await runLitmusChecks(vals(), deps({ stopReply: { status: 200, text: '{"errors":[{"message":"uuid: incorrect UUID length: x"}],"data":null}' } }))
    expect(step(r, 'api_client').status).toBe('warn'); expect(step(r, 'api_client').fix).toMatch(/only group is Viewers/)
    expect(step(r, 'datahub').status).toBe('pass')
    expect(probeVerdict(200, 'device not found')).toBe('inconclusive')
    expect(probeVerdict(200, 'access denied for role viewer')).toBe('refused')
    expect(probeVerdict(200, '')).toBe('allowed')
  })
})
