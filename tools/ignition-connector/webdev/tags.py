def doGet(request, session):
	# GET ?path=[default]Plant  -> every atomic tag under path (recursive), with history flag, units and current value.
	if not _authed(request): return _deny(request)
	# No path: every tag provider except System. Edge gateways name theirs [edge], others may have several.
	root = _p(request, 'path', '') or ''
	limit = min(int(_p(request, 'limit', '5000')), 20000)
	out = []
	def walk(p, depth):
		if depth > 12 or len(out) >= limit: return
		for r in system.tag.browse(p).getResults():
			if len(out) >= limit: return
			tt = str(r.get('tagType'))
			fp = str(r['fullPath'])
			if tt == 'AtomicTag':
				out.append({'path': fp, 'dataType': str(r.get('dataType'))})
			elif r['hasChildren'] and not fp.endswith('_types_'):
				walk(fp, depth + 1)
	allprov = []
	for r in system.tag.browse('').getResults():
		pv = str(r['fullPath'])
		if pv.strip('[]').lower() == 'system': continue
		allprov.append(pv if pv.startswith('[') else '[' + pv + ']')
	providers = []
	roots = []
	if root and root.startswith('['):
		roots = [root]
	elif root:
		# "PlantMS" or "Plant/CHE" without a provider: look in every provider (a path without [provider]
		# otherwise browses NOTHING and reads as an empty folder).
		roots = [pv + root.lstrip('/') for pv in allprov if system.tag.exists(pv + root.lstrip('/'))]
	else:
		providers = allprov; roots = allprov
	for rt in roots: walk(rt, 0)
	if root and not out:
		# Say clearly that the path does not exist (vs an existing folder with no tags), and show what does.
		tops = []
		for pv in allprov:
			for r in system.tag.browse(pv).getResults():
				if str(r.get('tagType')) != 'AtomicTag' and not str(r['fullPath']).endswith('_types_'): tops.append(str(r['fullPath']))
		exists = bool(roots) and all(system.tag.exists(rt) for rt in roots)
		request['servletResponse'].setStatus(200 if exists else 404)
		return {'json': {'gateway': _gwinfo(), 'root': root, 'count': 0, 'tags': [], 'complete': True,
			'error' if not exists else 'note': ('Path %s does not exist on this gateway. Top-level folders: %s. Do NOT substitute another folder without saying so.' % (root, ', '.join(tops[:50]))) if not exists else 'The folder exists but holds no tags.'}}
	paths = [o['path'] for o in out]
	if paths:
		props = system.tag.readBlocking([p + '.historyEnabled' for p in paths] + [p + '.engUnit' for p in paths])
		vals = system.tag.readBlocking(paths)
		n = len(paths)
		for i, o in enumerate(out):
			o['historyEnabled'] = bool(props[i].value) if props[i].quality.isGood() else False
			u = props[n + i].value
			if u: o['engUnit'] = str(u)
			v = vals[i]
			o['value'] = _jv(v.value); o['quality'] = str(v.quality.getName()); o['t'] = system.date.toMillis(v.timestamp) if v.timestamp else None
	kinds = _kinds()
	exp = {}
	for o in out:
		if 'trialexpired' in str(o.get('quality', '')).lower():
			pv = str(o.get('path', '')).split(']')[0] + ']'
			exp[pv] = exp.get(pv, 0) + 1
	lic = None
	if exp:
		own = [p for p in exp if kinds.get(p, 'local') == 'local']
		rem = [p for p in exp if kinds.get(p, 'local') != 'local']
		parts = []
		if own: parts.append('THIS gateway\'s trial/licence has EXPIRED (provider %s): its values are frozen' % ', '.join(own))
		if rem: parts.append('the OTHER gateway behind remote provider %s has an expired trial/licence: those mirrored values are frozen; this gateway\'s own licence is not affected' % ', '.join(rem))
		lic = '; '.join(parts) + '. Quality Bad_TrialExpired. Report it as a licence problem on that gateway, not as machines being offline.'
	ln = _licence_note(_licence())
	if ln: lic = ln + ((' Also: ' + lic) if lic else '')
	res = {'json': {'gateway': _gwinfo(), 'root': root or '(all providers)', 'provider_kinds': kinds or None, 'resolved_roots': roots if root and not root.startswith('[') else None, 'providers': providers or None, 'count': len(out), 'complete': len(out) < limit, 'tags': out}}
	if lic: res['json']['licence_warning'] = lic
	if any(str(v).startswith('remote') for v in kinds.values()):
		loc = [k for k, v in kinds.items() if v == 'local']; rem = [k for k, v in kinds.items() if v != 'local']
		res['json']['provider_note'] = ('THIS gateway\'s own tags are in %s. %s mirror tags OWNED BY ANOTHER GATEWAY (Gateway Network). '
			'When asked how many machines this gateway or site has, or what is down on it, answer from %s only; '
			'never add the mirrored machines into this site\'s totals - mention them separately as the other gateway\'s.') % (', '.join(loc), ', '.join(rem), ', '.join(loc))
	if len(out) >= limit:
		res['json']['warning'] = 'INCOMPLETE: stopped at limit=%d tags; more tags exist under %s. Do not draw conclusions about the whole gateway from this list - raise limit (max 20000) or browse folder by folder.' % (limit, root or 'the providers')
	return res

def _gwinfo():
	# The gateway's own clock settings: plant-local days and shifts must be computed in THIS time zone.
	from java.util import TimeZone
	tz = TimeZone.getDefault()
	now = system.date.toMillis(system.date.now())
	off = tz.getOffset(now) / 60000
	return {'version': str(system.util.getVersion()), 'timezone': str(tz.getID()), 'started': _started(), 'licence': _licence(),
		'utc_offset': '%s%02d:%02d' % ('+' if off >= 0 else '-', abs(off) // 60, abs(off) % 60),
		'note': 'Timestamps from this connector are UTC epoch ms; the plant-local day, shifts and wall-clock times are in this time zone. '
			'Ignition stamps values with the time it first read them after start-up: a value timestamp (t) within a few minutes after "started" '
			'means the value has held since at least the restart - durations from it are lower bounds ("at least"); check_tag_data_quality shows Bad/no-data periods.'}

def _kinds():
	# Which tag providers are this gateway's own and which mirror another gateway (remote / Gateway Network).
	out = {}
	try:
		from com.inductiveautomation.ignition.gateway import IgnitionGateway
		tm = IgnitionGateway.get().getTagManager()
		names = [str(r['fullPath']).strip('[]') for r in system.tag.browse('').getResults()]
		for n in names:
			if n.lower() == 'system': continue
			p = tm.getTagProvider(n)
			c = (str(type(p)) + ' ' + str(p) if p is not None else '').lower()
			out['[' + n + ']'] = 'remote (Gateway Network)' if ('gan' in c or 'remote' in c) else 'local'
	except:
		import sys
		out['_error'] = str(sys.exc_info()[1])[:200]
	return out
