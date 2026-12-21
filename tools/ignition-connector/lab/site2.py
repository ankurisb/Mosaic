"""site2.py <host> <project> <n> — second site on an older gateway: Modbus device on plantsim2 port 5031,
a PostgreSQL historian (database site2), the Machine UDT and n machines from that port, root "Plant".
Token from /run/secrets/lab_token, DB password from /run/secrets/db_pw (never printed)."""
import json, sys, urllib.request
host, proj, n = sys.argv[1], sys.argv[2], int(sys.argv[3])
tok = open('/run/secrets/lab_token').read().strip()
def post(body):
    req = urllib.request.Request(f'http://{host}:8088/system/webdev/{proj}/labsetup', data=json.dumps(body).encode(), method='POST',
                                 headers={'X-Ignition-API-Token': 'Mosaic:' + tok, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=180) as r: return r.status, r.read().decode()[:600]
    except urllib.error.HTTPError as e: return e.code, e.read().decode()[:600]
ms = []
for l in open('/sim2/truth.jsonl'):
    if '"ev": "machine"' in l:
        m = json.loads(l)
        if m.get('port') == 5031 and m['name'] not in [x['name'] for x in ms]: ms.append(m)
ms = ms[:n]
print('device', post({'op': 'device', 'name': 'siteb', 'host': 'plantsim2', 'port': 5031}))
pw = open('/run/secrets/db_pw').read().strip()
print('datasource', post({'op': 'datasource', 'name': 'site2', 'driver': 'PostgreSQL', 'url': 'jdbc:postgresql://plantpg:5432/site2', 'user': 'ignition', 'password': pw}))
print('udt', post({'op': 'udt', 'historian': 'site2', 'alarms': True}))
print('instances', post({'op': 'instances', 'root': 'Plant', 'device': 'siteb', 'machines': [{'name': m['name'], 'plant': m['plant'], 'line': m['line'], 'unit': m['unit']} for m in ms]}))
json.dump([m['name'] for m in ms], open('/out/site2_machines.json', 'w'))
