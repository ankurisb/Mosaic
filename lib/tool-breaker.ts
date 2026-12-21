// Per-turn circuit breaker for failing data sources.
//
// Real Ignition test (M3): a SQL source timed out at 30 s and the model retried it 16 times in one turn
// (8 minutes of waiting, the same error every time). After MAX_FAILS consecutive failures on the same
// source, further calls to that source in this turn are refused without running, with a message telling
// the model to answer from what it has and say which source failed. A success resets the count.

export const MAX_FAILS = 3

type Input = Record<string, unknown> | undefined

// The source a call goes to: its connection (any tool), else the tool itself.
export function sourceKey(tool: string, input: Input): string {
  const id = input && (input.connection_id ?? input.source_id ?? input.datasource_id)
  return id ? `conn:${String(id)}` : `tool:${tool}`
}

export function failureText(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null
  const r = result as Record<string, unknown>
  if (typeof r.error === 'string' && r.error) return r.error
  return null
}

export class ToolBreaker {
  private fails = new Map<string, { n: number; last: string; tool: string }>()

  // A refusal message when the source has failed MAX_FAILS times in a row this turn, else null.
  check(tool: string, input: Input): string | null {
    const f = this.fails.get(sourceKey(tool, input))
    if (!f || f.n < MAX_FAILS) return null
    return `Not run: this source has failed ${f.n} times in a row in this turn (last error: ${f.last.slice(0, 240)}). ` +
      'Do not call it again in this answer. Answer from what you already have, tell the user plainly which source/step failed ' +
      'and what is therefore missing, and offer to retry later.'
  }

  record(tool: string, input: Input, result: unknown): void {
    const k = sourceKey(tool, input)
    const err = failureText(result)
    if (!err) { this.fails.delete(k); return }
    const f = this.fails.get(k) ?? { n: 0, last: '', tool }
    f.n += 1; f.last = err; f.tool = tool
    this.fails.set(k, f)
  }
}
