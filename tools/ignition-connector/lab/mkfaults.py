"""Fault plan relative to T0 (now) for the plant simulator. Names follow plantsim.py's naming."""
import json, sys, time
T0 = int(time.time() * 1000); H = 3_600_000; MIN = 60_000
plan = {
    # Compressed so every fault lands inside a 2-hour Ignition trial window.
    'CHE-LATHE-001': {'outages': [[T0 + 20 * MIN, T0 + 35 * MIN]]},                 # comm loss that recovers (15 min)
    'GUR-MOLD-002': {'outages': [[T0 + 45 * MIN, T0 + 1000 * H]]},                  # offline for good after 45 min
    'BAS-CNC-001': {'outages': [[T0 + k * 30 * MIN, T0 + k * 30 * MIN + 2 * MIN] for k in range(1, 40)]},  # 2-min blips every 30 min
    'PUN-PRESS-001': {'freeze': [[T0 + 25 * MIN, T0 + 55 * MIN]]},                  # counter frozen while running, 30 min
    'PUN-CNC-001': {'overheat': [[T0 + 15 * MIN, T0 + 30 * MIN]]},                  # above 80 C
    'CHE-MOLD-001': {'overheat': [[T0 + 50 * MIN, T0 + 75 * MIN]]},
    'GUR-CNC-001': {'vib_drift_from': T0, 'vib_drift_per_hour': 0.6},                # vibration rising 0.6 mm/s per hour
}
json.dump(plan, open(sys.argv[1], 'w'), indent=1)
print(json.dumps({'T0': T0}))
