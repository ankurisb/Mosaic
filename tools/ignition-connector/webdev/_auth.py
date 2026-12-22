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

def _licence():
	# THIS gateway's licence straight from its LicenseManager. Quality codes are not enough: 8.1.57+ and 8.3
	# mark a lapsed trial Bad_TrialExpired, but 8.1.20 shows plain Bad (reads like a device fault), and the
	# historian then returns NO data at all. None when the gateway does not expose it.
	try:
		from com.inductiveautomation.ignition.gateway import IgnitionGateway
		lm = IgnitionGateway.get().getLicenseManager()
		if lm.isActivated(): return {'activated': True}
		left = int(lm.getDemoTimeRemaining())
		return {'activated': False, 'trial_remaining': left, 'trial_expired': left <= 0}
	except:
		return None

def _licence_note(lic):
	if lic and lic.get('trial_expired'):
		return ('THIS gateway is not activated and its trial period has EXPIRED (from the gateway licence manager). Its own tags are not being '
			'updated (quality may read Bad_TrialExpired or, on older 8.1, just Bad) and its historian returns NO data while expired. '
			'Report a licence problem on this gateway (reset the trial or activate a licence), not devices or machines offline, and not a data gap.')
	return None

def _gaps(since_by_path, now):
	# For each tag whose value has held since "since", check the data around that span:
	#  - before: if the gateway started shortly before "since", or the sample just before it was Bad
	#    (device offline, licence/trial lapse), "since" is only when data RESUMED: the true start is earlier
	#    and unknown, so the duration is a lower bound (Ignition stamps values with the time it read them
	#    after a restart or an outage, not when they really changed);
	#  - after: stored Bad/Uncertain samples inside the span (the gateway lost the value for a while).
	out = {}
	paths = [p for p, s in since_by_path.items() if s]
	if not paths: return out
	start = min(since_by_path[p] for p in paths) - 6 * 3600 * 1000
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
	def tail(p): return p.split(']')[-1].lower()
	for p in paths:
		since = since_by_path[p]
		key = [k for k in rows if tail(k) == tail(p)]
		ss = sorted(rows.get(key[0], []) if key else [])
		info = {}
		before = [x for x in ss if x[0] < since - 1000]
		if st and st <= since <= st + 180000:
			info['since_is_lower_bound'] = 'the gateway (re)started at %d; values are stamped when first read after start-up, so the condition began at or before then' % st
		elif before and not good(before[-1][1]):
			info['since_is_lower_bound'] = 'data was Bad (no reliable value) until %d; the condition began at or before then' % since
		gaps, run = [], None
		for t, q in ss:
			if t < since: continue
			if not good(q):
				if run is None: run = [t, None]
			elif run is not None:
				run[1] = t; gaps.append(run); run = None
		if run is not None: gaps.append(run)
		if gaps: info['gaps_inside'] = [{'from': a, 'to': b} for a, b in gaps[:20]]
		if info: out[p] = info
	return out
