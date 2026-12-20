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
for ep in ('tags', 'read', 'hist', 'alarms'):
    src = open(os.path.join(here, ep + '.py')).read()
    # WebDev wraps a file that does not START with 'def doGet(' inside a doGet of its own (it then returns None).
    assert src.startswith('def doGet(request, session):'), ep + '.py must start with def doGet(request, session):'
    d = os.path.join(proj, 'com.inductiveautomation.webdev', 'resources', ep); os.makedirs(d, exist_ok=True)
    open(os.path.join(d, 'doGet.py'), 'w').write(open(os.path.join(here, ep + '.py')).read() + '\n' + auth)
    json.dump({"resource-type": "python-resource", "doGet": {"enabled": True, "require-auth": False, "require-https": not ALLOW_HTTP, "required-roles": [], "user-source": ""}}, open(os.path.join(d, 'config.json'), 'w'), indent=2)
    json.dump({"scope": "G", "version": 1, "restricted": False, "overridable": True, "files": ["config.json", "doGet.py"], "attributes": {}}, open(os.path.join(d, 'resource.json'), 'w'), indent=2)
print('built', proj)
