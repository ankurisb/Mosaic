// Honest answers when a lookup fails.
//
// Real chat (Maximo, 31 Dec 2026): the answer said "My attempts to open the individual records failed because I
// requested them incorrectly, and further calls were then blocked for this turn". True, but it describes
// Mosaic's internals, and it does not tell the reader the one thing they need: is the reason missing from
// Maximo, or did Mosaic fail to fetch it? Two layers:
//   1. a prompt rule (HONESTY_PROMPT) that every chat answer gets;
//   2. a check after the answer: if a lookup's last attempt failed and the answer does not say something could
//      not be retrieved, a short plain line is added naming what is missing. The reader is never left to
//      assume an empty result means "nothing there".

export const HONESTY_PROMPT = `

## When data is missing or a lookup fails
Keep two cases apart, in plain words, and never blur them:
- The source has no such data (the lookup worked and the field is empty or absent): say so as a fact about the source, e.g. "Maximo has no cancellation reason recorded on these work orders".
- You could not retrieve it (a lookup failed, timed out, was refused, or was stopped): say "I couldn't retrieve <what> from <source>" and the plain reason (the server did not answer in time, access was refused, the connection is down). Then say what the answer is missing because of it.
Do not describe your own mechanics: no "tool", "argument", "parameter", "call", "breaker", "requested incorrectly", "blocked for this turn". If a lookup failed because of how you asked, correct the request and try again rather than reporting it.
Never present a partial result as complete, and never fill a gap with an estimate unless the user asked for one and you label it.
A relative period the user names ("last 30 days", "this month", "yesterday") counts back from today's date, not from the latest record you saw. If the data stops before today, keep the user's window, give the figure for it, and add one line that nothing is recorded after <date>; only move the window if the user asks.`

type Gap = { tool: string; source: string; error?: string; kind?: 'usage' | 'source' }

const ACK = /couldn['’]t (retrieve|get|fetch|open|read|reach|load)|could not (retrieve|get|fetch|open|read|reach|load)|unable to (retrieve|get|fetch|open|read|reach|load)|wasn['’]t able to|was not able to|did not answer|didn['’]t answer|not (be )?retriev|no answer from|failed to (retrieve|load|fetch|open|read)|is (down|unreachable)|timed out/i

function plainReason(g: Gap): string {
  const e = String(g.error || '')
  if (g.kind === 'usage') return 'the request could not be completed'
  if (/did not answer within|timed? ?out|TimeoutError/i.test(e)) return 'it did not answer in time'
  if (/ECONNREFUSED|ENOTFOUND|could not reach|unreachable|socket|network/i.test(e)) return 'it could not be reached'
  if (/401|403|unauthori|forbidden|not allowed|refused|access/i.test(e)) return 'access was refused'
  if (/Not run: this source has failed/i.test(e)) return 'it kept failing'
  return 'it returned an error'
}

// A one-line note to append, or null when nothing failed or the answer already says so.
export function gapNote(gaps: Gap[], answer: string): string | null {
  if (!gaps.length || ACK.test(answer)) return null
  const bySource = new Map<string, Gap[]>()
  for (const g of gaps) bySource.set(g.source, [...(bySource.get(g.source) || []), g])
  const parts = [...bySource.entries()].slice(0, 3).map(([src, gs]) => {
    const name = src.startsWith('conn:') || src.startsWith('tool:') ? 'one of the data sources' : src
    return `${name} (${plainReason(gs[gs.length - 1])})`
  })
  return `\n\n_Not everything could be retrieved for this answer: ${parts.join('; ')}. Parts of the answer that depend on it may be incomplete. Ask again to retry._`
}
