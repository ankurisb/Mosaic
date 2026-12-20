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
	providers = []
	if root:
		walk(root, 0)
	else:
		for r in system.tag.browse('').getResults():
			pv = str(r['fullPath'])
			name = pv.strip('[]')
			if name.lower() == 'system': continue
			providers.append(pv if pv.startswith('[') else '[' + pv + ']')
		for pv in providers: walk(pv, 0)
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
	res = {'json': {'gateway': _gwinfo(), 'root': root or '(all providers)', 'providers': providers or None, 'count': len(out), 'complete': len(out) < limit, 'tags': out}}
	if len(out) >= limit:
		res['json']['warning'] = 'INCOMPLETE: stopped at limit=%d tags; more tags exist under %s. Do not draw conclusions about the whole gateway from this list - raise limit (max 20000) or browse folder by folder.' % (limit, root or 'the providers')
	return res

def _gwinfo():
	# The gateway's own clock settings: plant-local days and shifts must be computed in THIS time zone.
	from java.util import TimeZone
	tz = TimeZone.getDefault()
	now = system.date.toMillis(system.date.now())
	off = tz.getOffset(now) / 60000
	return {'version': str(system.util.getVersion()), 'timezone': str(tz.getID()),
		'utc_offset': '%s%02d:%02d' % ('+' if off >= 0 else '-', abs(off) // 60, abs(off) % 60),
		'note': 'Timestamps from this connector are UTC epoch ms; the plant-local day, shifts and wall-clock times are in this time zone.'}
