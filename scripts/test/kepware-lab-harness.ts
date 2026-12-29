// Kepware lab harness: runs Mosaic's Kepware code (setup checks, inventory, events, pin and GET-only guards)
// against a real Kepware server and grades the results against what the lab is known to contain.
//
//   KEP_HOST=10.20.1.104 KEP_USER=mosaic-reader KEP_PW_FILE=~/.kepware-lab/mosaic-reader.pw \
//   KEP_OPC_THUMB=<SHA-1> npx tsx scripts/test/kepware-lab-harness.ts
//
// The password is read from a 0600 file and never printed. Nothing is changed on Kepware.
// Chat-level grading (values through the OPC UA sidecar) is done in Mosaic itself; see the test report.
import fs from 'node:fs'
import os from 'node:os'
import { readTlsCert, readInventory, selectTags, configFindings, readEvents, eventFindings, kepwareGet, parseKepwareUrl } from '../../lib/mcp-kepware'
import { runKepwareChecks } from '../../lib/kepware-check'

const host = process.env.KEP_HOST || '10.20.1.104'
const user = process.env.KEP_USER || 'mosaic-reader'
const pw = fs.readFileSync((process.env.KEP_PW_FILE || '~/.kepware-lab/mosaic-reader.pw').replace(/^~/, os.homedir()), 'utf8').trim()
const results: Array<{ name: string; ok: boolean; detail: string }> = []
const check = (name: string, ok: boolean, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`) }

async function main() {
  const cert = await readTlsCert(host, 57512)
  const cfg = { ...parseKepwareUrl(`https://${host}:57512`), username: user, password: pw, certSha256: cert.sha256 }
  const vals: Record<string, string> = { OPCUA_ENDPOINT: `opc.tcp://${host}:49320`, OPCUA_AUTH: 'Username', OPCUA_USERNAME: user, OPCUA_PASSWORD: pw, KEPWARE_CONFIG_URL: cfg.url, KEPWARE_CONFIG_CERT_SHA256: cert.sha256, OPCUA_CERT_THUMBPRINT: process.env.KEP_OPC_THUMB || '' }

  const r = await runKepwareChecks(vals)
  check('setup checks run and connection items pass', r.ok, r.steps.filter(s => s.status === 'fail').map(s => s.id).join(',') || 'all pass/warn')

  const t0 = Date.now()
  const inv = await readInventory('harness', cfg, { maxAgeMs: 0 })
  const ms = Date.now() - t0
  check('inventory reads every channel', inv.channels.length >= 4, `${inv.channels.length} channels, ${inv.devices.length} devices, ${inv.tags.length} tags in ${ms} ms`)
  const drivers = new Set(inv.devices.map(d => d.driver))
  for (const d of ['Modbus TCP/IP Ethernet', 'Siemens TCP/IP Ethernet', 'Allen-Bradley ControlLogix Ethernet']) check(`driver present: ${d}`, drivers.has(d))
  const p = selectTags(inv, { channel: 'S7Lab', match: 'Pressure' }).rows[0]
  check('S7 tag address and node id', !!p && p.address === 'DB1.DBD4' && p.data_type === 'Float' && p.node_id === 'ns=2;s=S7Lab.Press02.Pressure', p ? `${p.address} ${p.data_type} ${p.node_id}` : 'missing')
  const bulk = selectTags(inv, { device: 'Press01', match: '*.Bulk.*', limit: 1000 })
  check('Modbus bulk group complete', bulk.total === 1000, `${bulk.total}`)

  const f = configFindings(inv, [host])
  check('word-order note on Press01', f.some(x => x.code === 'modbus_word_order' && x.where === 'ModbusLab.Press01'))

  const ev = await readEvents(cfg, { limit: 500, level: 'warning' })
  check('event log readable and folded', ev.scanned > 0 && ev.distinct <= ev.matched, `${ev.scanned} scanned, ${ev.distinct} distinct`)
  check('licence findings when on a demo licence', eventFindings(ev.events).some(x => x.code === 'licence_time_limited') || !ev.events.some(e => /time limited/i.test(e.message)))

  let pinRefused = false
  try { await kepwareGet({ ...cfg, certSha256: 'AA'.repeat(32) }, '/project/channels') } catch (e) { pinRefused = /CHANGED/.test((e as Error).message) }
  check('changed certificate refused before the login is sent', pinRefused)
  let guard = false
  try { await kepwareGet(cfg, '/admin/server_users') } catch (e) { guard = /Refused/.test((e as Error).message) }
  check('admin paths refused', guard)
  const bad = await kepwareGet({ ...cfg, password: 'not-the-password' }, '/project/channels')
  check('wrong password answered 401', bad.status === 401, `${bad.status}`)

  const failed = results.filter(x => !x.ok)
  console.log(`\n${results.length - failed.length}/${results.length} passed`)
  process.exit(failed.length ? 1 : 0)
}
main().catch(e => { console.error('ERR', (e as Error).message); process.exit(2) })
