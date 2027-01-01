// Business areas beyond the maintenance core for the Maximo simulator: purchasing, labour, safety, service desk
// (incidents, problems), asset status history (downtime), meter readings, inspections, GL transactions, asset
// health and predict scores, KPIs, documents, material issues, assignments and work logs.
//
// Field names are the real ones of IBM MAS 9 Manage object structures (read from /api/jsonschemas on the IBM trial,
// 31 Dec 2026). Values are derived from the record index only (no random numbers), so adding these areas leaves
// every existing simulator record and test result unchanged. Personal contact details, card and bank numbers are
// present on purpose: the connector must never pass them on.

const iso = t => new Date(t).toISOString().replace('.000Z', '+00:00')
const DAY = 864e5
const at = (arr, i) => arr[((i % arr.length) + arr.length) % arr.length]

export function addAreas(D) {
  const now = D.now
  const W = D.mxapiwodetail, A = D.mxapiasset
  const SITES = ['BEDFORD', 'NASHUA', 'TEXAS']
  const ORG = 'EAGLENA'

  // --- people and labour -----------------------------------------------------------------------------------
  const CRAFTS = [['MECH', 'Mechanic', 42], ['ELEC', 'Electrician', 46], ['INST', 'Instrument technician', 48], ['PIPE', 'Pipefitter', 44], ['HVAC', 'HVAC technician', 45]]
  const FIRST = ['Asha', 'Ben', 'Carla', 'Dev', 'Elena', 'Femi', 'Grace', 'Hiro', 'Ines', 'Jon', 'Kavya', 'Liam', 'Maya', 'Nikhil', 'Olga', 'Priya', 'Quinn', 'Ravi', 'Sara', 'Tom']
  const LAST = ['Patel', 'Smith', 'Garcia', 'Nair', 'Okafor', 'Kim', 'Rossi', 'Tanaka', 'Silva', 'Brown']
  const P = [], LAB = []
  for (let i = 0; i < 60; i++) {
    const personid = `T${String(100 + i)}`
    const [craft] = at(CRAFTS, i)
    const site = at(SITES, i)
    P.push({ personid, personuid: 9000 + i, displayname: `${at(FIRST, i)} ${at(LAST, Math.floor(i / 3))}`, firstname: at(FIRST, i), lastname: at(LAST, Math.floor(i / 3)),
      title: `${at(CRAFTS, i)[1]}`, department: i % 2 ? 'MAINTENANCE' : 'FACILITIES', supervisor: `T${100 + (i - (i % 10))}`, status: i % 23 === 22 ? 'INACTIVE' : 'ACTIVE',
      locationsite: site, locationorg: ORG, employeetype: 'FULLTIME', jobcode: craft,
      // personal data the connector must never pass on
      primaryemail: `${at(FIRST, i).toLowerCase()}.${i}@example.com`, primaryphone: `+1 555 01${String(i).padStart(2, '0')}`, birthdate: iso(Date.parse('1980-01-01') + i * 120 * DAY),
      addressline1: `${i} Mill Road`, city: 'Bedford', postalcode: `0173${i % 10}`, pcardnum: `4111 1111 1111 ${String(1000 + i)}`, hiredate: iso(now - (400 + i * 30) * DAY),
      phone: [{ phonenum: `+1 555 02${String(i).padStart(2, '0')}`, type: 'WORK', isprimary: true }], email: [{ emailaddress: `p${i}@example.com`, type: 'WORK', isprimary: true }] })
    LAB.push({ laborcode: personid, laborid: 7000 + i, personid, orgid: ORG, status: i % 23 === 22 ? 'INACTIVE' : 'ACTIVE', type: 'EMPLOYEE', worksite: site, worklocation: null,
      crewid: i % 4 === 0 ? `CREW${1 + (i % 3)}` : null, shift: at(['DAY', 'NIGHT', 'DAY', 'SWING'], i), reportedhrs: 0, ytdothrs: (i * 7) % 90, availability: 100,
      laborcraftrate: [{ craft, skilllevel: at(['FIRSTCLASS', 'SECONDCLASS', 'APPRENTICE'], i), rate: at(CRAFTS, i)[2] + (i % 3) * 2, defaultcraft: true, vendor: null, contractnum: null }] })
  }
  const CR = CRAFTS.map(([craft, description, standardrate], i) => ({ craft, craftid: 500 + i, description, orgid: ORG, standardrate, iscrew: false,
    craftskill: [{ skilllevel: 'FIRSTCLASS', standardrate: standardrate + 4, description: 'First class' }, { skilllevel: 'APPRENTICE', standardrate: standardrate - 10, description: 'Apprentice' }] }))
  const CREW = [1, 2, 3].map(n => ({ amcrew: `CREW${n}`, amcrewid: 300 + n, description: `${['Day', 'Night', 'Shutdown'][n - 1]} crew`, amcrewtype: 'MAINT', orgid: ORG, status: 'ACTIVE', worksite: at(SITES, n),
    amcrewlabor: LAB.filter(l => l.crewid === `CREW${n}`).map(l => ({ laborcode: l.laborcode, craft: l.laborcraftrate[0].craft, position: 'MEMBER', effectivedate: iso(now - 400 * DAY) })) }))
  // Actual hours (LABTRANS on the work order): the people who did completed work, by craft, with real field names.
  W.forEach((w, i) => {
    if (!Array.isArray(w.labtrans) || !w.labtrans.length) return
    const l = at(LAB, i * 7), l2 = at(LAB, i * 7 + 3)
    const start = Date.parse(w.labtrans[0].startdate) || Date.parse(w.reportdate)
    const h1 = 1 + (i % 8) * 0.5
    w.labtrans = [{ labtransid: 800000 + i * 2, laborcode: l.laborcode, craft: l.laborcraftrate[0].craft, skilllevel: l.laborcraftrate[0].skilllevel, regularhrs: h1, premiumpayhours: i % 10 === 0 ? 1 : 0, startdate: iso(start), finishdate: iso(start + h1 * 3.6e6), transtype: 'WORK', linecost: h1 * l.laborcraftrate[0].rate, payrate: l.laborcraftrate[0].rate }]
    if (i % 4 === 0) w.labtrans.push({ labtransid: 800000 + i * 2 + 1, laborcode: l2.laborcode, craft: l2.laborcraftrate[0].craft, skilllevel: l2.laborcraftrate[0].skilllevel, regularhrs: 1, premiumpayhours: 0, startdate: iso(start), finishdate: iso(start + 3.6e6), transtype: 'WORK', linecost: l2.laborcraftrate[0].rate, payrate: l2.laborcraftrate[0].rate })
  })
  // Hours booked: assignments on recent completed work orders (index-based share)
  const done = W.filter(w => ['COMP', 'CLOSE'].includes(w.status) && Date.parse(w.reportdate) > now - 120 * DAY)
  const ASG = done.filter((_, i) => i % 9 === 0).slice(0, 4000).map((w, i) => {
    const l = at(LAB, i * 7)
    const start = Date.parse(w.actstart || w.reportdate) || now - 30 * DAY
    const hrs = 1 + (i % 8) * 0.5
    return { assignmentid: 50000 + i, wonum: w.wonum, siteid: w.siteid, orgid: ORG, laborcode: l.laborcode, craft: l.laborcraftrate[0].craft, skilllevel: l.laborcraftrate[0].skilllevel,
      laborhrs: hrs, scheduledate: iso(start), startdate: iso(start), finishdate: iso(start + hrs * 3.6e6), status: 'COMPLETE', actualstartdate: iso(start), actualenddate: iso(start + hrs * 3.6e6) }
  })

  // --- purchasing --------------------------------------------------------------------------------------------
  const VENDORS = [['ACME', 'Acme Industrial Supply'], ['GRUNDFOS', 'Grundfos Pumps'], ['ABB', 'ABB Motion'], ['SIEMENS', 'Siemens Industry'], ['FASTENAL', 'Fastenal'], ['GRAINGER', 'W.W. Grainger'], ['SKF', 'SKF Bearings'], ['PARKER', 'Parker Hannifin']]
  const V = VENDORS.map(([company, name], i) => ({ company, companiesid: 800 + i, name, type: 'V', orgid: ORG, currencycode: 'USD', paymentterms: at(['NET30', 'NET45', 'NET60'], i), disabled: false,
    address1: `${i + 1} Industrial Park`, phone: `+1 555 03${i}0`, bankaccount: `00123456${i}`, banknum: `0210000${i}`,
    compcontact: [{ contact: `Rep ${i}`, position: 'Account manager', voicephone: `+1 555 04${i}0`, email: `rep${i}@vendor.example`, procurementcardnum: `5500 0000 0000 ${1000 + i}` }] }))
  const ITEMS = (D.mxapiinventory || []).slice(0, 400)
  const PRS = [], POS = [], RCV = [], INV = []
  const PR_STATUS = ['WAPPR', 'APPR', 'APPR', 'APPR', 'CAN', 'CLOSE'], PO_STATUS = ['WAPPR', 'APPR', 'APPR', 'INPRG', 'CLOSE', 'CLOSE', 'CAN']
  for (let i = 0; i < 900; i++) {
    const site = at(SITES, i), v = at(V, i * 3), issued = now - ((i * 37) % 400) * DAY
    const it = at(ITEMS, i * 11) || { itemnum: `ITM-${100 + (i % 37)}`, description: 'Spare part' }
    const qty = 1 + (i % 6), unit = 20 + (i * 13) % 480
    const prnum = String(3000 + i), ponum = String(6000 + i)
    const wo = at(W, i * 257)
    const prStatus = at(PR_STATUS, i)
    PRS.push({ prnum, prid: 40000 + i, description: `${it.description || 'Spares'} for ${wo.wonum}`, siteid: site, orgid: ORG, status: prStatus, statusdate: iso(issued + DAY),
      issuedate: iso(issued), requireddate: iso(issued + (10 + i % 20) * DAY), requestedby: at(P, i).personid, vendor: v.company, currencycode: 'USD', totalcost: qty * unit, priority: 1 + (i % 3),
      prline: [{ prlinenum: 1, itemnum: it.itemnum, description: it.description || 'Spare part', orderqty: qty, unitcost: unit, linecost: qty * unit, refwo: wo.wonum, ponum: prStatus === 'APPR' && i % 3 !== 2 ? ponum : null }] })
    if (prStatus !== 'APPR' || i % 3 === 2) continue
    const ordered = issued + 2 * DAY, due = ordered + (7 + (i % 25)) * DAY
    const st = at(PO_STATUS, i)
    const receivedQty = st === 'CLOSE' ? qty : st === 'INPRG' ? Math.max(0, qty - 1 - (i % 2)) : 0
    const late = st !== 'CLOSE' && st !== 'CAN' && due < now
    POS.push({ ponum, poid: 60000 + i, revisionnum: 0, description: `${it.description || 'Spares'} for ${wo.wonum}`, siteid: site, orgid: ORG, status: st, statusdate: iso(ordered + DAY),
      orderdate: iso(ordered), requireddate: iso(due), vendeliverydate: iso(due + (i % 4 === 0 ? 5 * DAY : 0)), followupdate: late ? iso(due + 3 * DAY) : null, vendor: v.company, currencycode: 'USD',
      totalcost: qty * unit, potype: 'STD', purchaseagent: at(P, i + 5).personid, receipts: receivedQty >= qty ? 'COMPLETE' : receivedQty ? 'PARTIAL' : 'NONE', shipto: site, priority: 1 + (i % 3),
      poline: [{ polinenum: 1, itemnum: it.itemnum, description: it.description || 'Spare part', orderqty: qty, unitcost: unit, linecost: qty * unit, prnum, prlinenum: 1, refwo: wo.wonum, receiptscomplete: receivedQty >= qty, storeloc: `${site}-STORE` }] })
    if (receivedQty) RCV.push({ matrectransid: 90000 + i, ponum, polinenum: 1, itemnum: it.itemnum, description: it.description || 'Spare part', receiptquantity: receivedQty, quantity: receivedQty, unitcost: unit,
      linecost: receivedQty * unit, actualdate: iso(Math.min(due + (i % 7 - 2) * DAY, now)), transdate: iso(Math.min(due + (i % 7 - 2) * DAY, now)), siteid: site, orgid: ORG, issuetype: 'RECEIPT', status: 'COMP', tostoreloc: `${site}-STORE`, refwo: wo.wonum, inspected: false })
    if (st === 'CLOSE' && i % 4 === 1) INV.push({ invoicenum: `INV-${8000 + i}`, invoiceid: 80000 + i, vendorinvoicenum: `${v.company}-${1000 + i}`, ponum, vendor: v.company, siteid: site, orgid: ORG,
      invoicedate: iso(Math.min(due + 5 * DAY, now)), duedate: iso(Math.min(due + 35 * DAY, now + 30 * DAY)), status: at(['APPR', 'PAID', 'PAID', 'ENTERED'], i), totalcost: qty * unit, currencycode: 'USD', paid: i % 4 ? qty * unit : 0,
      bankaccount: v.bankaccount, checknum: `CHK${i}`, invoiceline: [{ invoicelinenum: 1, ponum, polinenum: 1, itemnum: it.itemnum, invoiceqty: qty, unitcost: unit, linecost: qty * unit }] })
  }
  const CONTRACTS = V.slice(0, 6).map((v, i) => ({ contractnum: `C-${2024 + (i % 3)}-${10 + i}`, contractid: 700 + i, description: `${['Service', 'Supply', 'Calibration', 'Lease', 'Warranty', 'Blanket'][i]} agreement with ${v.name}`,
    contracttype: ['SERVICE', 'PURCHASE', 'SERVICE', 'LEASE', 'WARRANTY', 'BLANKET'][i], vendor: v.company, orgid: ORG, status: i === 5 ? 'EXPIRED' : 'APPR', startdate: iso(now - (300 + i * 40) * DAY),
    enddate: iso(now + (i === 5 ? -20 : 30 + i * 60) * DAY), renewaldate: iso(now + (i === 5 ? -50 : i * 45) * DAY), totalcost: 50000 + i * 12500, revisionnum: 0, currencycode: 'USD' }))

  // --- safety ---------------------------------------------------------------------------------------------------
  const HZ = [['ELEC-HV', 'High voltage', 'ELECTRICAL'], ['LOTO', 'Stored energy, lock out before work', 'ENERGY'], ['CONF-SP', 'Confined space entry', 'CONFINED'], ['HOT-WORK', 'Hot work, fire risk', 'FIRE'],
    ['CHEM-AC', 'Corrosive chemical', 'CHEMICAL'], ['WORK-HT', 'Working at height', 'FALL'], ['NOISE', 'Noise above 85 dB', 'NOISE'], ['PRESS', 'Pressurised system', 'PRESSURE']]
  const H = HZ.map(([hazardid, description, hazardtype], i) => ({ hazardid, hazarduid: 600 + i, description, hazardtype, orgid: ORG, precautionenabled: true, tagoutenabled: hazardid === 'LOTO' || hazardid === 'ELEC-HV', hazmatenabled: hazardtype === 'CHEMICAL',
    healthrating: hazardtype === 'CHEMICAL' ? 3 : 0, flammabilityrating: hazardid === 'HOT-WORK' ? 3 : 0, reactivityrating: 0, contactrating: hazardtype === 'CHEMICAL' ? 2 : 0, msdsnum: hazardtype === 'CHEMICAL' ? 'MSDS-0042' : null,
    precaution: [{ precautionid: `${hazardid}-P1`, description: ['Wear rated PPE', 'Isolate, lock and tag every energy source', 'Gas test and attendant at entry', 'Hot work permit and fire watch', 'Face shield and acid gloves', 'Harness and anchor point', 'Ear defenders', 'Depressurise and verify zero'][i] }] }))
  // Hazards on work: a share of work orders carry hazards (as a child list, as MXAPIWODETAIL's wosafetylink does)
  W.forEach((w, i) => { if (i % 13 === 0) w.wosafetylink = [{ wosafetylinkid: 700000 + i, hazardid: at(HZ, i)[0], assetnum: w.assetnum, location: w.location, tagoutid: ['LOTO', 'ELEC-HV'].includes(at(HZ, i)[0]) ? `TAG-${w.wonum}` : null, applyseq: 1, removeseq: 1, orgid: ORG }] })

  // --- service desk beyond requests ---------------------------------------------------------------------------
  const INC = [], PRB = []
  for (let i = 0; i < 180; i++) {
    const a = at(A, i * 97), rep = now - ((i * 17) % 365) * DAY
    INC.push({ ticketid: String(2000 + i), ticketuid: 120000 + i, class: 'INCIDENT', description: `${at(['Leak', 'Trip', 'Smoke', 'Alarm', 'Outage', 'Spill'], i)} at ${a.description}`, status: at(['NEW', 'QUEUED', 'INPROG', 'RESOLVED', 'CLOSED', 'CLOSED'], i),
      reportdate: iso(rep), statusdate: iso(rep + (i % 5) * DAY), assetnum: a.assetnum, assetsiteid: a.siteid, siteid: a.siteid, orgid: ORG, internalpriority: 1 + (i % 4), impact: 1 + (i % 3), urgency: 1 + (i % 3),
      reportedby: at(P, i).personid, reportedemail: `reporter${i}@example.com`, reportedphone: `+1 555 05${i % 10}0`, affectedperson: at(P, i + 1).personid, affectedemail: `aff${i}@example.com`, ownergroup: 'MAINT', owner: at(P, i + 2).personid,
      problemcode: i % 6 === 0 ? 'RECURRING' : null, actualfinish: i % 6 >= 3 ? iso(rep + (1 + i % 4) * DAY) : null })
    if (i % 15 === 0) PRB.push({ ticketid: String(5000 + i / 15), ticketuid: 130000 + i, class: 'PROBLEM', description: `Repeated ${at(['leaks', 'trips', 'alarms'], i)} on ${a.description}`, status: at(['NEW', 'INPROG', 'RESOLVED'], i / 15),
      reportdate: iso(rep), assetnum: a.assetnum, siteid: a.siteid, orgid: ORG, isknownerror: i % 30 === 0, internalpriority: 2, origrecordid: String(2000 + i), origrecordclass: 'INCIDENT', owner: at(P, i + 3).personid })
  }
  const SOL = [{ solution: 'SOL-1', description: 'Replace mechanical seal and realign pump', status: 'ACTIVE' }, { solution: 'SOL-2', description: 'Reset drive and check motor insulation', status: 'ACTIVE' }]

  // --- asset status history (downtime) ------------------------------------------------------------------------
  const AST = []
  W.forEach((w, i) => {
    if (!['CM', 'EM'].includes(w.worktype) || !w.actstart || !w.actfinish || i % 3 !== 0 || AST.length >= 30000) return
    const down = Date.parse(w.actstart), up = Date.parse(w.actfinish)
    if (!(up > down)) return
    const code = at(['BREAKDOWN', 'BREAKDOWN', 'WAITPARTS', 'REPAIR'], i)
    AST.push({ assetstatusid: 200000 + AST.length, assetnum: w.assetnum, siteid: w.siteid, orgid: ORG, location: w.location, isrunning: false, changedate: iso(down), code, wonum: w.wonum, operational: false })
    AST.push({ assetstatusid: 200000 + AST.length, assetnum: w.assetnum, siteid: w.siteid, orgid: ORG, location: w.location, isrunning: true, changedate: iso(up), code: null, wonum: w.wonum, downtime: Math.round((up - down) / 3.6e4) / 100, operational: true })
  })

  // --- meter readings and inspections ------------------------------------------------------------------------
  const MD = [], IR = []
  for (let i = 0; i < 6000; i++) {
    const a = at(A, i * 3), m = at(['RUNHOURS', 'TEMP', 'VIBRATION', 'PRESSURE'], i)
    const base = m === 'RUNHOURS' ? 1000 + (i % 800) * 10 : m === 'TEMP' ? 55 + (i % 30) : m === 'VIBRATION' ? 2 + (i % 50) / 10 : 6 + (i % 20) / 10
    MD.push({ measurementid: 300000 + i, assetnum: a.assetnum, siteid: a.siteid, orgid: ORG, metername: m, measurementvalue: base, measuredate: iso(now - (i % 180) * DAY), inspector: at(P, i).personid, isdelta: false, observation: m === 'VIBRATION' && base > 6 ? 'HIGH' : null })
  }
  for (let i = 0; i < 400; i++) {
    const a = at(A, i * 41), status = at(['COMPLETED', 'COMPLETED', 'COMPLETED', 'INPROG', 'PENDING'], i)
    IR.push({ resultnum: String(1000 + i), inspectionresultid: 400000 + i, inspformnum: at(['DAILY-PUMP', 'WEEKLY-SAFETY', 'MONTHLY-HVAC'], i), asset: a.assetnum, siteid: a.siteid, orgid: ORG, status, createdate: iso(now - (i % 120) * DAY), duedate: iso(now - (i % 120) * DAY + DAY), createdby: at(P, i).personid,
      inspfieldresult: [{ inspquestionnum: 'Q1', txtresponse: i % 11 === 0 ? 'FAIL' : 'PASS', actionrequired: i % 11 === 0 }, { inspquestionnum: 'Q2', numresponse: 40 + (i % 30) }],
      inspresultstatus: [{ status, changedate: iso(now - (i % 120) * DAY), memo: i % 11 === 0 ? 'Guard damaged, work order raised' : null }] })
  }

  // --- finance, health, KPIs, documents, issues, work logs -------------------------------------------------
  const GL = []
  done.slice(0, 6000).forEach((w, i) => {
    const lab = 40 + (i % 9) * 15, mat = (i % 4 === 0) ? 25 * (1 + (i % 9)) : 0
    GL.push({ transtype: 'LABOR', refwo: w.wonum, wonum: w.wonum, siteid: w.siteid, orgid: ORG, linecost: lab, gldebitacct: `6000-${w.siteid.slice(0, 3)}-MAINT`, glcreditacct: '2100-PAYROLL', transdate: iso(Date.parse(w.actfinish || w.reportdate)), financialperiod: (w.actfinish || w.reportdate).slice(0, 7), laborcode: at(LAB, i).laborcode, assetnum: w.assetnum })
    if (mat) GL.push({ transtype: 'ISSUE', refwo: w.wonum, wonum: w.wonum, siteid: w.siteid, orgid: ORG, linecost: mat, gldebitacct: `6100-${w.siteid.slice(0, 3)}-PARTS`, glcreditacct: '1400-INVENTORY', transdate: iso(Date.parse(w.actfinish || w.reportdate)), financialperiod: (w.actfinish || w.reportdate).slice(0, 7), itemnum: `ITM-${100 + (i % 37)}`, assetnum: w.assetnum })
  })
  const ISS = GL.filter(g => g.transtype === 'ISSUE').map((g, i) => ({ matusetransid: 500000 + i, itemnum: g.itemnum, description: 'Spare part', quantity: -1, linecost: g.linecost, unitcost: g.linecost, refwo: g.wonum, wonum: g.wonum, assetnum: g.assetnum, siteid: g.siteid, orgid: ORG, storeloc: `${g.siteid}-STORE`, issuetype: 'ISSUE', transdate: g.transdate, actualdate: g.transdate }))
  const AHH = [], SCORE = []
  A.slice(0, 1500).forEach((a, i) => {
    const health = Math.max(5, 95 - (i * 7) % 90)
    for (let k = 0; k < 6; k++) AHH.push({ ahhistoryid: 600000 + i * 6 + k, assetnum: a.assetnum, siteid: a.siteid, orgid: ORG, objectname: 'ASSET', methodname: 'HEALTH', attributename: 'HEALTHSCORE', value: Math.max(0, health - k * (i % 3)), enterdate: iso(now - k * 30 * DAY), success: true })
    if (i % 5 === 0) SCORE.push({ assetnum: a.assetnum, siteid: a.siteid, assettype: a.assettype, risk: Math.round(100 - health), criticality: 1 + (i % 5), eol: 2027 + (i % 12), aioeffectiveage: 3 + (i % 20), aioassessmentdate: iso(now - (i % 60) * DAY), aioprojectnum: 'AIO-2026', status: 'ACTIVE', installdate: a.installdate })
  })
  const KPI = [['MTTR-BED', 'Mean time to repair, Bedford (h)'], ['PMCOMP', 'PM compliance (%)'], ['BACKLOG', 'Open work order backlog'], ['EMWO', 'Emergency work orders this month']].map(([kpiname, description], i) => ({ kpiname, kpimainid: 900 + i, description, kpivalue: [6.4, 88, 1180, 41][i], target: [5, 95, 900, 20][i], lastkpidate: iso(now - DAY) }))
  const KPIH = KPI.flatMap((k, i) => Array.from({ length: 12 }, (_, m) => ({ kpihistoryid: 910000 + i * 100 + m, kpimainid: k.kpimainid, kpivalue: Math.round((k.kpivalue * (1 + ((m % 5) - 2) / 20)) * 10) / 10, recordedon: iso(now - (11 - m) * 30 * DAY) })))
  const DOC = W.filter((_, i) => i % 211 === 0).slice(0, 600).map((w, i) => ({ docinfoid: 950000 + i, document: `${w.wonum}-${['photo', 'report', 'permit'][i % 3]}`, description: `${['Photo of failure', 'Inspection report', 'Work permit'][i % 3]} for ${w.wonum}`, doctype: ['Images', 'Attachments', 'Attachments'][i % 3], urlname: `/doclinks/${w.wonum}-${i}.${['jpg', 'pdf', 'pdf'][i % 3]}`, createdate: w.reportdate, createby: at(P, i).personid, app: 'WOTRACK', ownerid: w.wonum, siteid: w.siteid }))
  const WL = W.filter(w => (w.worklog || []).length).slice(0, 5000).map((w, i) => ({ worklogid: 970000 + i, recordkey: w.wonum, class: 'WORKORDER', siteid: w.siteid, orgid: ORG, logtype: w.worklog[0].logtype, description: w.worklog[0].description, description_longdescription: w.worklog[0].description_longdescription, createdate: w.worklog[0].createdate, createby: w.worklog[0].createby, clientviewable: true }))

  Object.assign(D, {
    mxapiperson: P, mxapilabor: LAB, mxapicraft: CR, mxapiamcrew: CREW, mxapiassignment: ASG,
    mxapivendor: V, mxapipr: PRS, mxapipo: POS, mxapireceipt: RCV, mxapiinvoice: INV, mxapicontract: CONTRACTS,
    mxapihazard: H, mxapiincident: INC, mxapiproblem: PRB, mxapisolution: SOL, mxapiassetstatus: AST,
    mxapimeterdata: MD, mxapiinspresult: IR, mxapigltxn: GL, mxapiinvissue: ISS, mxapiahhistory: AHH, mxapiaioassetscore: SCORE,
    mxapikpimain: KPI, mxapikpihistory: KPIH, mxapidocinfo: DOC, mxapiworklog: WL,
    // A site's own object structures (any name), placed by their securing application (apimeta authApp)
    ugxpumpcheck: W.filter(w => /PUMP/i.test(w.description || '')).slice(0, 300).map((w, i) => ({ checkid: 10000 + i, wonum: w.wonum, siteid: w.siteid, assetnum: w.assetnum, checkdate: w.reportdate, sealleak: i % 9 === 0, bearingtemp: 55 + (i % 30), result: i % 9 === 0 ? 'FAIL' : 'PASS', checkedby: at(P, i).personid })),
    zzcontractor: Array.from({ length: 12 }, (_, i) => ({ contractorid: `CT${i}`, name: `Contractor ${i}`, company: at(VENDORS, i)[0], trade: at(CRAFTS, i)[0], email: `ct${i}@example.com`, mobilephone: `+1 555 07${i}0`, homeaddress: `${i} Elm St`, status: 'ACTIVE' })),
    ugxsecrets: [{ name: 'X', value: 'do-not-read' }],
    mxwodetail: W.slice(0, 50).map(w => ({ wonum: w.wonum, siteid: w.siteid, status: w.status })),
    __apps: { ugxpumpcheck: 'WOTRACK', zzcontractor: 'PERSON', ugxsecrets: 'SECURITY', mxwodetail: 'WOTRACK' },
    // Present so tests can prove the connector never reads them
    mxapiperuser: [{ personid: 'MAXADMIN', loginid: 'maxadmin' }], mxapiapikey: [{ apikeyid: 1, userid: 'MAXADMIN', apikey: 'secret-do-not-read' }], mxapiautoscript: [{ autoscript: 'X', source: 'secret' }],
  })
  return D
}

// Object structures that are organisation-level (BMXAA9887E when the user has no organisation access) and
// site-level beyond the core (BMXAA9886E when the user has no site access), as on the IBM trial.
export const ORG_LEVEL = ['mxapivendor', 'mxapicontract', 'mxapilabor', 'mxapicraft', 'mxapiamcrew', 'mxapihazard', 'mxapifailurelist', 'mxapicoa']
export const SITE_LEVEL = ['mxapiwodetail', 'mxapiasset', 'mxapioperloc', 'mxapipm', 'mxapiinventory', 'mxapipo', 'mxapipr', 'mxapiinvoice', 'mxapiinvissue', 'mxapiassignment', 'mxapimeasurementcbm', 'mxapiinspresult', 'mxapiaioasset']
