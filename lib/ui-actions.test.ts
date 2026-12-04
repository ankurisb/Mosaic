import { describe, it, expect } from 'vitest'
import {
  uiActionTools, runUiAction, UI_ACTION_META, UI_ACTION_NAMES,
  UI_VIEWS, BUILDER_TARGETS, FILTER_OPS, isUiAction, sideEffectOf,
} from './ui-actions'

describe('ui-action tool definitions', () => {
  const tools = uiActionTools()
  const byName = new Map(tools.map(t => [t.name, t]))

  it('defines exactly the seven navigation tools, all with metadata', () => {
    expect(tools.map(t => t.name).sort()).toEqual(
      ['apply_filter', 'highlight', 'open_builder', 'open_dashboard', 'open_query', 'open_view', 'scope_sources'])
    for (const t of tools) expect(UI_ACTION_META[t.name]).toBeTruthy()
    expect(UI_ACTION_NAMES.sort()).toEqual([...tools.map(t => t.name)].sort())
  })

  it('every navigation tool is read-only (writes stay in the existing gated tools)', () => {
    for (const name of UI_ACTION_NAMES) expect(sideEffectOf(name)).toBe('read-only')
  })

  it('each tool has an object input_schema and declares its required fields', () => {
    for (const t of tools) {
      expect(t.input_schema.type).toBe('object')
      expect(Array.isArray((t.input_schema as { required?: unknown[] }).required)).toBe(true)
    }
    // enum tools pin their allowed values to the exported constants
    expect((byName.get('open_view')!.input_schema as any).properties.view.enum).toEqual([...UI_VIEWS])
    expect((byName.get('open_builder')!.input_schema as any).properties.target.enum).toEqual([...BUILDER_TARGETS])
    expect((byName.get('apply_filter')!.input_schema as any).properties.filters.items.properties.op.enum).toEqual([...FILTER_OPS])
  })

  it('isUiAction recognises nav tools and rejects data tools', () => {
    expect(isUiAction('open_view')).toBe(true)
    expect(isUiAction('query_database')).toBe(false)
  })
})

describe('open_view', () => {
  it('emits a navigate intent for a known view', () => {
    const r = runUiAction('open_view', { view: 'dashboards' })
    expect(r.ok).toBe(true)
    expect(r.intent).toEqual({ ui_action: 'open_view', view: 'dashboards' })
  })
  it('rejects an unknown view without emitting an intent', () => {
    const r = runUiAction('open_view', { view: 'billing' })
    expect(r.ok).toBe(false)
    expect(r.intent).toBeUndefined()
    expect(r.error).toMatch(/one of/)
  })
})

describe('open_dashboard', () => {
  it('prefers id, carries name when given', () => {
    expect(runUiAction('open_dashboard', { dashboard_id: 'dash_7' }).intent)
      .toEqual({ ui_action: 'open_dashboard', dashboard_id: 'dash_7' })
    expect(runUiAction('open_dashboard', { name: 'Plant Overview' }).intent)
      .toEqual({ ui_action: 'open_dashboard', name: 'Plant Overview' })
  })
  it('errors when neither id nor name is given', () => {
    expect(runUiAction('open_dashboard', {}).ok).toBe(false)
  })
})

describe('scope_sources — never widens the user\'s data scope', () => {
  it('intersects with allowedSources and reports dropped ids', () => {
    const r = runUiAction('scope_sources',
      { source_ids: ['plant_ops', 'factoryos', 'secret_hr'] },
      { allowedSources: ['plant_ops', 'factoryos', 'prism'] })
    expect(r.ok).toBe(true)
    expect(r.intent).toEqual({ ui_action: 'scope_sources', source_ids: ['plant_ops', 'factoryos'] })
    expect(r.dropped_sources).toEqual(['secret_hr'])
    expect(r.note).toMatch(/outside your access/)
  })

  it('fails closed when every requested source is outside the user scope', () => {
    const r = runUiAction('scope_sources',
      { source_ids: ['secret_hr'] },
      { allowedSources: ['plant_ops'] })
    expect(r.ok).toBe(false)
    expect(r.intent).toBeUndefined()
    expect(r.dropped_sources).toEqual(['secret_hr'])
  })

  it('empty allowedSources means no selection => all allowed (mirrors runTool)', () => {
    const r = runUiAction('scope_sources', { source_ids: ['anything', 'else'] }, { allowedSources: [] })
    expect(r.ok).toBe(true)
    expect(r.intent!.source_ids).toEqual(['anything', 'else'])
    expect(r.dropped_sources).toBeUndefined()
  })

  it('dedupes and drops blanks; errors if nothing valid remains', () => {
    const r = runUiAction('scope_sources', { source_ids: ['a', 'a', '  ', ''] })
    expect(r.intent!.source_ids).toEqual(['a'])
    expect(runUiAction('scope_sources', { source_ids: ['', '  '] }).ok).toBe(false)
    expect(runUiAction('scope_sources', { source_ids: 'plant_ops' as unknown as string[] }).ok).toBe(false)
  })
})

describe('apply_filter', () => {
  it('keeps only valid filters and the time window', () => {
    const r = runUiAction('apply_filter', {
      filters: [
        { field: 'line', op: '=', value: 3 },
        { field: 'bad', op: 'LIKE', value: 'x' },   // invalid op → dropped
        { field: 'nodeless', op: '>' },              // missing value → dropped
      ],
      time_from: '2026-11-01T00:00:00Z',
      time_to: '2026-11-30T23:59:59Z',
    })
    expect(r.ok).toBe(true)
    expect(r.intent!.filters).toEqual([{ field: 'line', op: '=', value: 3 }])
    expect(r.intent!.time_from).toBe('2026-11-01T00:00:00Z')
  })
  it('errors when no valid filter and no time window are given', () => {
    expect(runUiAction('apply_filter', { filters: [{ field: 'x', op: 'LIKE', value: 1 }] }).ok).toBe(false)
    expect(runUiAction('apply_filter', {}).ok).toBe(false)
  })
})

describe('open_builder', () => {
  it('emits the target and optional seed', () => {
    const r = runUiAction('open_builder', { target: 'dashboard', seed: { title: 'Plant Overview' } })
    expect(r.intent).toEqual({ ui_action: 'open_builder', target: 'dashboard', seed: { title: 'Plant Overview' } })
  })
  it('rejects an unknown builder target', () => {
    expect(runUiAction('open_builder', { target: 'spreadsheet' }).ok).toBe(false)
  })
})

describe('open_query — opens the Query Builder on a source and runs', () => {
  it('emits a query intent with the source and optional query', () => {
    expect(runUiAction('open_query', { source_id: 'db1', query: 'SELECT * FROM machines' }).intent)
      .toEqual({ ui_action: 'open_query', source_id: 'db1', query: 'SELECT * FROM machines' })
    // API source: query omitted (the builder runs the connection's configured call)
    expect(runUiAction('open_query', { source_id: 'api1' }).intent)
      .toEqual({ ui_action: 'open_query', source_id: 'api1' })
  })
  it('requires a source_id', () => {
    expect(runUiAction('open_query', {}).ok).toBe(false)
    expect(runUiAction('open_query', { query: 'SELECT 1' }).ok).toBe(false)
  })
  it('cannot query a source outside the user scope (same invariant as scope_sources)', () => {
    const r = runUiAction('open_query', { source_id: 'secret_hr' }, { allowedSources: ['db1', 'api1'] })
    expect(r.ok).toBe(false)
    expect(r.intent).toBeUndefined()
    // within scope is allowed
    expect(runUiAction('open_query', { source_id: 'db1' }, { allowedSources: ['db1', 'api1'] }).ok).toBe(true)
  })
})

describe('highlight', () => {
  it('needs a panel_id or selector and carries a note', () => {
    expect(runUiAction('highlight', { panel_id: 'p1', note: 'empty' }).intent)
      .toEqual({ ui_action: 'highlight', panel_id: 'p1', note: 'empty' })
    expect(runUiAction('highlight', {}).ok).toBe(false)
  })
})

describe('unknown action', () => {
  it('fails safely', () => {
    const r = runUiAction('delete_everything', {})
    expect(r.ok).toBe(false)
    expect(r.intent).toBeUndefined()
  })
})
