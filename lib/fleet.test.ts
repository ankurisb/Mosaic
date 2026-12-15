import { describe, it, expect } from 'vitest'
import { FLEET_READ_TOOLS, DATA_DISCOVERY_GUIDE, makeFleetBudget } from './fleet'
import { SUBAGENT_TOOL_NAMES } from './research'

describe('fleet core', () => {
  it('shares one read-only toolset with discovery + routing, and no writes', () => {
    for (const n of ['check_data_sources', 'list_endpoints', 'list_operations', 'resolve_entity', 'call_api', 'web_search']) expect(FLEET_READ_TOOLS.has(n)).toBe(true)
    for (const n of ['run_code', 'create_alert', 'apply_api_fix', 'build_dashboard', 'save_memory', 'deep_research', 'deep_diagnose']) expect(FLEET_READ_TOOLS.has(n)).toBe(false)
    expect(SUBAGENT_TOOL_NAMES).toBe(FLEET_READ_TOOLS) // Deep Research uses the same set
  })
  it('guide tells sub-agents to discover paths and resolve entities, not guess', () => {
    expect(DATA_DISCOVERY_GUIDE).toMatch(/list_operations/)
    expect(DATA_DISCOVERY_GUIDE).toMatch(/resolve_entity/)
    expect(DATA_DISCOVERY_GUIDE).toMatch(/connection id \(NOT the service id\)/)
  })
  it('reserves tool calls atomically across the fleet and trips on each limit', () => {
    let t = 0
    const f = makeFleetBudget({ max_steps: 3, max_tool_calls: 2, max_minutes: 1, max_cost_usd: 1 }, { input: 0.001, output: 0.002 }, () => t)
    expect(f.reserveTool()).toBe(true); expect(f.reserveTool()).toBe(true); expect(f.reserveTool()).toBe(false)
    expect(f.trip()).toBe('tool_call_limit')
    const g = makeFleetBudget({ max_steps: 2, max_tool_calls: 9, max_minutes: 1, max_cost_usd: 1 }, { input: 0, output: 0 }, () => t)
    g.step(); g.step(); expect(g.trip()).toBe('step_limit')
    const h = makeFleetBudget({ max_steps: 9, max_tool_calls: 9, max_minutes: 1, max_cost_usd: 1 }, { input: 0, output: 0 }, () => t)
    t = 61_000; expect(h.trip()).toBe('time_limit'); t = 0
    const c = makeFleetBudget({ max_steps: 9, max_tool_calls: 9, max_minutes: 1, max_cost_usd: 1 }, { input: 0.01, output: 0.01 }, () => 0)
    c.account({ input_tokens: 60, output_tokens: 50 }); expect(c.trip()).toBe('cost_limit')
  })
})
