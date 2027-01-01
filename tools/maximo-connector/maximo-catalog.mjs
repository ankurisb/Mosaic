// Which Maximo object structures Mosaic may read, discovered from the server itself.
//
// A real MAS 9 Manage (IBM trial, 31 Dec 2026) offers 401 object structures through /api/apimeta; a fixed list of
// 22 left purchasing, labour, safety, service desk, finance, inspections and asset health out of reach. Now:
//   every object structure the server lists whose name starts with "mxapi" may be read,
//   except security, administration and integration plumbing (DENY), which is refused even if a site adds it,
//   and people data (PEOPLE) only while the connection allows it (MAXIMO_ALLOW_PEOPLE, on by default), with
//   personal contact fields removed from every row (PERSONAL_FIELD).
// Each readable object structure is placed in a business area for the overview and the coverage check.

// Security, accounts, keys, administration, integration and UI configuration: never read.
export const DENY = new RegExp([
  'user', 'apikey', 'apitoken', 'oauth', 'maxgroup', 'grouplist', '^mxapigroup$', 'security', 'esig', 'password',
  'sysprop', 'maxprop', 'maxvars', 'loginid', 'autoscript', 'script', 'crontask', 'endpoint', 'extsystem', 'iface',
  'intobject', 'msghub', 'msgreproc', 'msgtrack', 'osevent', 'launch', 'license', 'maxsession', 'admin', 'objectauth',
  'resourceauth', 'collectauth', 'datarestriction', 'appprop', 'oslc', 'jsonmapping', 'jsonresnp', 'wsregistry',
  'bookmark', 'statemanager', 'viewmanager', 'mobpropgroup', 'masapi', 'masgroup', 'peruser', 'dataprofile',
  'fileimport', 'maxapp', 'maxobject', '^mxapiobject$', 'aidomainrule', 'maxai', 'authci', 'workscapelayout', 'wpeditsetting',
  'label$', 'query', 'notification', 'message$', 'mapmanager', 'srguest', 'apmobjectattr', 'analyticdataset', 'allproducts',
].join('|'), 'i')

// People and their work records: names, crafts, labour codes, crews, shifts, person groups, qualifications.
export const PEOPLE = /person|^mxapilabor|craft|amcrew|crew|shift|pergroup|qualif/i
// Fields removed from every row of a people object (and from person-like children elsewhere).
export const PERSONAL_FIELD = /phone|email|sms|pcard|procurementcard|cardnum|cardverification|bankaccount|banknum|hiredate|terminationdate|lastevaldate|nextevaldate|vip|address|city|postalcode|zip|county|stateprovince|birth|ssn|social|wage|salary|payrate|^pay|homephone|personal|emergency|driverlicense|licensenum|pager|imaddress|^im|wfmailelection|sendersysid|regioncode|country$/i

const AREA_RULES = [
  ['purchasing', /^mxapi(po|pr|receipt|rcvrotitm|invoice|vendor|vendormstr|contract|commodity|servitem|cntbook|invvendor|billtoshipto|shipment)/],
  ['labour', /^mxapi(labor|craft|person|amcrew|shift|persongroup|pergroup|laborcraftrate|assignment|wmassignment)/],
  ['safety', /^mxapi(hazard|precaution|lockout|tagout|wpermit|safety)/],
  ['servicedesk', /^mxapi(sr|incident|problem|solution|tkclass|tktemplate|tksrvad|srvad|srwatch)/],
  ['inventory', /^mxapi(inventory|invbal|item|invissue|invres|invuse|invpicklist|storeloc|toolinv|toolitem|itemcondition|conversion|measureunit)/],
  ['work', /^mxapi(wodetail|wo$|woactivity|worklog|wohier|workqueue|worktype|woassettype|workview|workzone|wfassignment|wosrvad|wosdataset)/],
  ['plans', /^mxapi(pm|jobplan|proj|skd|routes|ctemplate)/],
  ['assets', /^mxapi(asset|operloc|location|locsys|locancestor|component|rotatingasset|lbsloc|linearref)/],
  ['condition', /^mxapi(meter|measure|locationmeter|insp|condm)/],
  ['failure', /^mxapi(failure)/],
  ['health', /^mxapi(ah|aio|apm|scoring|insight|assetrrplan|locrrplan)/],
  ['finance', /^mxapi(gl|coa|expgroup|budget)/],
  ['documents', /^mxapi(doc|appdoctype)/],
  ['kpi', /^mxapi(kpi|history2)/],
  ['reference', /^mxapi(site|organization|domain|synonymdomain|alndomain|numericdomain|tabledomain|classstructure|classification|sets|weather|address|seraddress|calendar)/],
]
export const AREA_LABEL = {
  work: 'Work orders and work logs', assets: 'Assets and locations', plans: 'PMs, job plans, projects and schedules',
  servicedesk: 'Service desk (requests, incidents, problems)', inventory: 'Inventory, items, storerooms and tools',
  purchasing: 'Purchasing (requisitions, orders, receipts, invoices, vendors, contracts)', labour: 'Labour, crafts, people, crews and shifts',
  safety: 'Safety (hazards, precautions)', finance: 'Finance (GL accounts and transactions)', condition: 'Meters, readings, condition monitoring and inspections',
  failure: 'Failure codes (problem, cause, remedy)', health: 'Asset health, predicted risk, criticality and end-of-life scores (Health and Predict)', documents: 'Attachments and documents', kpi: 'KPIs',
  reference: 'Sites, organisations, domains and classifications', other: 'Other',
}
// Custom object structures (a customer's own, any name) are placed by the Maximo application that secures them
// (apimeta's authApp), e.g. a pump checklist secured by WOTRACK is work, one secured by PERSON is people data.
const APP_RULES = [
  ['purchasing', /^(po|pr|receipts?|invoice|companies|company|contract|purchcont|labcont|warranty|rfq|mastpc|leasecont)/],
  ['labour', /^(labor|person|craft|crew|amcrew|shift|qual|pergroup|persongr|labrep)/],
  ['safety', /^(hazard|precaut|lockout|tagout|safety|permit|wpermit)/],
  ['servicedesk', /^(sr|incident|problem|creatsr|solution|tkclass|ticket)/],
  ['inventory', /^(inventor|item|storeloc|invissue|invuse|invbal|tool|condcode|conditem)/],
  ['work', /^(wotrack|quickrep|woactivity|assignmgr|worklog|wo)/],
  ['plans', /^(pm|jobplan|route|sched|skd|proj|graph)/],
  ['assets', /^(asset|location|operloc|locs|lbs|linear|comp)/],
  ['condition', /^(meter|condmon|measure|insp)/],
  ['failure', /^(failure)/],
  ['health', /^(health|predict|apm|aio|ah)/],
  ['finance', /^(chartofa|gl|coa|budget|finan)/],
  ['documents', /^(doc)/],
  ['kpi', /^(kpi)/],
]
const PEOPLE_APP = /^(person|labor|craft|crew|amcrew|shift|qual|pergroup|persongr)/i
// IBM's own non-API object structures (integration, reporting, mobile, Health loaders): readable, but left out
// of list_objects by default because each duplicates an mxapi one.
export const kindOf = os => { const n = String(os || '').toLowerCase(); return /^mxapi/.test(n) ? 'api' : /^(mx|rep_|mh|tamit|apptio|aheam|oslc)/.test(n) ? 'integration' : 'custom' }

export const areaOf = (os, app) => {
  const n = String(os || '').toLowerCase()
  const byName = AREA_RULES.find(([, re]) => re.test(n))
  if (byName) return byName[0]
  const a = String(app || '').toLowerCase().replace(/^mxapi/, '')
  if (a) { const byApp = APP_RULES.find(([, re]) => re.test(a)); if (byApp) return byApp[0] }
  return 'other'
}

export function readable(os, { allowPeople = true, app = '' } = {}) {
  const n = String(os || '').toLowerCase(), a = String(app || '').toLowerCase()
  if (!/^[a-z0-9_]{2,40}$/.test(n) || DENY.test(n) || (a && DENY.test(a))) return false
  if (!allowPeople && (PEOPLE.test(n) || PEOPLE_APP.test(a))) return false
  return true
}
export const isPeople = (os, app = '') => PEOPLE.test(String(os || '')) || PEOPLE_APP.test(String(app || ''))

// Remove personal contact fields from a row (and person-like child rows).
export function stripPersonal(row) {
  if (!row || typeof row !== 'object') return row
  if (Array.isArray(row)) return row.map(stripPersonal)
  const o = {}
  for (const [k, v] of Object.entries(row)) {
    if (PERSONAL_FIELD.test(k)) continue
    o[k] = v && typeof v === 'object' ? stripPersonal(v) : v
  }
  return o
}

// The server's list of object structures (GET apimeta): names only. Older Maximo without apimeta → null.
export async function discover(get) {
  let j
  try { j = await get('apimeta', { lean: 1 }) } catch { return null }
  const list = Array.isArray(j) ? j : Array.isArray(j?.member) ? j.member : null
  if (!list) return null
  return [...new Set(list.map(x => String(x?.osName || x?.name || '').toLowerCase()).filter(Boolean))].sort()
}
// The same list with each object structure's securing application (authApp), for custom types.
export async function discoverDetailed(get) {
  let j
  try { j = await get('apimeta', { lean: 1 }) } catch { return null }
  const list = Array.isArray(j) ? j : Array.isArray(j?.member) ? j.member : null
  if (!list) return null
  const seen = new Map()
  for (const x of list) { const name = String(x?.osName || x?.name || '').toLowerCase(); if (name && !seen.has(name)) seen.set(name, String(x?.authApp || '').toLowerCase()) }
  return [...seen].sort((a, b) => a[0].localeCompare(b[0])).map(([name, app]) => ({ name, app }))
}

// Field definitions of one object structure (GET jsonschemas/<os>): name, type, label, length, list of values,
// and child object lists. No data. People objects lose their personal contact fields here too.
export async function describe(get, os, { allowPeople = true, app = '' } = {}) {
  const j = await get(`jsonschemas/${os}`, { 'oslc.select': '*' })
  const people = isPeople(os, app)
  const fields = [], children = []
  for (const [k, v] of Object.entries(j?.properties || {})) {
    if (k.startsWith('_') || k === 'href' || k === 'localref') continue
    if ((people || !allowPeople) && PERSONAL_FIELD.test(k)) continue
    if (v?.type === 'array' || v?.items) {
      const sub = Object.keys(v.items?.properties || v.properties || {}).filter(x => !x.startsWith('_') && x !== 'href' && x !== 'localref' && !PERSONAL_FIELD.test(x))
      children.push({ name: k, title: v.title || undefined, fields: sub.slice(0, 80) })
      continue
    }
    fields.push(Object.fromEntries(Object.entries({ name: k, type: v?.type, title: v?.title, length: v?.maxLength, has_value_list: v?.hasList || undefined, description: v?.remarks ? String(v.remarks).slice(0, 160) : undefined }).filter(([, x]) => x != null)))
  }
  return { object_structure: os, area: areaOf(os, app), kind: kindOf(os), ...(app ? { secured_by_application: app.toUpperCase() } : {}), title: j?.title || undefined, field_count: fields.length, fields, children }
}
