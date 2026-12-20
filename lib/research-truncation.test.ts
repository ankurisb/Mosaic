// Live finding (Ignition, 2026-12-20): in a Deep Research breakdown RCA the "temperature/vibration
// drift" sub-agent came back "(no findings)" twice, although it had fetched the data. Its reply was
// cut off by max_tokens mid tool call, and the loop treated the empty text as its final answer.
import { describe, it, expect, vi } from 'vitest'

vi.mock('./audit', () => ({ audit: async () => {}, AUDIT: { TOOL_CALL: 'TOOL_CALL' } }))

import { runResearch, SUBAGENT_MAX_TOKENS } from './research'

type Msg = { content: Array<Record<string, unknown>>; stop_reason: string; usage: { input_tokens: number; output_tokens: number } }
const text = (t: string, stop = 'end_turn'): Msg => ({ content: [{ type: 'text', text: t }], stop_reason: stop, usage: { input_tokens: 10, output_tokens: 10 } })
const tool = (id: string, name: string, input: Record<string, unknown>, stop = 'tool_use'): Msg => ({ content: [{ type: 'tool_use', id, name, input }], stop_reason: stop, usage: { input_tokens: 10, output_tokens: 10 } })

// The real API rejects a request whose messages hold tool_use/tool_result blocks but that sends no `tools`.
function requireToolsWithToolBlocks(p: Record<string, unknown>) {
  const msgs = (p.messages as Array<{ content: unknown }>) || []
  const hasToolBlocks = msgs.some(m => Array.isArray(m.content) && (m.content as Array<{ type?: string }>).some(b => b.type === 'tool_use' || b.type === 'tool_result'))
  if (hasToolBlocks && !p.tools) throw new Error('400: requests containing tool_use/tool_result blocks must define tools')
}

describe('research sub-agent cut off by max_tokens', () => {
  it('summarises the evidence it gathered instead of recording "(no findings)"', async () => {
    const seen: Array<Record<string, unknown>> = []
    const driftTurns = [
      tool('t1', 'query_mcp', { connection_id: 'IGN', tool_name: 'query_tag_history_aggregated', arguments: {} }),
      tool('t2', 'run_code', { code: 'x = [' }, 'max_tokens'),   // truncated mid tool call, no text
    ]
    const client = {
      messages: {
        create: vi.fn(async (p: Record<string, unknown>) => {
          requireToolsWithToolBlocks(p)
          seen.push(p)
          const sys = String(p.system || '')
          const msgs = p.messages as Array<{ role: string; content: unknown }>
          const first = String((msgs[0] as { content: unknown }).content)
          if (sys.startsWith('You are the lead of a research team')) {
            return text('{"window":null,"subtasks":[{"title":"Process tag drift","brief":"VMC-89 SpindleTemp and Vibration trend before 18 Dec"},{"title":"Breakdown event","brief":"VMC-89 state on 18 Dec"}]}')
          }
          if (sys.startsWith('You are the lead researcher writing')) return text('briefing')
          if (first.includes('Process tag drift') || first.includes('SpindleTemp and Vibration')) {
            const last = String(JSON.stringify(msgs[msgs.length - 1].content))
            if (last.includes('Summarise your findings now')) return text('Vibration rose from 1.8 mm/s (to 10 Dec) to 5.5 mm/s on 18 Dec. ===FINDING=== {"headline":"Vibration tripled before the failure","bullets":["1.8 → 5.5 mm/s"]}')
            return driftTurns.shift() || text('', 'end_turn')
          }
          return text('Spindle bearing stop 08:40–11:50 UTC. ===FINDING=== {"headline":"190 min stop","bullets":[]}')
        }),
      },
    }
    const exec = vi.fn(async () => ({ result: { history: [{ tag: 'Vibration', values: [{ t: 1, v: 1.8 }, { t: 2, v: 5.5 }] }] } }))
    const out = await runResearch('Why did VMC-89 break down?', { userId: 'u', userEmail: 'e', userRole: 'admin', model: 'm' }, () => {}, { client: client as never, exec: exec as never })
    const drift = out.workspace.subtasks.find(s => s.title === 'Process tag drift')!
    expect(drift.summary).toContain('Vibration rose from 1.8')
    expect(drift.summary).not.toBe('(no findings)')
    expect(exec).toHaveBeenCalledTimes(1)                          // the truncated run_code was not executed
    expect(seen.some(p => p.max_tokens === SUBAGENT_MAX_TOKENS)).toBe(true)
  })

  it('a reply with no text at all also goes to the summarise step', async () => {
    const client = {
      messages: {
        create: vi.fn(async (p: Record<string, unknown>) => {
          requireToolsWithToolBlocks(p)
          const sys = String(p.system || '')
          const msgs = p.messages as Array<{ role: string; content: unknown }>
          if (sys.startsWith('You are the lead of a research team')) return text('{"subtasks":[{"title":"A","brief":"a"},{"title":"B","brief":"b"}]}')
          if (sys.startsWith('You are the lead researcher writing')) return text('briefing')
          const last = String(JSON.stringify(msgs[msgs.length - 1].content))
          if (last.includes('Summarise your findings now')) return text('Recovered summary. ===FINDING=== {"headline":"ok","bullets":[]}')
          return { content: [], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 0 } }
        }),
      },
    }
    const out = await runResearch('q', { userId: 'u', userEmail: 'e', userRole: 'admin', model: 'm' }, () => {}, { client: client as never, exec: vi.fn() as never })
    expect(out.workspace.subtasks.map(s => s.summary)).toEqual(['Recovered summary.', 'Recovered summary.'])
  })
})
