// The real Litmus Edge MCP server's 62 tools (litmusautomation/litmus-mcp-server, Dec 2026):
// name, description, argument names. Guards the classifier against the cases it got wrong.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { classifyTool, decideCall, riskyArgsInCall, normalizeDecision } from './mcp-policy'

const raw = JSON.parse(readFileSync(join(__dirname, 'test-fixtures/litmus-mcp-tools.json'), 'utf8')) as Array<[string, string, Record<string, unknown>]>
const tools = raw.map(([name, description, props]) => ({ name, description, input_schema: { type: 'object', properties: props } }))
const cls = Object.fromEntries(tools.map(t => [t.name, classifyTool(t)]))

describe('Litmus Edge MCP — classification', () => {
  it('running containers on the edge is hard-blocked like an OT write (no admin override)', () => {
    expect(cls.run_docker_container_on_litmusedge.cls).toBe('ot_write')
    expect(normalizeDecision('ot_write', 'allow')).toBe('block')
  })
  it('every create/update/delete/set/save/start/stop is a write that needs a person', () => {
    for (const n of ['create_devicehub_device', 'create_devicehub_tag', 'update_devicehub_tag', 'delete_devicehub_tag', 'set_litmusedge_friendly_name',
      'create_digital_twin_model', 'create_digital_twin_instance', 'save_digital_twin_hierarchy', 'start_packet_capture', 'stop_packet_capture', 'litmus_sdk_write']) {
      expect([n, cls[n].cls]).toEqual([n, 'write'])
      expect(normalizeDecision('write', 'allow')).toBe('confirm')
    }
  })
  it('reads stay reads (pre-approvable): lists, history, stats, LEM, SDK read, usage', () => {
    for (const n of ['get_devicehub_devices', 'get_current_value_of_devicehub_tag', 'get_historical_data_from_influxdb', 'query_tag_data', 'get_tag_statistics',
      'lem_list_devices', 'lem_get_license_expiry', 'lem_dashboard_usage', 'litmus_sdk_read', 'get_all_containers_on_litmusedge', 'get_mcp_server_info']) {
      expect([n, cls[n].cls]).toEqual([n, 'read'])
    }
  })
  it('get_mcp_server_info is a read, but upgrade_cli is flagged as a risky argument', () => {
    expect(cls.get_mcp_server_info.risky_args).toEqual(['upgrade_cli'])
  })
  it('nothing is left unknown', () => {
    expect(Object.values(cls).filter(c => c.cls === 'unknown').map(c => c.name)).toEqual([])
  })
})

describe('Litmus Edge MCP — per-call argument checks', () => {
  const base = { known: true, mcpDisabled: false, connectionEnabled: true, globalReadOnly: false, driftPending: false }
  const call = (tool: string, args: Record<string, unknown>, decision: 'allow' | 'confirm' = 'allow', ro = false) => decideCall({
    ...base, globalReadOnly: ro, tool, cls: cls[tool].cls, decision, riskyArgsSet: riskyArgsInCall(tools.find(t => t.name === tool)!.input_schema, args) })
  it('an approved read runs without approval when no risky argument is set', () => {
    expect(call('get_mcp_server_info', {})).toEqual({ ok: true, needsApproval: false })
    expect(call('get_mcp_server_info', { upgrade_cli: false })).toEqual({ ok: true, needsApproval: false })
  })
  it('the same read with upgrade_cli:true goes to a person, and is blocked in read-only mode', () => {
    expect(call('get_mcp_server_info', { upgrade_cli: true })).toEqual({ ok: true, needsApproval: true })
    expect(call('get_mcp_server_info', { upgrade_cli: true }, 'allow', true)).toMatchObject({ ok: false, rule: 'global_read_only' })
  })
  it('user_approved:true set by the model is not approval', () => {
    expect(call('litmus_sdk_write', { function: 'x', user_approved: true }, 'confirm')).toEqual({ ok: true, needsApproval: true })
    // an approval flag the schema never declared is caught too
    expect(call('get_devicehub_devices', { approved: true })).toEqual({ ok: true, needsApproval: true })
  })
})
