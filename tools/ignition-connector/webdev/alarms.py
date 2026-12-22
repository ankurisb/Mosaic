def doGet(request, session):
	# GET ?mode=status|journal&source=*Plant/CHE*&priority=High&state=ActiveUnacked&start=ms&end=ms&journal=Name&limit=N
	# status : the gateway's live alarm table (active, and recently cleared/acknowledged still held in memory)
	# journal: alarm history from an alarm journal (events with their times), newest first, cut at limit with a
	#          continuation (end time for the next page)
	if not _authed(request): return _deny(request)
	mode = _p(request, 'mode', 'status')
	src = _p(request, 'source')
	pri = _p(request, 'priority')
	st = _p(request, 'state')
	limit = max(1, min(int(_p(request, 'limit', '1000')), 10000))
	sources = [src] if src else None
	pris = [p for p in pri.split(',')] if pri else None
	# Accept natural words as well as Ignition's names: "Active" -> both active states, etc.
	SYN = {'active': ['ActiveUnacked', 'ActiveAcked'], 'cleared': ['ClearUnacked', 'ClearAcked'], 'clear': ['ClearUnacked', 'ClearAcked'],
		'unacked': ['ActiveUnacked', 'ClearUnacked'], 'unacknowledged': ['ActiveUnacked', 'ClearUnacked'], 'acked': ['ActiveAcked', 'ClearAcked'], 'acknowledged': ['ActiveAcked', 'ClearAcked'],
		'activeunacked': ['ActiveUnacked'], 'activeunacknowledged': ['ActiveUnacked'], 'activeacked': ['ActiveAcked'], 'activeacknowledged': ['ActiveAcked'],
		'clearunacked': ['ClearUnacked'], 'clearedunacknowledged': ['ClearUnacked'], 'clearunacknowledged': ['ClearUnacked'], 'clearacked': ['ClearAcked'], 'clearedacknowledged': ['ClearAcked'], 'clearacknowledged': ['ClearAcked']}
	states = None
	if st:
		states = []
		for x in st.split(','):
			k = x.strip().replace(' ', '').replace('_', '').lower()
			if not k: continue
			if k not in SYN:
				request['servletResponse'].setStatus(400)
				return {'json': {'error': 'unknown alarm state %r' % x, 'accepted': ['Active', 'Cleared', 'Unacknowledged', 'Acknowledged', 'ActiveUnacked', 'ActiveAcked', 'ClearUnacked', 'ClearAcked']}}
			for v in SYN[k]:
				if v not in states: states.append(v)
	PRI = {'diagnostic': 'Diagnostic', 'low': 'Low', 'medium': 'Medium', 'high': 'High', 'critical': 'Critical'}
	if pris:
		bad = [p for p in pris if p.strip().lower() not in PRI]
		if bad:
			request['servletResponse'].setStatus(400)
			return {'json': {'error': 'unknown priority %r' % bad[0], 'accepted': sorted(PRI.values())}}
		pris = [PRI[p.strip().lower()] for p in pris]
	def row(e):
		d = {'id': str(e.getId()), 'source': str(e.getSource()), 'displayPath': str(e.getDisplayPath() or ''), 'name': str(e.getName()),
			'priority': str(e.getPriority()), 'state': str(e.getState())}
		for k, g in (('activeTime', 'getActiveData'), ('clearedTime', 'getClearedData'), ('ackTime', 'getAckData')):
			try:
				x = getattr(e, g)()
				if x is not None: d[k] = long(x.getTimestamp())
			except:
				pass
		try:
			v = e.get(_EVT_VALUE) if _EVT_VALUE is not None else None
			if v is not None: d['eventValue'] = _jv(v)
		except:
			pass
		return d
	if mode == 'status':
		res = system.alarm.queryStatus(source=sources, priority=pris, state=states, includeShelved=True)
		rows = [row(e) for e in res]
		# Active first, then newest first: a limit must not fill up with old cleared events.
		rows.sort(key=lambda r: (0 if str(r.get('state', '')).startswith('Active') else 1, -(r.get('activeTime') or 0)))
		out = rows[:limit]
		_since(out)
		return {'json': {'mode': 'status', 'count': len(out), 'total': len(rows), 'active': sum(1 for r in rows if str(r.get('state', '')).startswith('Active')),
			'complete': len(rows) <= limit, 'alarms': out,
			'note': 'activeTime is when the ALARM became active, which lags the real condition by the alarm\'s on-delay (onDelaySeconds). '
				'For how long a condition (e.g. machine down) has lasted, use sourceValueSince: when the source tag took its current value. '
				'If a row has dataGaps (sinceReliable false): since_is_lower_bound = the condition was already present when data resumed after a restart or outage, '
				'so the true duration is LONGER than measured (say "at least"); gaps_inside = the gateway had no good data for part of the span. '
				'Say so and give the gap; never present such a duration as clean.', 'gateway_started': _started(),
			'licence_warning': _licence_note(_licence())}}
	if mode == 'journal':
		start = long(_p(request, 'start')); end = long(_p(request, 'end'))
		journal = _p(request, 'journal')
		kw = {'startDate': system.date.fromMillis(start), 'endDate': system.date.fromMillis(end), 'source': sources, 'priority': pris, 'state': states, 'includeData': True}
		if journal: kw['journalName'] = journal
		try:
			res = system.alarm.queryJournal(**kw)
		except:
			# Jython: Java exceptions (IllegalArgumentException: "No alarm journal profile specified") are not
			# caught by 'except Exception' — catch everything and say what it means.
			import sys
			ex = sys.exc_info()[1]
			msg = str(ex)
			request['servletResponse'].setStatus(400)
			if 'No alarm journal profile' in msg:
				return {'json': {'error': 'No alarm journal is configured on this gateway, so there is no alarm history. Use query_alarms for the current alarm table (recent events only).', 'no_journal': True}}
			return {'json': {'error': 'alarm journal query failed: %s' % msg, 'hint': 'Pass journal=<name> if the gateway has several journals.'}}
		rows = [row(e) for e in res]
		rows.sort(key=lambda r: r.get('activeTime') or r.get('clearedTime') or 0, reverse=True)
		complete = len(rows) <= limit
		out = rows[:limit]
		page = {'mode': 'journal', 'count': len(out), 'complete': complete, 'alarms': out}
		if not complete:
			last = min(r.get('activeTime') or end for r in out)
			page['continuation'] = {'end': last}
		return {'json': page}
	request['servletResponse'].setStatus(400)
	return {'json': {'error': 'mode must be status or journal'}}

def _since(rows):
	# For active alarms: the source tag's current value and since when it has held it, plus the alarm's
	# on-delay when the gateway exposes it. Source format: prov:default:/tag:Plant/X/State:/alm:Machine down
	import re
	act = [r for r in rows if str(r.get('state', '')).startswith('Active')][:500]
	tags, dl = [], []
	for r in act:
		m = re.match(r'prov:([^:]+):/tag:(.*):/alm:(.*)$', r.get('source', ''))
		if not m: continue
		r['_tag'] = '[%s]%s' % (m.group(1), m.group(2))
		r['_dl'] = '%s/Alarms/%s.TimeOnDelaySeconds' % (r['_tag'], m.group(3))
		tags.append(r['_tag']); dl.append(r['_dl'])
	if not tags: return
	try:
		vals = system.tag.readBlocking(tags + dl)
	except:
		vals = None
	n = len(tags); i = 0
	for r in act:
		if '_tag' not in r: continue
		if vals is not None:
			v = vals[i]; d = vals[n + i]
			if v.quality.isGood():
				r['sourceValue'] = _jv(v.value)
				if v.timestamp: r['sourceValueSince'] = system.date.toMillis(v.timestamp)
			else:
				r['sourceQuality'] = str(v.quality.getName())
			if d.quality.isGood() and d.value is not None:
				try: r['onDelaySeconds'] = float(d.value)
				except: pass
		i += 1
		del r['_tag']; del r['_dl']
	# Was the condition really continuous since sourceValueSince? Flag data gaps (no good data / restart).
	now = system.date.toMillis(system.date.now())
	since = {}
	for r in act:
		m = re.match(r'prov:([^:]+):/tag:(.*):/alm:(.*)$', r.get('source', ''))
		if m and r.get('sourceValueSince'): since['[%s]%s' % (m.group(1), m.group(2))] = r['sourceValueSince']
	gaps = _gaps(since, now)
	for r in act:
		m = re.match(r'prov:([^:]+):/tag:(.*):/alm:(.*)$', r.get('source', ''))
		g = gaps.get('[%s]%s' % (m.group(1), m.group(2))) if m else None
		if g:
			r['dataGaps'] = g
			r['sinceReliable'] = False
		elif m and not r.get('sourceValueSince'):
			r['sinceReliable'] = False
			q = r.get('sourceQuality', '')
			why = ' (quality %s%s)' % (q, ': that gateway\'s trial/licence has expired' if 'trialexpired' in q.lower() else '') if q else ''
			r['dataGaps'] = {'unknown': 'the source tag has no good current value%s, so how long this has lasted is unknown' % why}

try:
	from com.inductiveautomation.ignition.common.alarming.config import CommonAlarmProperties as _CAP
	_EVT_VALUE = _CAP.EventValue
except:
	_EVT_VALUE = None
