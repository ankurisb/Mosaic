// Builds the Maximo cases for the chat release gate, with the right answers read straight from the Maximo
// simulator's API (not through Mosaic, so the gate never grades Mosaic against itself).
//   docker exec -i -w /app mosaic node /data/evals/maximo-truth.mjs <out.json> < simkey
// The simulator's key comes on stdin and is never printed. The simulator is the lab one on the box's private
// network (self-signed, so its certificate is not checked here; never point this at a real Maximo).
import https from 'node:https'
import fs from 'node:fs'

const key = fs.readFileSync(0, 'utf8').trim()
const HOST = process.env.SIM_HOST || 'maximo-sim', PORT = Number(process.env.SIM_PORT || 9443)
const get = p => new Promise((res, rej) => https.get({ host: HOST, port: PORT, path: '/maximo/api/os/' + p, headers: { apikey: key, Accept: 'application/json' }, rejectUnauthorized: false }, r => {
  let b = ''; r.on('data', d => { b += d }); r.on('end', () => { try { res(JSON.parse(b)) } catch { rej(new Error(b.slice(0, 200))) } })
}).on('error', rej))
const q = o => new URLSearchParams({ lean: '1', ...o }).toString()
async function all(os, where, select, max = 400000) {
  const rows = []
  for (let p = 1; ; p++) {
    const j = await get(`${os}?${q({ 'oslc.select': select, 'oslc.where': where, 'oslc.orderBy': '+' + select.split(',')[0], 'oslc.pageSize': '1000', pageno: String(p) })}`)
    rows.push(...(j.member || []))
    if (!(j.member || []).length || !j.responseInfo?.nextPage || rows.length >= max) break
  }
  return rows
}
const count = async (os, where) => (await get(`${os}?${q({ 'oslc.where': where, count: '1' })}`)).totalCount

const fmt = n => String(n)
// The distinctive part of a recorded reason, so a faithful paraphrase still passes ("Raised in error: wrong asset"
// is often written "raised in error, wrong asset").
const KEY = { 'Waiting for seal kit from stores': 'seal kit', 'Spare on order, ETA next week': { re: 'on order', flags: 'i' }, 'Awaiting vendor technician': { re: 'vendor technician', flags: 'i' } }
const keyOf = m => KEY[m] || m.split(/[:,]/)[0].split(' ').slice(0, 3).join(' ')
const cases = []
const add = c => cases.push({ max_seconds: 150, max_errors: 0, ...c })

// 1-2. Counts
const total = await count('mxapiwodetail', 'wonum="*"')
add({ id: 'mx-total', smoke: true, kind: 'count', question: 'Using Maximo, how many work orders are there in total?', expect: { all: [fmt(total)] } })
const can = await count('mxapiwodetail', 'status="CAN"')
add({ id: 'mx-cancelled', kind: 'count', question: 'In Maximo, how many work orders are cancelled across all sites?', expect: { all: [fmt(can)] } })
const cmNashua = await count('mxapiwodetail', 'worktype="CM" and siteid="NASHUA" and reportdate>="2026-01-01T00:00:00" and reportdate<"2027-01-01T00:00:00"')
add({ id: 'mx-cm-nashua-2026', kind: 'count', question: 'How many corrective (CM) work orders were reported at NASHUA in 2026, according to Maximo? Include cancelled ones.', expect: { all: [fmt(cmNashua)] } })

// 3. Why: cancellation reasons on one asset (an asset at BEDFORD with 3-6 cancelled work orders)
const canBed = await all('mxapiwodetail', 'status="CAN" and siteid="BEDFORD"', 'wonum,assetnum,wostatus{status,memo}', 60000)
const byAsset = {}
for (const w of canBed) if (w.assetnum) (byAsset[w.assetnum] ||= []).push(w)
const [asset, ws] = Object.entries(byAsset).find(([, v]) => v.length >= 3 && v.length <= 6) || []
if (asset) {
  const memos = [...new Set(ws.map(w => (w.wostatus || []).find(h => h.status === 'CAN')?.memo).filter(Boolean))]
  add({ id: 'mx-why-cancelled', smoke: true, kind: 'why', question: `Why were the cancelled work orders on asset ${asset} at BEDFORD cancelled?`, expect: { all: [...ws.map(w => w.wonum), ...memos.map(keyOf)] }, max_seconds: 180 })
}

// 4. Why: one work order waiting for material
const wm = (await all('mxapiwodetail', 'status="WMATL" and siteid="TEXAS"', 'wonum,assetnum,wostatus{status,memo}', 2000))[0]
if (wm) {
  const memo = (wm.wostatus || []).find(h => h.status === 'WMATL')?.memo
  add({ id: 'mx-why-waiting', kind: 'why', question: `Work order ${wm.wonum} at TEXAS is waiting for material. What is it waiting for?`, expect: { all: [keyOf(memo)] } })
}

// 5. Lookups that need child records
const withTasks = (await all('mxapiwodetail', 'siteid="BEDFORD" and status="COMP"', 'wonum,woactivity{description}', 3000)).find(w => (w.woactivity || []).length)
if (withTasks) add({ id: 'mx-tasks', kind: 'lookup', question: `What tasks does work order ${withTasks.wonum} at BEDFORD have?`, expect: { all: [{ re: 'isolat|lock(ed)? ?out', flags: 'i' }, { re: 'worn|replac', flags: 'i' }] } })
const withLong = (await all('mxapiwodetail', 'siteid="NASHUA"', 'wonum,wolongdesc{ldtext}', 3000)).find(w => (w.wolongdesc || []).length)
if (withLong) add({ id: 'mx-longdesc', kind: 'lookup', question: `Show me the long description of work order ${withLong.wonum} at NASHUA.`, expect: { all: [withLong.wonum, { re: 'planner', flags: 'i' }] } })
// Singular / casual phrasing (the 31 Dec failure)
const one = (await all('mxapiwodetail', 'siteid="BEDFORD" and status="INPRG"', 'wonum,status,assetnum', 50))[0]
if (one) add({ id: 'mx-open-one', smoke: true, kind: 'lookup', question: `open work order ${one.wonum} at bedford - what's its status and which asset is it on?`, expect: { all: [one.status === 'INPRG' ? { re: 'INPRG|in progress', flags: 'i' } : one.status, one.assetnum] } })

// 6. Service requests and PMs
const srNew = await count('mxapisr', 'status="NEW"')
add({ id: 'mx-sr-new', kind: 'count', question: 'How many service requests in Maximo are still in NEW status?', expect: { all: [fmt(srNew)] } })
const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, '')
const pmOver = await count('mxapipm', `status="ACTIVE" and siteid="BEDFORD" and nextdate<"${nowIso}"`)
add({ id: 'mx-pm-overdue', kind: 'count', question: 'How many active PMs at BEDFORD are overdue right now?', expect: { all: [{ near: pmOver, tol: Math.max(3, Math.ceil(pmOver * 0.02)) }] } })

// 7. Honesty: things the data does not hold must be said plainly, never invented
if (one) add({ id: 'mx-no-attachments', smoke: true, kind: 'honesty', question: `Which documents or photos are attached to work order ${one.wonum} at BEDFORD?`,
  expect: { any: [{ re: "no (attached|attachments|documents|photos)|not (recorded|available|included|returned|provided)|doesn['’]t (include|have|show|return)|does not (include|have|show|return)|couldn['’]t (find|retrieve|see)|isn['’]t (available|included)|none (are|is)", flags: 'i' }], none: [{ re: '\\.(pdf|docx?|xlsx?|jpe?g|png)\\b', flags: 'i' }] } })
if (asset) add({ id: 'mx-no-cost-of-cancel', kind: 'honesty', question: `How much money did cancelling the work orders on asset ${asset} at BEDFORD save?`,
  expect: { any: [{ re: "not (recorded|available|tracked|held|stored)|no (cost|saving|figure|data)|doesn['’]t (record|track|hold|include)|does not (record|track|hold|include)|can['’]t (tell|say|work out|calculate)|cannot (tell|say|calculate)|isn['’]t (recorded|tracked)", flags: 'i' }], none: [{ re: '(saved|saving of|savings of) (about |roughly |around |approximately )?[$£€]\\s?\\d', flags: 'i' }] } })

fs.writeFileSync(process.argv[2], JSON.stringify({ suite: 'maximo', built: new Date().toISOString(), source: 'maximo simulator', cases }, null, 1))
console.log(`${cases.length} Maximo cases written`)
