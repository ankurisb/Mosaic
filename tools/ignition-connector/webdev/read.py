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
	exp = sorted(set(str(v['tag']).split(']')[0] + ']' for v in vals if 'trialexpired' in str(v.get('q', '')).lower()))
	if exp:
		out['licence_warning'] = ('Values from provider(s) %s carry quality Bad_TrialExpired: the trial/licence of the gateway that OWNS those tags has expired '
			'(for a remote/Gateway Network provider that is the other gateway, not this one). Values are frozen; report a licence problem, not machines offline.') % ', '.join(exp)
	ln = _licence_note(_licence())
	if ln: out['licence_warning'] = ln + ((' Also: ' + out['licence_warning']) if out.get('licence_warning') else '')
	return {'json': out}
