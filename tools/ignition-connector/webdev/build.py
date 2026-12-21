#!/usr/bin/env python3
"""Assemble the WebDev project (projects/<name>/com.inductiveautomation.webdev/resources/*) from these sources.
Every endpoint: HTTPS only, token-checked in script (SHA-256 of the presented X-Ignition-API-Token header against
data/mosaic/token.sha256 on the gateway), GET only — nothing here can write a tag or change the gateway."""
import json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
args = [a for a in sys.argv[1:] if not a.startswith('--')]
ALLOW_HTTP = '--allow-http' in sys.argv  # gateways without HTTPS on a private network (explicit opt-in)
out, name = args[0], (args[1] if len(args) > 1 else 'mosaic')
auth = open(os.path.join(here, '_auth.py')).read()
proj = os.path.join(out, 'projects', name)
os.makedirs(proj, exist_ok=True)
json.dump({"title": "Mosaic", "description": "Read-only data endpoints for Mosaic", "parent": "", "enabled": True, "inheritable": False}, open(os.path.join(proj, 'project.json'), 'w'), indent=2)
WRAP = '''def doGet(request, session):
	try:
		return _impl(request, session)
	except:
		import sys
		ex = sys.exc_info()[1]
		request['servletResponse'].setStatus(500)
		return {'json': {'error': '%s: %s' % (getattr(type(ex), '__name__', 'Error'), ex)}}

'''
for ep in ('tags', 'read', 'hist', 'alarms'):
    src = open(os.path.join(here, ep + '.py')).read()
    # WebDev wraps a file that does not START with 'def doGet(' inside a doGet of its own (it then returns None).
    assert src.startswith('def doGet(request, session):'), ep + '.py must start with def doGet(request, session):'
    # Syntax check before anything reaches a gateway (Jython 2.7: long literals like 1000L are valid there).
    import ast, re
    ast.parse(re.sub(r'(\d)L\b', r'\1', src), ep + '.py')
    d = os.path.join(proj, 'com.inductiveautomation.webdev', 'resources', ep); os.makedirs(d, exist_ok=True)
    # Every endpoint runs inside a catch-all: in Jython 'except Exception' does not catch Java exceptions,
    # which would otherwise surface as a bare HTTP 500 with no reason. (WebDev needs the file to START with doGet.)
    open(os.path.join(d, 'doGet.py'), 'w').write(WRAP + src.replace('def doGet(request, session):', 'def _impl(request, session):', 1) + '\n' + auth)
    json.dump({"resource-type": "python-resource", "doGet": {"enabled": True, "require-auth": False, "require-https": not ALLOW_HTTP, "required-roles": [], "user-source": ""}}, open(os.path.join(d, 'config.json'), 'w'), indent=2)
    json.dump({"scope": "G", "version": 1, "restricted": False, "overridable": True, "files": ["config.json", "doGet.py"], "attributes": {}}, open(os.path.join(d, 'resource.json'), 'w'), indent=2)
print('built', proj)
