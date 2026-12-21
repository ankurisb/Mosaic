def _authed(request):
	# Compare SHA-256 of the presented token header with the hash file on the gateway (constant-time).
	import hashlib
	from java.nio.file import Files, Paths
	from java.lang import String
	want = None
	for d in _data_dirs():
		try:
			want = String(Files.readAllBytes(Paths.get(d, 'mosaic', 'token.sha256')), 'UTF-8').strip()
			break
		except:
			pass
	if not want:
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

def _data_dirs():
	# The gateway's data directory differs by install (Docker /usr/local/bin/ignition/data, Windows
	# C:\\Program Files\\Inductive Automation\\Ignition\\data, Linux installer /usr/local/bin/ignition/data or
	# /var/lib/ignition/data): ask the gateway first, then fall back to the usual places.
	out = []
	try:
		from com.inductiveautomation.ignition.gateway import IgnitionGateway
		out.append(str(IgnitionGateway.get().getSystemManager().getDataDir().getAbsolutePath()))
	except:
		pass
	try:
		from java.lang import System as JS
		h = JS.getProperty('ignition.home') or JS.getProperty('user.dir')
		if h: out.append(str(h) + '/data')
	except:
		pass
	return out + ['/usr/local/bin/ignition/data', '/var/lib/ignition/data', 'C:/Program Files/Inductive Automation/Ignition/data']

def _started():
	# When this gateway (JVM) last started, epoch ms. A value or alarm "since" earlier than this spans a
	# restart: what happened in between is unknown to the gateway.
	try:
		from java.lang.management import ManagementFactory
		return long(ManagementFactory.getRuntimeMXBean().getStartTime())
	except:
		return None

def _gaps(since_by_path, now):
	# For each tag: periods after its "since" when the gateway held NO good data (stored Bad/Uncertain
	# samples, e.g. device offline or licence/trial expired), plus a restart in between. A duration measured
	# from "since" across such a gap is not known to be continuous. One history query for all tags.
	out = {}
	paths = [p for p, s in since_by_path.items() if s]
	if not paths: return out
	start = min(since_by_path[p] for p in paths)
	st = _started()
	try:
		ds = system.tag.queryTagHistory(paths=paths, startDate=system.date.fromMillis(start), endDate=system.date.fromMillis(now),
			returnFormat='Tall', returnSize=-1, noInterpolation=True)
		rows = {}
		for r in xrange(min(ds.getRowCount(), 50000)):
			rows.setdefault(str(ds.getValueAt(r, 0)), []).append((system.date.toMillis(ds.getValueAt(r, 3)), ds.getValueAt(r, 2)))
	except:
		rows = {}
	def good(q):
		try: return int(q) >= 192
		except: return str(q).lower().startswith('good')
	for p in paths:
		since = since_by_path[p]
		key = [k for k in rows if k == p or k.endswith(p.split(']')[-1]) or p.endswith(k.split(']')[-1])]
		ss = sorted(rows.get(key[0], []) if key else [])
		gaps, run = [], None
		for t, q in ss:
			if t < since: continue
			if not good(q):
				if run is None: run = [t, None]
			elif run is not None:
				run[1] = t; gaps.append(run); run = None
		if run is not None: gaps.append(run)
		g = [{'from': a, 'to': b} for a, b in gaps[:20]]
		if st and since < st: g.append({'from': None, 'to': st, 'reason': 'gateway restarted at this time; data before it is not continuous'})
		if g: out[p] = g
	return out
