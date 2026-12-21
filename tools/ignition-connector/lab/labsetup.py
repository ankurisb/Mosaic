def doPost(request, session):
	# TEMPORARY lab-only endpoint (token-checked, HTTPS). Builds a realistic plant model through Ignition's
	# own scripting API. Removed after setup. Body (JSON):
	#  {"op":"device","name":"plantsim","host":"plantsim","port":5020}
	#  {"op":"udt","provider":"default","historian":"<provider name>","alarms":true}
	#  {"op":"instances","provider":"default","root":"Plant","device":"plantsim","machines":[{"name","plant","line","unit"}]}
	#  {"op":"datasource","name":"plantdb","url":"jdbc:mariadb://...","user":"ignition","password":"..."}  (password piped from a file)
	#  {"op":"info"}
	if not _authed(request): return _deny(request)
	b = _body(request)
	op = b.get('op')
	if op == 'info':
		import java.lang.System as S
		return {'json': {'dataDirs': _data_dirs()[:2], 'version': system.util.getVersion().toString(), 'edition': str(system.util.getProperty('ignition.edition') or ''),
			'tz': S.getProperty('user.timezone'), 'devices': [str(r) for r in system.device.listDevices().getColumnAsList(0)] if hasattr(system, 'device') else None,
			'providers': [str(p) for p in system.tag.browse('').getResults()] if False else None}}
	if op == 'probe':
		# Operator-impact probe: what an HMI sees. Reads every live tag under root N times and reports read
		# latency and value staleness (now - value timestamp) as percentiles.
		import time
		root = b.get('root', '[default]Plant')
		paths = b.get('paths')
		if not paths:
			paths = []
			def walk(p, d):
				if d > 8: return
				for r in system.tag.browse(p).getResults():
					fp = str(r['fullPath'])
					if str(r.get('tagType')) == 'AtomicTag': paths.append(fp)
					elif r['hasChildren']: walk(fp, d + 1)
			walk(root, 0)
		lat = []; stale = []; bad = 0
		for i in range(int(b.get('n', 5))):
			t0 = time.time()
			res = system.tag.readBlocking(paths)
			lat.append((time.time() - t0) * 1000.0)
			now = system.date.toMillis(system.date.now())
			for r in res:
				if not r.quality.isGood(): bad += 1; continue
				if r.timestamp: stale.append(now - system.date.toMillis(r.timestamp))
			time.sleep(float(b.get('gap_s', 0.2)))
		def pct(a, q):
			a = sorted(a)
			return round(a[min(len(a) - 1, int(q * len(a)))], 1) if a else None
		return {'json': {'tags': len(paths), 'reads': len(lat), 'read_ms_p50': pct(lat, 0.5), 'read_ms_p95': pct(lat, 0.95), 'read_ms_max': pct(lat, 1.0),
			'stale_ms_p50': pct(stale, 0.5), 'stale_ms_p95': pct(stale, 0.95), 'stale_ms_max': pct(stale, 1.0), 'bad_reads': bad}}
	if op == 'device':
		props = {'HostName': b.get('host'), 'Port': int(b.get('port', 502))}
		try:
			system.device.addDevice(deviceType='ModbusTcp', deviceName=b['name'], deviceProps=props)
		except Exception as e:
			return {'json': {'error': str(e)}}
		return {'json': {'ok': True}}
	if op == 'datasource':
		try:
			if b.get('replace'):
				try: system.db.removeDatasource(b['name'])
				except: pass
			# props: the driver template's extra connection properties apply when omitted — Ignition's SQL Server
			# template carries databaseName=test, which OVERRIDES the database in the URL.
			system.db.addDatasource(jdbcDriver=b.get('driver', 'MariaDB'), name=b['name'], description='Mosaic lab', connectUrl=b['url'],
				username=b['user'], password=b['password'], props=b.get('props', ''), validationQuery='SELECT 1', maxConnections=8)
		except Exception as e:
			return {'json': {'error': str(e)}}
		return {'json': {'ok': True}}
	if op == 'udt':
		prov = '[' + b.get('provider', 'default') + ']'
		hp = b.get('historian')
		def mem(name, addr, dtype, extra=None):
			t = {'name': name, 'tagType': 'AtomicTag', 'valueSource': 'opc', 'opcServer': 'Ignition OPC UA Server',
				'opcItemPath': {'bindType': 'parameter', 'binding': 'ns=1;s=[{Device}]{Unit}.' + addr}, 'dataType': dtype}
			if hp:
				t.update({'historyEnabled': True, 'historyProvider': hp, 'historicalDeadbandStyle': 'Discrete', 'sampleMode': 'OnChange', 'historyMaxAgeMode': 'Hour', 'historyMaxAge': 1})
			if extra: t.update(extra)
			return t
		analog = lambda db, unit, scale: {'historicalDeadbandStyle': 'Analog', 'historicalDeadband': db, 'engUnit': unit,
			'scaleMode': 'Linear', 'rawLow': 0.0, 'rawHigh': float(scale), 'scaledLow': 0.0, 'scaledHigh': 1.0}
		temp = mem('SpindleTemp', 'HRUS7', 'Float4', analog(0.2, 'degC', 10))
		vib = mem('Vibration', 'HRUS8', 'Float4', analog(0.05, 'mm/s', 100))
		if b.get('alarms'):
			temp['alarms'] = [{'name': 'High temperature', 'mode': 'AboveValue', 'setpointA': 80.0, 'priority': 'High', 'deadband': 1.0}]
			vib['alarms'] = [{'name': 'High vibration', 'mode': 'AboveValue', 'setpointA': 4.0, 'priority': 'Medium', 'deadband': 0.1}]
		state = mem('State', 'HRUS1', 'Int2')
		if b.get('alarms'):
			state['alarms'] = [{'name': 'Machine down', 'mode': 'Equality', 'setpointA': 3.0, 'priority': 'Low', 'activePipeline': '', 'timeOnDelaySeconds': 600}]
		energy = mem('Energy_kWh', 'HRUI9', 'Float8', {'scaleMode': 'Linear', 'rawLow': 0.0, 'rawHigh': 10.0, 'scaledLow': 0.0, 'scaledHigh': 1.0, 'engUnit': 'kWh'})
		udt = {'name': b.get('type', 'Machine'), 'tagType': 'UdtType', 'parameters': {'Device': {'dataType': 'String', 'value': 'plantsim'}, 'Unit': {'dataType': 'Integer', 'value': 1}},
			'tags': [state, mem('DowntimeReason', 'HRUS2', 'Int2'), mem('PartCount', 'HRUI3', 'Int8'), mem('GoodCount', 'HRUI5', 'Int8'),
				temp, vib, energy, mem('AlarmBits', 'HRUS11', 'Int2')]}
		r = system.tag.configure(prov + '_types_', [udt], 'o')
		return {'json': {'ok': True, 'result': [str(x) for x in r]}}
	if op == 'instances':
		prov = '[' + b.get('provider', 'default') + ']'
		root = b.get('root', 'Plant')
		by = {}
		for m in b['machines']:
			by.setdefault((m['plant'], m['line']), []).append({'name': m['name'], 'tagType': 'UdtInstance', 'typeId': b.get('type', 'Machine'),
				'parameters': {'Device': m.get('device') or b.get('device', 'plantsim'), 'Unit': int(m['unit'])}})
		res = []
		for (plant, line), inst in sorted(by.items()):
			res += [str(x) for x in system.tag.configure(prov + root + '/' + plant + '/' + line, inst, 'o')]
		return {'json': {'ok': True, 'n': len(res), 'bad': [x for x in res if 'Good' not in x][:10]}}
	if op == 'dbcheck':
		try:
			return {'json': {'ok': True, 'v': str(system.db.runScalarQuery(b.get('sql', 'SELECT 1'), b['name']))}}
		except:
			import sys
			return {'json': {'error': str(sys.exc_info()[1])[:1500]}}
	if op == 'store':
		# Write historical samples through Ignition's own historian (same writer and partitions as live data).
		# body: historian, provider, series: [{path, t: [ms...], v: [...]}]
		hp = b['historian']; tp = b.get('provider', 'default'); n = 0
		for s in b['series']:
			ts = [system.date.fromMillis(long(t)) for t in s['t']]
			system.tag.storeTagHistory(hp, tp, [s['path']] * len(ts), s['v'], [192] * len(ts), ts)
			n += len(ts)
		return {'json': {'ok': True, 'stored': n}}
	request['servletResponse'].setStatus(400)
	return {'json': {'error': 'unknown op'}}
