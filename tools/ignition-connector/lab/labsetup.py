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
	if op == 'device':
		props = {'HostName': b.get('host'), 'Port': int(b.get('port', 502))}
		try:
			system.device.addDevice(deviceType='ModbusTcp', deviceName=b['name'], deviceProps=props)
		except Exception as e:
			return {'json': {'error': str(e)}}
		return {'json': {'ok': True}}
	if op == 'datasource':
		try:
			system.db.addDatasource(jdbcDriver=b.get('driver', 'MariaDB'), name=b['name'], description='Mosaic lab', connectUrl=b['url'],
				username=b['user'], password=b['password'], validationQuery='SELECT 1', maxConnections=8)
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
		udt = {'name': 'Machine', 'tagType': 'UdtType', 'parameters': {'Device': {'dataType': 'String', 'value': 'plantsim'}, 'Unit': {'dataType': 'Integer', 'value': 1}},
			'tags': [state, mem('DowntimeReason', 'HRUS2', 'Int2'), mem('PartCount', 'HRUI3', 'Int8'), mem('GoodCount', 'HRUI5', 'Int8'),
				temp, vib, energy, mem('AlarmBits', 'HRUS11', 'Int2')]}
		r = system.tag.configure(prov + '_types_', [udt], 'o')
		return {'json': {'ok': True, 'result': [str(x) for x in r]}}
	if op == 'instances':
		prov = '[' + b.get('provider', 'default') + ']'
		root = b.get('root', 'Plant')
		by = {}
		for m in b['machines']:
			by.setdefault((m['plant'], m['line']), []).append({'name': m['name'], 'tagType': 'UdtInstance', 'typeId': 'Machine',
				'parameters': {'Device': b.get('device', 'plantsim'), 'Unit': int(m['unit'])}})
		res = []
		for (plant, line), inst in sorted(by.items()):
			res += [str(x) for x in system.tag.configure(prov + root + '/' + plant + '/' + line, inst, 'o')]
		return {'json': {'ok': True, 'n': len(res), 'bad': [x for x in res if 'Good' not in x][:10]}}
	request['servletResponse'].setStatus(400)
	return {'json': {'error': 'unknown op'}}
