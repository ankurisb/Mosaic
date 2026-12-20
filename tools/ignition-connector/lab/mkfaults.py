"""Fault plan relative to T0 (now) for the plant simulator. Names follow plantsim.py's naming."""
import json, sys, time
T0 = int(time.time() * 1000); H = 3_600_000; MIN = 60_000
plan = {
    # comm loss that recovers (20 min), and one machine that goes offline for good after 6 h
    'CHE-LATHE-001': {'outages': [[T0 + 2 * H, T0 + 2 * H + 20 * MIN]]},
    'GUR-MOLD-002': {'outages': [[T0 + 6 * H, T0 + 1000 * H]]},
    # short 3-minute blips every 3 hours (should NOT be called offline)
    'BAS-CNC-001': {'outages': [[T0 + k * 3 * H, T0 + k * 3 * H + 3 * MIN] for k in range(1, 60)]},
    # counter frozen while running for 2 h
    'PUN-PRESS-001': {'freeze': [[T0 + 3 * H, T0 + 5 * H]]},
    # temperature excursions above 80 C
    'PUN-CNC-001': {'overheat': [[T0 + 1 * H, T0 + 1 * H + 40 * MIN]]},
    'CHE-MOLD-001': {'overheat': [[T0 + 4 * H, T0 + 6 * H]]},
    # vibration drifting up from the start (+0.25 mm/s per day)
    'GUR-CNC-001': {'vib_drift_from': T0},
}
json.dump(plan, open(sys.argv[1], 'w'), indent=1)
print(json.dumps({'T0': T0}))
