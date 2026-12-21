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
		if st and t and t <= st + 180000: d['sinceGatewayStart'] = True
		vals.append(d)
	out = {'values': vals, 'gateway_started': st}
	if any(v.get('sinceGatewayStart') for v in vals):
		out['note'] = ('Values marked sinceGatewayStart have not changed since the gateway last started (gateway_started): Ignition stamps values '
			'with the time it first read them after start-up, so the real "since" is at or before then - durations are lower bounds ("at least").')
	if any('trialexpired' in str(v.get('q', '')).lower() for v in vals):
		out['licence_warning'] = 'This gateway\'s trial/licence has EXPIRED: values are frozen (quality Bad_TrialExpired). Report this as a licence problem, not as machines being offline.'
	return {'json': out}
