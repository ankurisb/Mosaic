"""Plant simulator: N machines served over Modbus TCP (one unit id per machine, up to 247 per port;
several ports for more). Ignition reads it through its own Modbus TCP driver, so tags are real
device tags: polled, change-based history, and Bad quality when a machine's comms drop.

Holding registers per machine (unit id = machine index within its port, 1-based):
  0  State            1 running, 2 idle, 3 down, 4 planned stop
  1  DowntimeReason   0 none, 1 changeover, 2 material shortage, 3 tool breakage, 4 hydraulic leak, 5 electrical fault
  2-3 PartCount       uint32 (hi, lo)
  4-5 GoodCount       uint32
  6  SpindleTemp      degC x10
  7  Vibration        mm/s x100
  8-9 Energy          kWh x10 uint32
  10 AlarmActive      bitmask: 1 high temp, 2 high vibration, 4 down > 10 min

Every event that defines ground truth is appended to truth.jsonl (UTC epoch ms):
  state changes, temperature excursions (>80 C start/end), comm outages, counter freezes,
  vibration drift start, and a per-minute snapshot of every machine's counters.
Faults are scheduled from a seeded RNG plus a fixed fault plan (faults.json) so truth is exact.
Plant calendar is IST (UTC+05:30): shifts A 06-14, B 14-22, C 22-06; planned stop 13:00-13:30 IST daily.
"""
import asyncio, json, math, os, random, sys, time
from pymodbus.server import StartAsyncTcpServer
from pymodbus.datastore import ModbusServerContext, ModbusSlaveContext, ModbusSequentialDataBlock

N = int(os.environ.get('MACHINES', '48'))
PER_PORT = int(os.environ.get('PER_PORT', '240'))
BASE_PORT = int(os.environ.get('BASE_PORT', '5020'))
OUT = os.environ.get('OUT', '/sim')
SEED = int(os.environ.get('SEED', '7'))
IST = 5.5 * 3600
TYPES = [('CNC', 60), ('PRESS', 5), ('LATHE', 30), ('MOLD', 120)]   # ideal cycle s
REASONS = {1: 'Changeover', 2: 'Material shortage', 3: 'Tool breakage', 4: 'Hydraulic leak', 5: 'Electrical fault'}

rng = random.Random(SEED)
plan = json.load(open(os.path.join(OUT, 'faults.json'))) if os.path.exists(os.path.join(OUT, 'faults.json')) else {}
truth = open(os.path.join(OUT, 'truth.jsonl'), 'a', buffering=1)
def log(**k): truth.write(json.dumps(k) + '\n')

COUNT = {}
class M:
    def __init__(s, i):
        s.i = i; s.type, s.cycle = TYPES[i % 4]
        s.plant = ['PUN', 'CHE', 'GUR', 'BAS'][(i // 4) % 4]
        COUNT[(s.plant, s.type)] = COUNT.get((s.plant, s.type), 0) + 1
        s.name = f"{s.plant}-{s.type}-{COUNT[(s.plant, s.type)]:03d}"
        s.line = f"Line{(i // 16) % 8 + 1:02d}"
        s.state = 1; s.reason = 0; s.until = 0; s.since = time.time()
        s.parts = s.good = 0; s.frac = 0.0
        s.temp = 55 + rng.random() * 5; s.vib = 1.6 + rng.random() * 0.4; s.kwh = 0.0
        s.online = True; s.frozen = False; s.hot = False
        s.scrap = 0.02 + rng.random() * 0.01
        s.pdown = (1 / 5400) * (1.6 if s.name.startswith('CHE') else 1.0)   # per second of running

machines = [M(i) for i in range(N)]
log(t=int(time.time() * 1000), ev='start', note='simulator (re)started: all counters restart at 0 (like a PLC reset)')
for m in machines: log(t=int(time.time() * 1000), ev='machine', name=m.name, plant=m.plant, type=m.type, line=m.line, cycle_s=m.cycle, port=BASE_PORT + m.i // PER_PORT, unit=m.i % PER_PORT + 1)

def ist_minute(ts): return int(((ts + IST) % 86400) // 60)

def step(m, ts, dt):
    f = plan.get(m.name, {})
    # scheduled faults
    on = not any(a <= ts * 1000 < b for a, b in f.get('outages', []))   # comm loss windows [start_ms, end_ms]
    if on != m.online: log(t=int(ts * 1000), ev='online' if on else 'offline', name=m.name); m.online = on
    fz = any(a <= ts * 1000 < b for a, b in f.get('freeze', []))
    if fz != m.frozen: log(t=int(ts * 1000), ev='freeze' if fz else 'unfreeze', name=m.name, parts=m.parts); m.frozen = fz
    hot = any(a <= ts * 1000 < b for a, b in f.get('overheat', []))
    drift = f.get('vib_drift_from'); rate = f.get('vib_drift_per_hour', 0.25 / 24)
    # state machine
    mi = ist_minute(ts)
    planned = 13 * 60 <= mi < 13 * 60 + 30
    prev = m.state
    if planned and m.state != 4: m.state, m.reason = 4, 0; log(t=int(ts * 1000), ev='state', name=m.name, state=4, reason=0)
    elif not planned and m.state == 4: m.state = 1; log(t=int(ts * 1000), ev='state', name=m.name, state=1, reason=0)
    elif m.state == 1 and rng.random() < m.pdown * dt:
        r = 2 if (m.name.startswith('CHE') and rng.random() < 0.45) else rng.choice([1, 1, 3, 4, 5])
        m.state, m.reason, m.until = 3, r, ts + rng.uniform(4, 35) * 60
        log(t=int(ts * 1000), ev='state', name=m.name, state=3, reason=r)
    elif m.state == 3 and ts >= m.until:
        m.state, m.reason = 1, 0; log(t=int(ts * 1000), ev='state', name=m.name, state=1, reason=0)
    if m.state != prev: m.since = ts
    # production
    if m.state == 1:
        m.frac += dt / m.cycle * (0.86 + 0.04 * rng.random())
        while m.frac >= 1:
            m.frac -= 1
            if not m.frozen:
                m.parts += 1
                if rng.random() > m.scrap: m.good += 1
        m.kwh += dt / 3600 * (12 if m.type in ('PRESS', 'MOLD') else 7)
    else:
        m.kwh += dt / 3600 * 1.2
    # temperature: first-order towards target; overheat adds +30 C
    target = (62 if m.state == 1 else 40) + (30 if hot else 0)
    m.temp += (target - m.temp) * min(1, dt / 300) + rng.gauss(0, 0.05)
    if (m.temp > 80) != m.hot:
        m.hot = m.temp > 80; log(t=int(ts * 1000), ev='temp_high_start' if m.hot else 'temp_high_end', name=m.name, temp=round(m.temp, 2))
    base = 1.8 + (rate * max(0, (ts * 1000 - drift) / 3_600_000) if drift and ts * 1000 > drift else 0)
    m.vib = base + rng.gauss(0, 0.03) if m.state == 1 else 0.2 + rng.gauss(0, 0.01)

def regs(m):
    u32 = lambda v: [(int(v) >> 16) & 0xFFFF, int(v) & 0xFFFF]
    alarm = (1 if m.temp > 80 else 0) | (2 if m.vib > 4.0 else 0) | (4 if m.state == 3 and time.time() - m.since > 600 else 0)
    return [m.state, m.reason] + u32(m.parts) + u32(m.good) + [max(0, int(m.temp * 10)), max(0, int(m.vib * 100))] + u32(m.kwh * 10) + [alarm]

async def run():
    ports = (N + PER_PORT - 1) // PER_PORT
    ctxs = []
    for p in range(ports):
        slaves = {}
        for m in machines[p * PER_PORT:(p + 1) * PER_PORT]:
            slaves[m.i % PER_PORT + 1] = ModbusSlaveContext(hr=ModbusSequentialDataBlock(0, [0] * 20), zero_mode=True)
        ctxs.append(ModbusServerContext(slaves=slaves, single=False))
    servers = [asyncio.create_task(StartAsyncTcpServer(context=c, address=('0.0.0.0', BASE_PORT + p))) for p, c in enumerate(ctxs)]
    last = time.time(); lastsnap = 0
    while True:
        await asyncio.sleep(1)
        ts = time.time(); dt = ts - last; last = ts
        for m in machines:
            step(m, ts, dt)
            ctx = ctxs[m.i // PER_PORT]; unit = m.i % PER_PORT + 1
            # offline: remove the unit so the driver's requests fail → Bad quality in Ignition
            if not m.online:
                if unit in ctx: del ctx[unit]
                continue
            if unit not in ctx: ctx[unit] = ModbusSlaveContext(hr=ModbusSequentialDataBlock(0, [0] * 20), zero_mode=True)
            ctx[unit].setValues(3, 0, regs(m))
        if ts - lastsnap >= 60:
            lastsnap = ts
            log(t=int(ts * 1000), ev='snap', m=[[m.name, m.state, m.parts, m.good, round(m.temp, 2), round(m.vib, 3), round(m.kwh, 2), int(m.online)] for m in machines])

asyncio.run(run())
