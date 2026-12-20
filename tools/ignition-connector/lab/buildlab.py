#!/usr/bin/env python3
"""Lab build: the read-only connector project (webdev/build.py) plus the TEMPORARY labsetup endpoint
(POST, token-checked, HTTPS). Usage: buildlab.py <out> [project-name]"""
import json, os, subprocess, sys
here = os.path.dirname(os.path.abspath(__file__))
args = [a for a in sys.argv[1:] if not a.startswith('--')]
flags = [a for a in sys.argv[1:] if a.startswith('--')]
out, name = args[0], (args[1] if len(args) > 1 else 'mosaic')
subprocess.check_call([sys.executable, os.path.join(here, '..', 'webdev', 'build.py'), out, name] + flags)
auth = open(os.path.join(here, '..', 'webdev', '_auth.py')).read()
src = open(os.path.join(here, 'labsetup.py')).read()
assert src.startswith('def doPost(request, session):')
d = os.path.join(out, 'projects', name, 'com.inductiveautomation.webdev', 'resources', 'labsetup'); os.makedirs(d, exist_ok=True)
open(os.path.join(d, 'doPost.py'), 'w').write(src + '\n' + auth)
json.dump({"resource-type": "python-resource", "doPost": {"enabled": True, "require-auth": False, "require-https": '--allow-http' not in flags, "required-roles": [], "user-source": ""}}, open(os.path.join(d, 'config.json'), 'w'), indent=2)
json.dump({"scope": "G", "version": 1, "restricted": False, "overridable": True, "files": ["config.json", "doPost.py"], "attributes": {}}, open(os.path.join(d, 'resource.json'), 'w'), indent=2)
print('lab build', d)
