// Per-turn circuit breaker for failing data sources.
//
// Real Ignition test (M3): a SQL source timed out at 30 s and the model retried it 16 times in one turn
// (8 minutes of waiting, the same error every time). After MAX_FAILS consecutive failures on the same
// source, further calls to that source in this turn are refused without running, with a message telling
// the model to answer from what it has and say which source failed. A success resets the count.

export const MAX_FAILS = 3
// Calls the tool refused because of how it was asked (wrong object name, unknown field, missing argument)
// say nothing about the source's health, and the model can correct them, so they don't trip the stop above.
// They have their own, looser cap so a model stuck on the wrong arguments still stops.
export const MAX_USAGE_FAILS = 6

// "The request was wrong" rather than "the source is failing". Matched on the tool's own error text.
export function isUsageError(text: string): boolean {
  return /^(provide|specify|pass) |-32602|invalid (argument|params|parameter)|unknown (attribute|field|argument|object|tool)|BMXAA8781E|BMXAA8727E|object structure [A-Z0-9_]+ was not found|is required|required argument|works on [a-z]|use [a-z_]+ for other|not (a|an) (valid|known) (object|field|attribute)|must be one of/i.test(text)
}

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
  private usage = new Map<string, { n: number; last: string }>()
  // Last outcome per source+tool, for the end-of-answer check: a lookup that failed and was never made to work.
  private outcomes = new Map<string, { tool: string; source: string; ok: boolean; error?: string; kind?: 'usage' | 'source' }>()

  // A refusal message when the source has failed MAX_FAILS times in a row this turn, else null.
  check(tool: string, input: Input): string | null {
    const u = this.usage.get(sourceKey(tool, input))
    if (u && u.n >= MAX_USAGE_FAILS) return `Not run: ${u.n} calls to this source in this turn were refused because of how they were asked (last: ${u.last.slice(0, 240)}). ` +
      'Do not call it again in this answer. Answer from what you already have and say what you could not look up.'
    const f = this.fails.get(sourceKey(tool, input))
    if (!f || f.n < MAX_FAILS) return null
    return `Not run: this source has failed ${f.n} times in a row in this turn (last error: ${f.last.slice(0, 240)}). ` +
      'Do not call it again in this answer. Answer from what you already have, tell the user plainly which source/step failed ' +
      'and what is therefore missing, and offer to retry later.'
  }

  record(tool: string, input: Input, result: unknown): void {
    const k = sourceKey(tool, input)
    const err = failureText(result)
    const r0 = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>
    const label = typeof r0.connection === 'string' ? r0.connection : k
    const inner = input && typeof input.tool_name === 'string' ? `:${input.tool_name}` : ''
    if (!(r0.blocked && /needs_approval/.test(String(r0.rule)))) this.outcomes.set(`${k}|${tool}${inner}`, { tool: `${tool}${inner}`, source: label, ok: !err, error: err || undefined })
    if (!err) { this.fails.delete(k); this.usage.delete(k); return }
    const kind = (result as { error_kind?: unknown }).error_kind
    const o = this.outcomes.get(`${k}|${tool}${inner}`)
    const isUsage = kind === 'usage' || (kind !== 'source' && isUsageError(err))
    if (o) o.kind = isUsage ? 'usage' : 'source'
    if (isUsage) {
      const u = this.usage.get(k) ?? { n: 0, last: '' }
      u.n += 1; u.last = err
      this.usage.set(k, u)
      return
    }
    const f = this.fails.get(k) ?? { n: 0, last: '', tool }
    f.n += 1; f.last = err; f.tool = tool
    this.fails.set(k, f)
  }

  // Lookups whose last attempt in this turn failed (a later success of the same tool on the same source clears it).
  unresolved(): Array<{ tool: string; source: string; error?: string; kind?: 'usage' | 'source' }> {
    return [...this.outcomes.values()].filter(o => !o.ok).map(({ ok: _ok, ...rest }) => rest)
  }
}
