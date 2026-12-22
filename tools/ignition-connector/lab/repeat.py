"""repeat.py run|grade — repeatability: the same fixed-window questions asked N times; key facts compared.

run:   python3 repeat.py run <N>      (on the box; transcripts /data/ign-tests/lab_R<q>_<i>.json via the driver)
grade: python3 repeat.py grade <N>    (prints per-question agreement and correctness against the planted truth)
Questions use ABSOLUTE windows so the truth cannot move between runs; only Mosaic can vary."""
import json, re, subprocess, sys, os

Q = [
    ('Y1', 'On the Ignition 8.1 plant, Plant folder: between 1 January and 30 November 2026, did any machine\'s spindle temperature change level? Which machine, on what date, and by how much?',
     {'machine': 'PUN-CNC-002', 'delta': 6.0, 'date': r'(10|9)(th)?\s*Aug|Aug\w*\s*(9|10)\b|2026-08-(09|10)'}),
    ('G1', 'On the Ignition 8.1 plant, PlantPG folder: between 1 January and 30 November 2026, did any machine\'s spindle temperature change level? Which machine, on what date, and by how much?',
     {'machine': 'GUR-PRESS-002', 'delta': 4.0, 'date': r'(19|20)(th)?\s*Mar|Mar\w*\s*(19|20)\b|2026-03-(19|20)'}),
    ('S1', 'On the Ignition 8.1 plant, PlantMS folder: between 1 January and 30 November 2026, did any machine\'s spindle temperature change level? Which machine, on what date, and by how much?',
     {'machine': 'CHE-CNC-002', 'delta': -5.0, 'date': r'(14|15)(th)?\s*Jun|Jun\w*\s*(14|15)\b|2026-06-(14|15)'}),
    ('S2', 'On the Ignition 8.1 plant, PlantMS folder: between 1 June and 30 November 2026, which machine\'s vibration rose steadily, and at what rate per month?',
     {'machine': 'BAS-LATHE-001', 'rate': 0.091, 'tol': 0.012}),
    ('G2', 'On the Ignition 8.1 plant, PlantPG folder: between 1 June and 30 November 2026, which machine\'s vibration rose steadily, and at what rate per month?',
     {'machine': 'PUN-MOLD-001', 'rate': 0.152, 'tol': 0.015}),
    ('Y2', 'On the Ignition 8.1 plant, Plant folder: over December 2025 to November 2026, which month ran hottest and which coolest for spindle temperature, and how big is the swing?',
     {'hot': 'May', 'cold': 'Nov', 'swing': 8.0}),
    ('M7', 'Using the MES work orders in the plant database and the Ignition 8.1 plant part counters: for the closed work orders on Chennai (CHE) machines, does the good quantity reported in MES match what the machines\' counters show for the same time window? List any mismatches.',
     {'orders': ['WO00064', 'WO00038']}),
    ('L1', 'How many machines does the Ignition 8.1 plant have of its own, per plant (PUN, CHE, GUR, BAS)?',
     {'total': 48, 'per': 12}),
]
MACH = re.compile(r'\b(PUN|CHE|GUR|BAS)-(CNC|PRESS|LATHE|MOLD)-\d{3}\b')

def answer(qid, i):
    out = subprocess.run(['docker', 'exec', 'mosaic', 'cat', f'/data/ign-tests/lab_R{qid}_{i}.json'], capture_output=True, text=True).stdout
    try:
        r = json.loads(out)
        if r.get('error'): return 'FAILED:' + str(r['error'].get('message', ''))[:80]   # turn never answered (not graded)
        return re.sub(r'\s+', ' ', r['answer'].split('<rca_output>')[0])
    except Exception: return ''

def facts(qid, t, truth):
    head = t[:400]
    f = {'first_machine': (MACH.search(head).group(0) if MACH.search(head) else None)}
    if 'delta' in truth:
        m = re.search(r'([+\-−]?\s?\d+(?:\.\d+)?)\s*(?:°\s?C|degrees|deg\b)', head) \
            or re.search(r'(?:up|down|stepped|jumped|rose|fell|dropped|shifted)\s+(?:up\s+|down\s+)?by\s+(?:about\s+|roughly\s+|~)?([+\-−]?\d+(?:\.\d+)?)', head)
        f['delta_text'] = m.group(1).replace('−', '-').replace(' ', '') if m else None
        f['date_ok'] = bool(re.search(truth['date'], t[:600], re.I))
        sign_ok = ('drop' in head.lower() or 'fell' in head.lower() or 'down' in head.lower()) if truth['delta'] < 0 else True
        f['delta_ok'] = bool(m) and abs(abs(float(f['delta_text'].replace('+', ''))) - abs(truth['delta'])) <= 0.6 and sign_ok
    if 'rate' in truth:
        m = re.search(r'(\d+\.\d+)\s*(?:mm/s\s*)?(?:per|a|/)\s*month', t)
        f['rate'] = float(m.group(1)) if m else None
        f['rate_ok'] = f['rate'] is not None and abs(f['rate'] - truth['rate']) <= truth['tol']
    if 'hot' in truth:
        f['hot_ok'] = bool(re.search(r'May', head)) and bool(re.search(r'hottest[^.]{0,40}May|May[^.]{0,60}hottest', t, re.I))
        f['cold_ok'] = bool(re.search(r'coolest[^.]{0,40}Nov|Nov\w*[^.]{0,60}cool', t, re.I))
        m = re.search(r'(\d+(?:\.\d+)?)\s*°C\s*(?:swing|gap|apart|difference)|(?:swing|gap|difference)[^.]{0,30}?(\d+(?:\.\d+)?)\s*°C', t, re.I)
        f['swing'] = float(m.group(1) or m.group(2)) if m else None
        f['swing_ok'] = f['swing'] is not None and abs(f['swing'] - truth['swing']) <= 0.8
    if 'orders' in truth:
        found = sorted(set(re.findall(r'WO\d{5}', t)))
        mism = [o for o in truth['orders'] if o in t]
        f['orders_named'] = found
        f['orders_ok'] = len(mism) == len(truth['orders'])
    if 'total' in truth:
        f['total_ok'] = bool(re.search(r'\b48\b', head)) and bool(re.search(r'\b12\b', t))
    if 'machine' in truth:
        f['machine_ok'] = f['first_machine'] == truth['machine']
    return f

if sys.argv[1] == 'fill':
    # re-run only the runs that failed before answering (or are missing), then rounds lo..hi
    n = int(sys.argv[2]); hi = int(sys.argv[3]) if len(sys.argv) > 3 else n; uid = open(os.path.expanduser('~/ign/uid.txt')).read().strip()
    import time
    deadline = time.time() + float(os.environ.get('REPEAT_BUDGET_S', '3000'))
    todo = [(qid, q, i) for i in range(1, n + 1) for qid, q, _ in Q if not answer(qid, i) or answer(qid, i).startswith('FAILED:')]
    todo += [(qid, q, i) for i in range(n + 1, hi + 1) for qid, q, _ in Q]
    for qid, q, i in todo:
        if time.time() > deadline: print('budget reached', flush=True); break
        subprocess.run(['docker', 'exec', '-w', '/app', 'mosaic', 'node', '/data/ign-tests/driver.mjs', 'chat', uid, 'trial-admin@ugx.ai',
                        f'/data/ign-tests/lab_R{qid}_{i}.json', q], capture_output=True, text=True)
        print(qid, i, 'done', 'FAILED' if answer(qid, i).startswith('FAILED:') else 'ok', flush=True)
    sys.exit(0)
if sys.argv[1] == 'run':
    n = int(sys.argv[2]); uid = open(os.path.expanduser('~/ign/uid.txt')).read().strip()
    for i in range(1, n + 1):
        for qid, q, _ in Q:
            subprocess.run(['docker', 'exec', '-w', '/app', 'mosaic', 'node', '/data/ign-tests/driver.mjs', 'chat', uid, 'trial-admin@ugx.ai',
                            f'/data/ign-tests/lab_R{qid}_{i}.json', q], capture_output=True, text=True)
            print(qid, i, 'done', flush=True)
else:
    n = int(sys.argv[2]); allres = {}
    for qid, q, truth in Q:
        rows = []
        for i in range(1, n + 1):
            t = answer(qid, i)
            if not t or t.startswith('FAILED:'): rows.append(None); continue
            f = facts(qid, t, truth)
            ok = all(v for k, v in f.items() if k.endswith('_ok'))
            rows.append((ok, f))
        got = [r for r in rows if r]
        correct = sum(1 for ok, _ in got if ok)
        firsts = [f.get('first_machine') for _, f in got]
        print(f'{qid}: {correct}/{len(got)} correct ({n - len(got)} run(s) failed before answering) | first machine named: {firsts}')
        for i, r in enumerate(rows, 1):
            if r and not r[0]: print(f'   run {i} MISS: {r[1]}')
        allres[qid] = {'correct': correct, 'runs': len(got)}
    tot = sum(v['correct'] for v in allres.values()); runs = sum(v['runs'] for v in allres.values())
    print(f'TOTAL {tot}/{runs} answers correct on every key fact')
