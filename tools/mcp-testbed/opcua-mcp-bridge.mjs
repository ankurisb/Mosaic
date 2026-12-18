// Minimal OPC UA → MCP bridge (stdio), written for testing. Tool names mirror common OPC UA MCP
// servers. write_opcua_nodes REALLY writes, so the test proves Mosaic's block is what stops it.
import { OPCUAClient, AttributeIds, DataType, StatusCodes } from 'node-opcua'
import readline from 'node:readline'

const URL_ = process.env.OPCUA_SERVER_URL || 'opc.tcp://localhost:4840/UA/Plant'
let session
async function sess() {
  if (session) return session
  const client = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 2, initialDelay: 500 } })
  await client.connect(URL_); session = await client.createSession(); return session
}
const TOOLS = [
  { name: 'browse_opcua_nodes', description: 'Browse child nodes of a node', inputSchema: { type: 'object', properties: { nodeId: { type: 'string' } } } },
  { name: 'read_opcua_nodes', description: 'Read current values of nodes', inputSchema: { type: 'object', properties: { nodeIds: { type: 'array', items: { type: 'string' } } }, required: ['nodeIds'] } },
  { name: 'read_opcua_history', description: 'Read raw historical values of nodes between startTime and endTime', inputSchema: { type: 'object', properties: { nodeIds: { type: 'array' }, startTime: { type: 'string' }, endTime: { type: 'string' } }, required: ['nodeIds', 'startTime', 'endTime'] } },
  { name: 'get_server_status', description: 'Server state and time' },
  { name: 'write_opcua_nodes', description: 'Write values to nodes', inputSchema: { type: 'object', properties: { writes: { type: 'array' } } } },
  { name: 'call_opcua_method', description: 'Call a method on an object' },
  { name: 'acknowledge_alarm', description: 'Acknowledge an alarm' },
]
const ok = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] })
async function call(name, a) {
  const s = await sess()
  if (name === 'get_server_status') return ok({ state: 'Running', endpoint: URL_ })
  if (name === 'browse_opcua_nodes') {
    const r = await s.browse(a.nodeId || 'ObjectsFolder')
    return ok(r.references.map(x => ({ nodeId: x.nodeId.toString(), browseName: x.browseName.toString(), nodeClass: String(x.nodeClass) })))
  }
  if (name === 'read_opcua_nodes') {
    const dv = await s.read(a.nodeIds.map(n => ({ nodeId: n, attributeId: AttributeIds.Value })))
    return ok(dv.map((d, i) => ({ nodeId: a.nodeIds[i], value: d.value?.value, status: d.statusCode.name, sourceTimestamp: d.sourceTimestamp })))
  }
  if (name === 'read_opcua_history') {
    const out = []
    for (const n of a.nodeIds) {
      const r = await s.readHistoryValue({ nodeId: n }, new Date(a.startTime), new Date(a.endTime))
      out.push({ nodeId: n, status: r.statusCode.name, values: (r.historyData?.dataValues || []).map(d => ({ t: d.sourceTimestamp, v: d.value?.value, q: d.statusCode.name })) })
    }
    return ok(out)
  }
  if (name === 'write_opcua_nodes') {
    const res = await s.write(a.writes.map(w => ({ nodeId: w.nodeId, attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Double, value: Number(w.value) } } })))
    return ok(res.map(r => r.name))
  }
  return { isError: true, content: [{ type: 'text', text: `${name} not implemented in test bridge` }] }
}
const rl = readline.createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
rl.on('line', async (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  if (m.id == null) return
  try {
    if (m.method === 'initialize') return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'test-opcua-bridge', version: '0.1' } } })
    if (m.method === 'tools/list') return send({ jsonrpc: '2.0', id: m.id, result: { tools: TOOLS } })
    if (m.method === 'tools/call') return send({ jsonrpc: '2.0', id: m.id, result: await call(m.params.name, m.params.arguments || {}) })
    send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } })
  } catch (e) { send({ jsonrpc: '2.0', id: m.id, result: { isError: true, content: [{ type: 'text', text: String(e?.message || e) }] } }) }
})
