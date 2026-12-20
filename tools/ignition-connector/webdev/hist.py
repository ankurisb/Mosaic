def doGet(request, session):
	# GET ?paths=a[,b]&start=ms&end=ms[&mode=raw|agg][&max_points=N][&interval_s=S&agg=Average]
	# Raw reads are cut to max_points with an exact continuation (start of the next page), never silently.
	if not _authed(request): return _deny(request)
	paths = [s for s in (_p(request, 'paths', '') or '').split(',') if s][:20]
	start = long(_p(request, 'start')); end = long(_p(request, 'end'))
	mode = _p(request, 'mode', 'raw')
	maxp = max(1, min(int(_p(request, 'max_points', '10000')), 100000))
	t = system.date.toMillis(system.date.now())
	if not paths or end <= start:
		request['servletResponse'].setStatus(400)
		return {'json': {'error': 'paths, start and end (ms, end > start) are required'}}
	if mode == 'agg':
		iv = max(1, int(_p(request, 'interval_s', '3600'))) * 1000L
		agg = _p(request, 'agg', 'SimpleAverage')
		buckets = int((end - start + iv - 1) / iv)
		stop = end; complete = True
		if buckets > maxp:
			buckets = maxp; stop = start + maxp * iv; complete = False
		ds = system.tag.queryTagHistory(paths=paths, startDate=system.date.fromMillis(start), endDate=system.date.fromMillis(stop),
			returnSize=buckets, aggregationMode=agg, returnFormat='Wide')
		warnings = []
		if agg == 'Average' and ds.getRowCount() > 1:
			# Ignition 8.3.11 Core Historian: the time-weighted Average comes back 0.0 for EVERY bucket once the
			# window holds a few million raw points (seen at 2.6M; fine at 0.6M). Detect it and fall back.
			for c in range(len(paths)):
				vals = [ds.getValueAt(r, c + 1) for r in xrange(ds.getRowCount())]
				if vals and all(v == 0 for v in vals if v is not None):
					mx = system.tag.queryTagHistory(paths=[paths[c]], startDate=system.date.fromMillis(start), endDate=system.date.fromMillis(stop),
						returnSize=buckets, aggregationMode='Maximum', returnFormat='Wide')
					if any((mx.getValueAt(r, 1) or 0) != 0 for r in xrange(mx.getRowCount())):
						ds = system.tag.queryTagHistory(paths=paths, startDate=system.date.fromMillis(start), endDate=system.date.fromMillis(stop),
							returnSize=buckets, aggregationMode='SimpleAverage', returnFormat='Wide')
						agg = 'SimpleAverage'
						warnings.append('Ignition returned 0 for every time-weighted Average bucket although the data is not zero (a historian bug on large windows); these are SimpleAverage values instead.')
						break
		hist = []
		for c, p in enumerate(paths):
			hist.append({'tag': p, 'values': [{'t': system.date.toMillis(ds.getValueAt(r, 0)), 'v': _jv(ds.getValueAt(r, c + 1))} for r in xrange(ds.getRowCount())]})
		res = {'mode': 'agg', 'aggregation': agg, 'interval_s': iv / 1000, 'history': hist, 'query_ms': system.date.toMillis(system.date.now()) - t}
		if warnings: res['warnings'] = warnings
		res['completeness'] = {'complete': complete, 'returned': ds.getRowCount(), 'limit': maxp}
		if not complete:
			res['completeness']['reasons'] = ['max_points']
			res['completeness']['continuation'] = {'start': stop}
		return {'json': res}
	# raw: size the time window from the observed density so one page never loads the whole range
	budget = maxp
	rows = []; probe = start
	for span in (600000, 3600000, 21600000, 86400000, 604800000):
		probe = min(end, start + span)
		rows = _rows(paths, start, probe)
		if rows or probe >= end: break
	stop = probe
	if rows and probe < end:
		rate = len(rows) / float(probe - start)        # rows per ms across all paths
		win = long(max(60000, (budget * 1.05) / rate))
		if start + win > probe:
			stop = min(end, start + win)
			rows = _rows(paths, start, stop)
	rows.sort(key=lambda r: r[1])
	if len(rows) > MAX_LOAD: rows = rows[:MAX_LOAD]
	complete = True; nxt = None; reasons = []
	if len(rows) > budget:
		cut = rows[budget - 1][1]
		rows = [r for r in rows if r[1] <= cut]
		complete = False; nxt = cut + 1; reasons.append('max_points')
	elif stop < end:
		complete = False; nxt = stop; reasons.append('time_window')
	by = {}
	for p in paths: by[p] = []
	for (p, ts, v, q) in rows:
		key = p if p in by else ([k for k in paths if k.endswith(p) or p.endswith(k.split(']')[-1])] or [p])[0]
		by.setdefault(key, []).append({'t': ts, 'v': v, 'q': _qname(q)})
	res = {'mode': 'raw', 'history': [{'tag': p, 'values': by.get(p, [])} for p in paths], 'query_ms': system.date.toMillis(system.date.now()) - t,
		'completeness': {'complete': complete, 'returned': len(rows), 'limit': maxp, 'window_end': stop}}
	if not complete:
		res['completeness']['reasons'] = reasons
		res['completeness']['continuation'] = {'start': nxt}
	return {'json': res}

MAX_LOAD = 250000   # never pull more rows than this into gateway memory for one request

def _rows(paths, a, b, **kw):
	ds = system.tag.queryTagHistory(paths=paths, startDate=system.date.fromMillis(a), endDate=system.date.fromMillis(b), returnFormat='Tall', **kw)
	out = []
	for r in xrange(ds.getRowCount()):
		out.append((str(ds.getValueAt(r, 0)), system.date.toMillis(ds.getValueAt(r, 3)), _jv(ds.getValueAt(r, 1)), ds.getValueAt(r, 2)))
	return out

def _qname(q):
	# Tall history datasets carry legacy OPC quality ints: 192+ Good, 64-191 Uncertain, below 64 Bad.
	try:
		n = int(q)
	except:
		s = str(q)
		return 'Good' if s.lower().startswith('good') else ('Uncertain' if s.lower().startswith('uncertain') else 'Bad')
	if n >= 192: return 'Good'
	if n >= 64: return 'Uncertain'
	return 'Bad'
