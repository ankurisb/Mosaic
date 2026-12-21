def doGet(request, session):
	# GET ?paths=a,b  -> current value, quality and timestamp of each tag
	if not _authed(request): return _deny(request)
	paths = [s for s in (_p(request, 'paths', '') or '').split(',') if s][:500]
	res = system.tag.readBlocking(paths) if paths else []
	st = _started()
	vals = []
	for p, r in zip(paths, res):
		t = system.date.toMillis(r.timestamp) if r.timestamp else None
		d = {'tag': p, 'v': _jv(r.value), 'q': str(r.quality.getName()), 't': t}
		if st and t and t < st: d['sinceBeforeGatewayStart'] = True
		vals.append(d)
	out = {'values': vals, 'gateway_started': st}
	if any(v.get('sinceBeforeGatewayStart') for v in vals):
		out['note'] = ('Values marked sinceBeforeGatewayStart have not changed since before the gateway last started (gateway_started): '
			'the time since t spans a restart, so it is not a known continuous duration - say so.')
	if any('trialexpired' in str(v.get('q', '')).lower() for v in vals):
		out['licence_warning'] = 'This gateway\'s trial/licence has EXPIRED: values are frozen (quality Bad_TrialExpired). Report this as a licence problem, not as machines being offline.'
	return {'json': out}
