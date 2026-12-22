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
	if mode == 'scan':
		return {'json': _scan(request, paths[:5], start, end, t)}
	if mode == 'agg':
		iv = max(1, int(_p(request, 'interval_s', '3600'))) * 1000L
		agg = _p(request, 'agg', 'SimpleAverage')
		buckets = int((end - start + iv - 1) / iv)
		stop = end; complete = True
		if buckets > maxp:
			buckets = maxp; stop = start + maxp * iv; complete = False
		ds = system.tag.queryTagHistory(paths=paths, startDate=system.date.fromMillis(start), endDate=system.date.fromMillis(stop),
			returnSize=buckets, aggregationMode=agg, returnFormat='Wide', noInterpolation=True)
		warnings = []
		if agg == 'Average' and ds.getRowCount() > 1:
			# Ignition 8.3.11 Core Historian: the time-weighted Average comes back 0.0 for EVERY bucket once the
			# window holds a few million raw points (seen at 2.6M; fine at 0.6M). Detect it and fall back.
			for c in range(len(paths)):
				vals = [ds.getValueAt(r, c + 1) for r in xrange(ds.getRowCount())]
				if vals and all(v == 0 for v in vals if v is not None):
					mx = system.tag.queryTagHistory(paths=[paths[c]], startDate=system.date.fromMillis(start), endDate=system.date.fromMillis(stop),
						returnSize=buckets, aggregationMode='Maximum', returnFormat='Wide', noInterpolation=True)
					if any((mx.getValueAt(r, 1) or 0) != 0 for r in xrange(mx.getRowCount())):
						ds = system.tag.queryTagHistory(paths=paths, startDate=system.date.fromMillis(start), endDate=system.date.fromMillis(stop),
							returnSize=buckets, aggregationMode='SimpleAverage', returnFormat='Wide', noInterpolation=True)
						agg = 'SimpleAverage'
						warnings.append('Ignition returned 0 for every time-weighted Average bucket although the data is not zero (a historian bug on large windows); these are SimpleAverage values instead.')
						break
		# Ignition (8.1 SQL historian; noInterpolation does not stop it) fills a bucket with NO stored samples
		# with a value interpolated between the samples either side — 19 empty days read as a smooth decline.
		# A Count query over the same buckets is exact (0 = empty), so those buckets are returned as null.
		cnt = None
		if agg not in ('Count', 'CountOn', 'CountOff', 'DurationOn', 'DurationOff'):
			cnt = system.tag.queryTagHistory(paths=paths, startDate=system.date.fromMillis(start), endDate=system.date.fromMillis(stop),
				returnSize=buckets, aggregationMode='Count', returnFormat='Wide')
			if cnt.getRowCount() != ds.getRowCount(): cnt = None
		hist = []; emptied = 0
		for c, p in enumerate(paths):
			vals = []
			for r in xrange(ds.getRowCount()):
				v = _jv(ds.getValueAt(r, c + 1))
				if cnt is not None and not (cnt.getValueAt(r, c + 1) or 0):
					if v is not None: emptied += 1
					v = None
				vals.append({'t': system.date.toMillis(ds.getValueAt(r, 0)), 'v': v})
			hist.append({'tag': p, 'values': vals})
		_units(hist)
		if emptied: warnings.append('%d bucket(s) hold no stored samples and are returned as null (the historian would otherwise interpolate across the gap).' % emptied)
		res = {'mode': 'agg', 'aggregation': agg, 'interval_s': iv / 1000, 'history': hist, 'query_ms': system.date.toMillis(system.date.now()) - t}
		if warnings: res['warnings'] = warnings
		res['completeness'] = {'complete': complete, 'returned': ds.getRowCount(), 'limit': maxp}
		if not complete:
			res['completeness']['reasons'] = ['max_points']
			res['completeness']['continuation'] = {'start': stop}
		_dbstate(res)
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
	hl = [{'tag': p, 'values': by.get(p, [])} for p in paths]
	_units(hl)
	res = {'mode': 'raw', 'history': hl, 'query_ms': system.date.toMillis(system.date.now()) - t,
		'completeness': {'complete': complete, 'returned': len(rows), 'limit': maxp, 'window_end': stop}}
	if not complete:
		res['completeness']['reasons'] = reasons
		res['completeness']['continuation'] = {'start': nxt}
	_dbstate(res)
	return {'json': res}

def _units(hist):
	# Engineering unit of each tag (e.g. mm/s), so answers built from history alone can name it.
	try:
		qv = system.tag.readBlocking([h['tag'] + '.engUnit' for h in hist])
		for h, q in zip(hist, qv):
			u = q.value
			if u is not None and str(u).strip(): h['unit'] = str(u)
	except:
		pass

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

SCAN_WINDOW = 21600000      # 6 h of history per query keeps memory bounded on 1 s tags
SCAN_BUDGET_MS = 100000     # stop and return a continuation rather than run past the web timeout

def _scan(request, paths, start, end, t0):
	# Data-quality scan done inside the gateway: bad/uncertain runs and gaps, from the RAW quality of
	# every sample. Ignition's PctBad/PctGood aggregates do not reflect stored quality (8.3.11), and
	# shipping millions of raw points out to find two hours of Bad data is the wrong trade.
	gap_s = float(_p(request, 'max_gap_s', '0') or 0)
	out = []; complete = True; resume = None
	for p in paths:
		r = {'tag': p, 'samples': 0, 'good': 0, 'bad': 0, 'uncertain': 0, 'bad_periods': [], 'gaps': []}
		steps = []; thr = gap_s * 1000 if gap_s > 0 else None
		prev = None; run = None; w = start
		while w < end:
			if system.date.toMillis(system.date.now()) - t0 > SCAN_BUDGET_MS:
				complete = False; resume = w; break
			b = min(end, w + SCAN_WINDOW)
			ds = system.tag.queryTagHistory(paths=[p], startDate=system.date.fromMillis(w), endDate=system.date.fromMillis(b), returnSize=-1, returnFormat='Tall')
			n = ds.getRowCount()
			for i in xrange(n):
				ts = system.date.toMillis(ds.getValueAt(i, 3))
				if ts >= b and b < end: continue
				if prev is not None and ts <= prev: continue
				q = ds.getValueAt(i, 2)
				try: qi = int(q)
				except: qi = 192 if str(q).lower().startswith('good') else 0
				cls = 'Good' if qi >= 192 else ('Uncertain' if qi >= 64 else 'Bad')
				if prev is not None:
					d = ts - prev
					if thr is None:
						if len(steps) < 2000: steps.append(d)
						if len(steps) == 2000:
							s2 = sorted(steps); thr = max(10000, 5 * s2[1000])
					elif d > thr and len(r['gaps']) < 200:
						r['gaps'].append({'from': prev, 'to': ts, 'seconds': d / 1000})
				r['samples'] += 1
				if cls == 'Good':
					r['good'] += 1
					if run:
						if len(r['bad_periods']) < 200: r['bad_periods'].append(run)
						run = None
				else:
					r['bad' if cls == 'Bad' else 'uncertain'] += 1
					if run and run['quality'] == cls: run['to'] = ts; run['samples'] += 1
					else:
						if run and len(r['bad_periods']) < 200: r['bad_periods'].append(run)
						run = {'from': ts, 'to': ts, 'samples': 1, 'quality': cls}
				prev = ts
			w = b
		if run and len(r['bad_periods']) < 200: r['bad_periods'].append(run)
		if thr is None and steps:
			s2 = sorted(steps); thr = max(10000, 5 * s2[len(s2) // 2])
		r['gap_threshold_s'] = (thr or 0) / 1000
		if steps:
			s2 = sorted(steps); r['typical_interval_s'] = s2[len(s2) // 2] / 1000.0
		if prev is not None and complete and thr and end - prev > thr:
			r['gaps'].append({'from': prev, 'to': end, 'seconds': (end - prev) / 1000, 'note': 'no data up to the end of the window'})
		out.append(r)
		if not complete: break
	res = {'mode': 'scan', 'results': out, 'query_ms': system.date.toMillis(system.date.now()) - t0,
		'completeness': {'complete': complete, 'returned': len(out)}}
	if not complete:
		res['completeness']['reasons'] = ['time_budget']
		res['completeness']['continuation'] = {'start': resume}
	_dbstate(res)
	return res

def _dbstate(res):
	# Ignition returns EMPTY history (no error) when the historian's database is down. When nothing came back,
	# report the gateway's database connections so "no data" and "historian unreachable" are told apart.
	try:
		hs = res.get('history') or []
		if any(h.get('values') and any(v.get('v') is not None for v in h['values']) for h in hs): return
		if any((r.get('samples') or r.get('total') or 0) for r in (res.get('results') or [])): return
		ln = _licence_note(_licence())
		if ln: res['licence_warning'] = 'No history returned. ' + ln
		info = system.db.getConnections()   # all datasources (getConnectionInfo() covers only the project default)
		dbs = []
		for r in range(info.getRowCount()):
			dbs.append({'name': str(info.getValueAt(r, 'Name')), 'status': str(info.getValueAt(r, 'Status'))})
		res['database_connections'] = dbs
		bad = [d['name'] for d in dbs if d['status'].lower() not in ('valid', 'connected')]
		if bad:
			res['warning_db'] = 'No history returned, and these gateway database connections are NOT healthy: %s. SQL-historian data stored there is unreachable right now (Ignition returns empty results, not an error); it is not evidence that nothing happened.' % ', '.join(bad)
	except:
		import sys
		res['database_connections_error'] = str(sys.exc_info()[1])[:300]
