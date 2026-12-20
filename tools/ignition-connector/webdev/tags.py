def doGet(request, session):
	# GET ?path=[default]Plant  -> every atomic tag under path (recursive), with history flag, units and current value.
	if not _authed(request): return _deny(request)
	root = _p(request, 'path', '[default]')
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
	walk(root, 0)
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
	return {'json': {'root': root, 'count': len(out), 'complete': len(out) < limit, 'tags': out}}
