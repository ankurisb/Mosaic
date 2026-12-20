def _authed(request):
	# Compare SHA-256 of the presented token header with the hash file on the gateway (constant-time).
	import hashlib
	from java.nio.file import Files, Paths
	from java.lang import String
	try:
		want = String(Files.readAllBytes(Paths.get('/usr/local/bin/ignition/data/mosaic/token.sha256')), 'UTF-8').strip()
	except:
		return False
	hdrs = request.get('headers') or {}
	tok = None
	for k in hdrs.keys():
		if str(k).lower() == 'x-ignition-api-token':
			tok = hdrs[k]
			break
	if tok is None:
		return False
	if not isinstance(tok, basestring):
		try: tok = tok[0]
		except: tok = str(tok)
	got = hashlib.sha256(str(tok).strip()).hexdigest()
	if len(got) != len(want): return False
	r = 0
	for a, b in zip(got, want): r |= ord(a) ^ ord(b)
	return r == 0

def _deny(request):
	request['servletResponse'].setStatus(401)
	return {'json': {'error': 'unauthorized'}}

def _p(request, k, default=None):
	v = (request.get('params') or {}).get(k)
	if v is None: return default
	if not isinstance(v, basestring):
		try: v = v[0]
		except: pass
	return v

def _body(request):
	d = request.get('data')
	if isinstance(d, basestring) or d is None:
		d = system.util.jsonDecode(d or request.get('postData') or '{}')
	return d

def _jv(v):
	if v is None or isinstance(v, (bool, int, long, float, basestring)): return v
	if hasattr(v, 'getTime'): return system.date.toMillis(v)
	try: return float(v)
	except: return str(v)
