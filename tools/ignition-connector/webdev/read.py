def doGet(request, session):
	# GET ?paths=a,b  -> current value, quality and timestamp of each tag
	if not _authed(request): return _deny(request)
	paths = [s for s in (_p(request, 'paths', '') or '').split(',') if s][:500]
	res = system.tag.readBlocking(paths) if paths else []
	return {'json': {'values': [{'tag': p, 'v': _jv(r.value), 'q': str(r.quality.getName()), 't': system.date.toMillis(r.timestamp) if r.timestamp else None} for p, r in zip(paths, res)]}}
