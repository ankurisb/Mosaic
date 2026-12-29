// lib/chat-resilience.ts
// Pure helpers that keep one failing step from killing a whole chat turn.
//
// Incident (v1.6.109, req 9qt672nh): a turn died after 302 s with the raw
// message "terminated". Root cause: the model-provider stream stalled with no
// idle guard, so it rode undici's 300 s body timeout and the TypeError escaped
// to the request's outer catch, which shipped err.message to the user verbatim.
// These helpers (a) classify such errors, (b) turn them into plain-language
// text, and (c) size the timeouts that bound every upstream call.

/** Default per-call timeout for upstream fetches made by tools (ms). */
export function toolFetchTimeoutMs(env: string | undefined = process.env.TOOL_FETCH_TIMEOUT_MS, def = 30_000): number {
  const v = parseInt(env || '', 10)
  return Number.isInteger(v) && v >= 1_000 && v <= 600_000 ? v : def
}

/** Longer budget for tools that legitimately compute for a while (sandboxed code, stats). */
export function longToolTimeoutMs(env: string | undefined = process.env.TOOL_LONG_TIMEOUT_MS, def = 120_000): number {
  const v = parseInt(env || '', 10)
  return Number.isInteger(v) && v >= 5_000 && v <= 900_000 ? v : def
}

/** Max silence on the model stream before we abort it (ms). Providers send
 *  ping events every few seconds, so 90 s of nothing means the stream is dead. */
export function modelIdleTimeoutMs(env: string | undefined = process.env.MODEL_STREAM_IDLE_MS, def = 90_000): number {
  const v = parseInt(env || '', 10)
  return Number.isInteger(v) && v >= 10_000 && v <= 600_000 ? v : def
}

/** True for timeouts, aborts and dropped connections — failures that are about
 *  the network/upstream rather than the request itself, and are worth a retry. */
export function isTransientError(err: unknown): boolean {
  if (!err) return false
  const e = err as { name?: string; message?: string; code?: string; cause?: unknown }
  const name = String(e.name || '')
  const msg = String(e.message || err).toLowerCase()
  const code = String(e.code || '')
  if (/^(AbortError|TimeoutError)$/.test(name)) return true
  if (/^UND_ERR_/.test(code) || /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)$/.test(code)) return true
  if (/terminated|timed? ?out|timeout|aborted|socket hang up|network|fetch failed|other side closed|model-idle|econnreset/.test(msg)) return true
  if (e.cause && e.cause !== err) return isTransientError(e.cause)
  return false
}

/** True specifically for timeout-shaped errors (so we can say "did not respond"). */
export function isTimeoutError(err: unknown): boolean {
  if (!err) return false
  const e = err as { name?: string; message?: string; code?: string; cause?: unknown }
  const name = String(e.name || '')
  const msg = String(e.message || err).toLowerCase()
  if (name === 'TimeoutError' || String(e.code || '') === 'UND_ERR_BODY_TIMEOUT' || String(e.code || '') === 'UND_ERR_HEADERS_TIMEOUT') return true
  if (/timed? ?out|timeout|model-idle|terminated/.test(msg)) return true
  if (e.cause && e.cause !== err) return isTimeoutError(e.cause)
  return false
}

const TOOL_SUBJECT: Record<string, string> = {
  query_prism: 'the Prism IoT source',
  query_database: 'the database',
  call_api: 'the API source',
  list_endpoints: 'the API catalogue',
  list_operations: 'the API catalogue',
  read_file_server: 'the file server',
  query_airbyte: 'Airbyte',
  query_mcp: 'the MCP source',
  web_search: 'web search',
  fetch_url: 'the web page',
  run_code: 'the code sandbox',
  draft_quality_report: 'the quality report drafter',
  compute_oee: 'the OEE engine',
  screen_fleet_tags: 'the fleet tag screen',
  query_kepware: 'the Kepware Configuration API',
  run_digest: 'the Digest engine',
  run_statistical_analysis: 'the statistics engine',
}

/** Plain-language one-line reason for a failed tool call. */
export function toolFailureReason(toolName: string, err: unknown, timeoutMs = toolFetchTimeoutMs()): string {
  const subject = TOOL_SUBJECT[toolName] || toolName.replace(/_/g, ' ')
  if (isTimeoutError(err)) return `${subject} did not respond within ${Math.round(timeoutMs / 1000)}s`
  if (isTransientError(err)) return `the connection to ${subject} dropped`
  const raw = err instanceof Error ? err.message : String(err ?? 'unknown error')
  return `${subject} returned an error (${raw.slice(0, 160)})`
}

/** The tool_result text the model sees when a tool throws. Instructs it to
 *  carry on with what it has rather than stop the turn. */
export function toolFailureContent(toolName: string, err: unknown, timeoutMs?: number): string {
  return `${toolName} failed: ${toolFailureReason(toolName, err, timeoutMs)}. ` +
    `Tell the user plainly which source/step failed and answer from what you already have, ` +
    `or ask whether to retry. Do not invent data for the failed step.`
}

/** Account-level refusals from the AI provider (billing, key, rate limit). Retrying or narrowing the
 *  question cannot help, so say what is wrong and who can fix it. Real case: the API credit balance ran
 *  out mid-test and every user saw "try a narrower question". */
export function providerAccountIssue(err: unknown): string | null {
  const e = err as { status?: number; message?: string }
  const msg = String(e?.message || err || '').toLowerCase()
  const status = Number(e?.status) || Number((/\b(4\d\d|5\d\d)\b/.exec(msg) || [])[1]) || 0
  if (/credit balance is too low|billing|insufficient.*(credit|funds|quota)|payment required/.test(msg))
    return 'the AI provider refused the request because the account has run out of credit. An administrator needs to add credit to the AI provider account (for Anthropic: Console → Plans & Billing); retrying will not help until then'
  if (status === 401 || /invalid x-api-key|authentication_error|invalid api key/.test(msg))
    return 'the AI provider rejected Mosaic\'s API key. An administrator needs to check the AI provider key in Mosaic\'s settings'
  if (status === 403 || /permission_error/.test(msg))
    return 'the AI provider account is not allowed to use this model. An administrator needs to check the AI provider account or model setting'
  if (status === 429 || /rate_limit_error|rate limit/.test(msg))
    return 'the AI provider is rate-limiting this account. Please wait a minute and try again'
  return null
}

/** User-facing text when the model stream itself dies and we can't recover. */
export function modelFailureNotice(err: unknown, partial: boolean): string {
  const acct = providerAccountIssue(err)
  if (acct) return partial
    ? `\n\n_(Stopped before I finished: ${acct}.)_`
    : `Sorry — I couldn’t answer: ${acct}. Nothing was changed.`
  const why = isTimeoutError(err)
    ? 'the AI model stopped responding'
    : isTransientError(err) ? 'the connection to the AI model dropped' : 'the AI model returned an error'
  return partial
    ? `\n\n_(${why[0].toUpperCase()}${why.slice(1)} before I finished — the answer above may be incomplete. Reply “continue” and I’ll pick up from here.)_`
    : `Sorry — ${why} while I was working on this, so I couldn’t finish. Nothing was changed. Please try again; if it keeps happening, try a narrower question.`
}

/** User-facing text for the request's last-resort catch (never a raw stack message). */
export function friendlyRequestError(err: unknown): string {
  const acct = providerAccountIssue(err)
  if (acct) return `Mosaic couldn’t answer: ${acct}. Nothing was saved.`
  if (isTransientError(err)) return 'Mosaic lost the connection while working on this — nothing was saved. Please retry.'
  return 'Something went wrong while working on this — nothing was saved. Please retry.'
}
