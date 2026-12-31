import { describe, it, expect } from 'vitest'
import { resolveEntities, scopeNote, plantScopes, isDataQuestion } from './entity-resolve'
import type { GraphNode } from './graph-model'

const n = (source_id: string, kind: string, label: string, source: string): GraphNode =>
  ({ id: `${source_id}:${kind}:${label}`, source_type: 'api', source_id, kind, natural_key: label, label, props: { source }, status: 'active' } as unknown as GraphNode)

const nodes: GraphNode[] = [
  n('ask', 'plant', 'Unit 12', 'ASK Automative'), n('ask', 'asset', 'VMC-101', 'ASK Automative'), n('ask', 'asset', 'VMC-105', 'ASK Automative'),
  n('dev', 'tenant', 'LMAT', 'Dev FactoryOS'), n('dev', 'plant', 'test', 'Dev FactoryOS'), n('dev', 'asset', 'LATHE-A', 'Dev FactoryOS'),
  n('sbx', 'asset', 'CNC-01', 'Sandbox DB (built-in)'), n('sbx', 'asset', 'CNC-02', 'Sandbox DB (built-in)'),
]
const empty = { matches: [], ambiguous: [] }

describe('scope check', () => {
  it('forces a plant question for an unscoped data question (live failure: answered from sandbox)', () => {
    const q = 'What is the average avoidable loss per machine per day?'
    const note = scopeNote(q, resolveEntities(q, nodes), empty, plantScopes(nodes))
    expect(note).toContain('ask_user')
    expect(note).toContain('"Unit 12 · ASK Automative"')
    expect(note).not.toMatch(/id [A-F0-9]{8}/)
    // demo/sandbox is offered last, never first
    expect(note.indexOf('Unit 12')).toBeLessThan(note.indexOf('Demo machines'))
  })
  it('does not ask when the message names a catalog entity', () => {
    const q = 'What was the OEE of VMC-101 on 8 Dec?'
    expect(scopeNote(q, resolveEntities(q, nodes), empty, plantScopes(nodes))).toBe('')
  })
  it('does not ask when an earlier message already set the plant', () => {
    const q = 'and the average downtime per machine?'
    const prior = resolveEntities('show me Unit 12 output', nodes)
    expect(scopeNote(q, resolveEntities(q, nodes), prior, plantScopes(nodes))).toBe('')
  })
  it('does not ask for non-data questions or single-plant installs', () => {
    expect(scopeNote('hello, what can you do?', empty, empty, plantScopes(nodes))).toBe('')
    const one = nodes.filter(x => x.source_id === 'ask')
    expect(scopeNote('average downtime per machine', empty, empty, plantScopes(one))).toBe('')
  })
  it('names plants humanly: skips test-ish plant labels', () => {
    const labels = plantScopes(nodes).map(s => s.label)
    expect(labels).toContain('Dev FactoryOS')         // its only plant is "test" → falls back to the source name
    expect(labels).toContain('Demo machines (sandbox)')
    expect(isDataQuestion('latest tenant added')).toBe(false)
  })
})

describe('scope check: the question already says where to look (gate run 31 Dec)', () => {
  const ask = (q: string) => scopeNote(q, resolveEntities(q, nodes), empty, plantScopes(nodes))
  it('does not ask when the question names a system, a source, or everything', () => {
    expect(ask('Using Maximo, how many work orders are there in total?')).toBe('')
    expect(ask('How many work orders are cancelled across all sites?')).toBe('')
    expect(ask('What is the total downtime for every machine last week?')).toBe('')
    expect(ask('Average OEE in Dev FactoryOS last week?')).toBe('')
    expect(ask('What is the overall scrap rate this month?')).toBe('')
    // Maximo-only subjects (gate run 31 Dec, 1.6.233)
    for (const q of ['How many incidents are open (new, queued or in progress)?', 'How many purchase requisitions are waiting for approval?', 'How many open purchase orders are late, past their required date and not fully received?',
      'How many problems are flagged as known errors?', 'How many assets have a predicted risk score of 80 or more?', 'How many inspection results are still pending or in progress?', 'What was the total labour cost posted to the GL for BEDFORD last month?'])
      expect(ask(q), q).toBe('')
  })
  it('still asks for a plain unscoped number question', () => {
    expect(ask('What was the average downtime per machine yesterday?')).toContain('ask_user')
    expect(ask('How many breakdowns last month?')).toContain('ask_user')
  })
})
