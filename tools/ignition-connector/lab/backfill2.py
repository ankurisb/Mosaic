"""backfill2.py <host> <project> <historian> <root> <plan> <n machines> <truth-out>
Writes 12 months (2025-12-21 .. 2026-12-20, 30-min samples) of SpindleTemp and Vibration for the first
n machines through Ignition's own historian (labsetup op 'store' -> system.tag.storeTagHistory), so the
rows land exactly where live data would: same writer, same partitions, any database.
Each plan plants different facts, so answers on one database can't be carried over to another.
Token from /run/secrets/lab_token (never printed)."""
import json, math, random, sys, urllib.request, datetime as dt
host, proj, hist, root, plan, n, out = sys.argv[1:8]
n = int(n)
tok = open('/run/secrets/lab_token').read().strip()
IST = dt.timezone(dt.timedelta(hours=5, minutes=30))
PLANS = {
    'ms': {'step': ('CHE-CNC-002', -5.0, dt.datetime(2026, 6, 15, tzinfo=IST)), 'drift': ('BAS-LATHE-001', 0.003), 'peak_doy': 135},
    'pg': {'step': ('GUR-PRESS-002', +4.0, dt.datetime(2026, 3, 20, tzinfo=IST)), 'drift': ('PUN-MOLD-001', 0.005), 'peak_doy': 135},
}
P = PLANS[plan]
def post(body):
    req = urllib.request.Request(f'http://{host}:8088/system/webdev/{proj}/labsetup', data=json.dumps(body).encode(), method='POST',
                                 headers={'X-Ignition-API-Token': 'Mosaic:' + tok, 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=300) as r: return json.loads(r.read())
machines = []
for l in open('/sim/truth.jsonl'):
    if '"ev": "machine"' in l:
        m = json.loads(l)
        if m['name'] not in [x['name'] for x in machines]: machines.append(m)
machines = machines[:n]
t0 = dt.datetime(2025, 12, 21, tzinfo=dt.timezone.utc); t1 = dt.datetime(2026, 12, 20, 18, 0, tzinfo=dt.timezone.utc)
step = 30 * 60
rnd = random.Random(7)
monthly = {}
total = 0
for k, m in enumerate(machines):
    name = m['name']; base = 56.0 + (k % 5) * 0.7
    path_t = f"{root}/{m['plant']}/{m['line']}/{name}/SpindleTemp"; path_v = f"{root}/{m['plant']}/{m['line']}/{name}/Vibration"
    ts, tv, vv = [], [], []
    t = t0
    while t < t1:
        ist = t.astimezone(IST); doy = ist.timetuple().tm_yday
        temp = base + 4.0 * math.cos(2 * math.pi * (doy - P['peak_doy']) / 365.0) + rnd.gauss(0, 0.4)
        if name == P['step'][0] and ist >= P['step'][2]: temp += P['step'][1]
        vib = 1.8 + rnd.gauss(0, 0.03)
        if name == P['drift'][0]: vib += P['drift'][1] * (t - t0).total_seconds() / 86400
        ms_ = int(t.timestamp() * 1000)
        ts.append(ms_); tv.append(round(temp, 2)); vv.append(round(vib, 3))
        monthly.setdefault(name, {}).setdefault(ist.strftime('%Y-%m'), []).append(temp)
        t += dt.timedelta(seconds=step)
    for i in range(0, len(ts), 1500):
        r = post({'op': 'store', 'historian': hist, 'series': [{'path': path_t, 't': ts[i:i + 1500], 'v': tv[i:i + 1500]},
                                                                {'path': path_v, 't': ts[i:i + 1500], 'v': vv[i:i + 1500]}]})
        total += r.get('stored', 0)
    print(f'{name}: {len(ts)} x2 stored (running total {total})', flush=True)
truth = {'historian': hist, 'root': root, 'machines': [m['name'] for m in machines], 'interval_min': 30,
         'step': {'machine': P['step'][0], 'delta_c': P['step'][1], 'from_ist': P['step'][2].isoformat()},
         'drift': {'machine': P['drift'][0], 'mm_s_per_day': P['drift'][1], 'per_month': round(P['drift'][1] * 30.4, 3)},
         'season': 'peak around mid-May (IST), trough mid-November, amplitude ±4 °C',
         'monthly_mean_temp': {k: {mo: round(sum(v) / len(v), 2) for mo, v in sorted(d.items())} for k, d in monthly.items()}}
json.dump(truth, open(out, 'w'), indent=1)
print('done', total)
