#!/usr/bin/env python3
"""Build spec-index.json from Cognite's published OpenAPI specification (used by Cognite Data Fusion and Rockwell
FactoryTalk DataMosaix).

Usage: python3 build_index.py cdf.json > ../spec-index.json
  (cdf.json = https://storage.googleapis.com/cognitedata-api-docs/dist/20230101.json, gzip-decoded)

Each operation is classified read or write from the permission Cognite documents for it (x-capability, e.g.
timeSeriesAcl:READ vs timeSeriesAcl:WRITE) — so POST list/filter/search/aggregate calls are reads and POST create,
update and delete calls are writes. Operations without a documented permission fall back to their method, path and
operationId. The connector refuses anything the index calls a write unless the administrator listed it.
"""
import sys, json, re

d = json.load(open(sys.argv[1]))
def res(x, dep=0):
    if isinstance(x, dict) and '$ref' in x and dep < 8:
        o = d
        for p in x['$ref'].lstrip('#/').split('/'): o = o.get(p, {})
        return res(o, dep + 1)
    return x
def body_keys(s, dep=0):
    s = res(s); out = set()
    if not isinstance(s, dict) or dep > 3: return out
    for k in ('allOf', 'oneOf', 'anyOf'):
        for x in s.get(k, []): out |= body_keys(x, dep + 1)
    out |= set((s.get('properties') or {}).keys())
    return out
READ_PATH = re.compile(r'/(list|byids|search|aggregate|filter|query|latest|sync|rejections|inspect|retrieve|ask|summarize|preview)$|/data/list$')
def classify(m, p, o):
    caps = o.get('x-capability') or o.get('x-cdm-capability')
    if isinstance(caps, str): caps = [caps]
    acts = [str(c).split(':', 1)[-1].strip().upper() for c in (caps or [])]
    if acts:
        w = [a for a in acts if re.search(r'WRITE|CREATE|UPDATE|DELETE|RUN|SUGGEST|OWNER|MEMBEROF|USE', a)]
        return (not w), caps
    if m == 'GET': return True, []
    oid = (o.get('operationId') or '').lower()
    if re.search(r'delete|create|update|write|revoke|run_|upsert|insert', oid + ' ' + p): return False, []
    return bool(READ_PATH.search(p) or re.search(r'^(list|retrieve|filter|get|aggregate|byids)', oid)), []
ops = []
for p, v in d['paths'].items():
    common = [res(x) for x in v.get('parameters', [])]
    for m, o in v.items():
        if m not in ('get', 'post', 'put', 'patch', 'delete'): continue
        read, caps = classify(m.upper(), p, o)
        params = []
        for x in common + [res(x) for x in o.get('parameters', [])]:
            if not isinstance(x, dict) or x.get('in') not in ('query', 'path'): continue
            if x.get('name') == 'project': continue
            sch = res(x.get('schema') or {})
            params.append({k: v2 for k, v2 in {'n': x['name'], 'in': x['in'][0], 'r': bool(x.get('required')), 't': sch.get('type'), 'e': sch.get('enum'), 'max': sch.get('maximum')}.items() if v2 not in (None, False)})
        body = o.get('requestBody', {}).get('content', {}).get('application/json', {}).get('schema')
        srv = [x.get('url', '') for x in (o.get('servers') or v.get('servers') or [])]
        # where the path lives: the project (default), the cluster's /api/v1 (token inspection), or Cognite's separate
        # organisation host auth.cognite.com (administration; the connector never calls it)
        where = 'auth' if srv and 'auth.cognite.com' in srv[0] else 'cluster' if srv and 'projects/{project}' not in srv[0] else None
        ops.append({k: v2 for k, v2 in {'m': m.upper(), 'p': p, 'id': o.get('operationId'), 's': (o.get('summary') or '').strip()[:120], 'tag': (o.get('tags') or [''])[0],
                    'read': read, 'caps': [str(c) for c in caps][:4] or None, 'at': where, 'q': params or None, 'b': sorted(body_keys(body)) if body else None}.items() if v2 is not None})
out = {'title': d['info'].get('title'), 'version': d['info'].get('version'), 'server': d.get('servers', [{}])[0].get('url'), 'ops': ops}
print(json.dumps(out, separators=(',', ':')))
