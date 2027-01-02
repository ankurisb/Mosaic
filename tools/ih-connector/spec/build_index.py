#!/usr/bin/env python3
"""Build spec-index.json from Siemens Insights Hub OpenAPI specs.

Usage: python3 build_index.py <dir with the *.yaml files from developer.siemens.com/insights-hub/docs/apis> > ../spec-index.json

The connector uses the index to (1) validate every request against the documented method + path + parameters,
(2) expose every documented GET endpoint through the generic `call_api` tool, and (3) list endpoints to the AI.
Re-run it when Siemens publishes new versions; lib/ih-connector.test.ts then shows what changed.
"""
import sys, os, re, json, glob, yaml

def res(d, x, depth=0):
    if depth > 8: return x
    if isinstance(x, dict) and '$ref' in x:
        o = d
        for p in x['$ref'].lstrip('#/').split('/'):
            o = o.get(p, {}) if isinstance(o, dict) else {}
        return res(d, o, depth + 1)
    return x

out = {}
for f in sorted(glob.glob(os.path.join(sys.argv[1], '*.yaml'))):
    d = yaml.safe_load(open(f))
    servers = [s.get('url', '') for s in d.get('servers', [])] or [d.get('basePath', '')]
    srv = servers[0]
    m = re.search(r'/api/([A-Za-z]+)(?:-\d+)?/(v\d+)', srv) or re.search(r'/([A-Za-z]+)-\d+/(v\d+)', srv)
    if not m:
        m = re.search(r'/api/([A-Za-z]+)$', srv.rstrip('/'))
        svc, ver = (m.group(1), 'v3') if m else (os.path.basename(f).split('-')[0], 'v3')
    else:
        svc, ver = m.group(1), m.group(2)
    if svc == 'connexus': ver = ''
    suffix = re.search(r'/(?:api/)?[A-Za-z]+-(\d+)/', srv)
    ops = []
    for p, v in (d.get('paths') or {}).items():
        common = [res(d, x) for x in v.get('parameters', [])]
        for meth, o in v.items():
            if meth not in ('get', 'post', 'put', 'patch', 'delete'): continue
            params = []
            for x in common + [res(d, x) for x in o.get('parameters', [])]:
                if not isinstance(x, dict) or x.get('in') not in ('query', 'path'): continue
                sch = x.get('schema') or {}
                params.append({k: v2 for k, v2 in {'n': x.get('name'), 'in': x['in'][0], 'r': bool(x.get('required')), 't': sch.get('type') or x.get('type'),
                               'e': sch.get('enum'), 'max': sch.get('maximum')}.items() if v2 not in (None, False)})
            ops.append({'m': meth.upper(), 'p': p, 'id': o.get('operationId'), 's': (o.get('summary') or '').strip()[:140], 'q': params})
    key = f'{svc}/{ver}' if ver else svc
    out[key] = {'service': svc, 'version': ver, 'spec_version': str(d['info'].get('version')), 'title': d['info'].get('title'),
                'xcelerator_base': re.sub(r'^https?://[^/]+', '', srv) if srv.startswith('http') else None,
                'suffix': suffix.group(1) if suffix else None, 'file': os.path.basename(f), 'ops': ops}
print(json.dumps(out, indent=0, sort_keys=True))
