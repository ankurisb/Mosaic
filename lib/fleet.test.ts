import { describe, it, expect } from 'vitest'
import { FLEET_READ_TOOLS, DATA_DISCOVERY_GUIDE, PLANNER_RULES, makeFleetBudget, perSubagentCap } from './fleet'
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
  it('splits the fleet budget fairly so later sub-agents are not starved', () => {
    expect(perSubagentCap(36, 6, 6)).toBe(6)
    expect(perSubagentCap(36, 9, 6)).toBe(4)
    expect(perSubagentCap(10, 8, 6)).toBe(3)   // floor of 3 so every sub-agent can do something
    expect(perSubagentCap(36, 2, 6)).toBe(6)   // never above the per-sub-agent ceiling
  })
  it('planner rules forbid synthesis sub-tasks and ids in briefs', () => {
    expect(PLANNER_RULES).toMatch(/never create a "synthesis"/)
    expect(PLANNER_RULES).toMatch(/never put ids/)
  })
})

import { parseFleetPlan, windowDirective, windowPlannerRules } from './fleet'
describe('lead-directed window', () => {
  it('parses object plans with a window and clamps it to the last complete day', () => {
    const p = parseFleetPlan('{"window":{"from":"2026-12-01","to":"2026-12-15","why":"last two weeks"},"subtasks":[{"title":"a","brief":"b"},{"title":"c"}]}', '2026-12-15')
    expect(p.window).toEqual({ from: '2026-12-01', to: '2026-12-14', why: 'last two weeks' })
    expect(p.subtasks).toEqual([{ title: 'a', brief: 'b' }, { title: 'c', brief: 'c' }])
  })
  it('accepts a bare array plan (no window) and a null window', () => {
    expect(parseFleetPlan('[{"title":"x","brief":"y"}]', '2026-12-15')).toEqual({ window: null, subtasks: [{ title: 'x', brief: 'y' }] })
    expect(parseFleetPlan('{"window":null,"subtasks":[{"title":"x"}]}', '2026-12-15').window).toBeNull()
    expect(parseFleetPlan('garbage', '2026-12-15')).toEqual({ window: null, subtasks: [] })
  })
  it('rejects malformed dates and tells sub-agents the exact window', () => {
    expect(parseFleetPlan('{"window":{"from":"last week","to":"now"},"subtasks":[]}', '2026-12-15').window).toBeNull()
    expect(windowDirective({ from: '2026-12-08', to: '2026-12-14', why: 'last week' })).toMatch(/2026-12-08 → 2026-12-14 \(last week\)/)
    expect(windowDirective(null)).toBe('')
    expect(windowPlannerRules('2026-12-15')).toMatch(/Today is 2026-12-15/)
  })
})

describe('plans cut off at the token limit', () => {
  it('keeps every complete sub-task instead of collapsing to one', async () => {
    const { parseFleetPlan } = await import('./fleet')
    const cut = '{"window":{"from":"2026-11-19","to":"2026-12-18","why":"last 30 days"},"subtasks":[{"title":"Plant Ops downtime","brief":"Sum downtime_min by reason"},{"title":"CMMS history","brief":"Work orders on the top machines"},{"title":"Event logs","brief":"Alarms around st'
    const p = parseFleetPlan(cut, '2026-12-19')
    expect(p.subtasks.map(s => s.title)).toEqual(['Plant Ops downtime', 'CMMS history'])
    expect(p.window?.from).toBe('2026-11-19')
  })
  it('briefs are not cut at 400 characters', async () => {
    const { BRIEF_MAX } = await import('./fleet')
    expect(BRIEF_MAX).toBeGreaterThanOrEqual(2000)
  })
})
