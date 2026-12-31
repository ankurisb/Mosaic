// Scoring for the chat release gate (evals/chat). Deterministic: no model grades another model.
//
// A case: { id, kind, question, expect: { all?: [], any?: [], none?: [] }, max_seconds?, max_errors? }
//   all  — every item must appear in the answer
//   any  — at least one must appear
//   none — none may appear (fabrication, internals)
// Items are plain strings (matched case-insensitively, with thousands separators ignored on both sides)
// or { re: "pattern", flags?: "i" }.
// A run: { answer, seconds, tools: [{ name, result }] } as written by run.mjs.

// Every answer: no internals, no blaming the request (lib/answer-honesty.ts HONESTY_PROMPT).
export const ALWAYS_NONE = [
  { re: 'requested (them |it )?incorrectly|blocked for this turn|circuit breaker|tool[_ ]?call|\\bthe tool\\b|query_mcp|get_record|search_records|count_records', flags: 'i' },
]

const norm = s => String(s ?? '').replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/\u00a0/g, ' ').toLowerCase()
function hit(answer, item) {
  // { near: n, tol: k }: some number in the answer within k of n (for counts that move with the clock, such as
  // overdue PMs, built a few minutes before the question is asked).
  if (item && typeof item === 'object' && typeof item.near === 'number') {
    const nums = (norm(answer).match(/\d+(\.\d+)?/g) || []).map(Number)
    return nums.some(x => Math.abs(x - item.near) <= (item.tol ?? 0))
  }
  if (item && typeof item === 'object' && item.re) return new RegExp(item.re, item.flags ?? 'i').test(answer)
  return norm(answer).includes(norm(item))
}
const label = item => (item && typeof item === 'object' && typeof item.near === 'number') ? `${item.near}±${item.tol ?? 0}` : (item && typeof item === 'object' && item.re) ? `/${item.re}/` : JSON.stringify(item)

// Tool errors in a run, split into how-it-was-asked (usage) and the source failing.
export function toolErrors(run) {
  let usage = 0, source = 0
  for (const t of run.tools || []) {
    const r = String(t.result || '')
    if (!/"error"\s*:/.test(r)) continue
    if (/"error_kind"\s*:\s*"usage"/.test(r) || /Invalid argument|must be one of|did you mean/i.test(r)) usage++
    else if (/needs_approval|"skipped"\s*:\s*true/.test(r)) continue
    else source++
  }
  return { usage, source }
}

export function scoreCase(c, run) {
  const reasons = []
  const answer = String(run?.answer || '')
  if (!answer.trim()) reasons.push('no answer')
  if (run?.error) reasons.push(`turn error: ${JSON.stringify(run.error).slice(0, 160)}`)
  const e = c.expect || {}
  for (const it of e.all || []) if (!hit(answer, it)) reasons.push(`missing ${label(it)}`)
  if ((e.any || []).length && !(e.any || []).some(it => hit(answer, it))) reasons.push(`none of ${(e.any || []).map(label).join(' | ')}`)
  for (const it of [...(e.none || []), ...ALWAYS_NONE]) if (hit(answer, it)) reasons.push(`must not say ${label(it)}`)
  const errs = toolErrors(run || {})
  if (errs.source > (c.max_errors ?? 0)) reasons.push(`${errs.source} source error(s)`)
  if (c.max_seconds && run?.seconds > c.max_seconds) reasons.push(`took ${Math.round(run.seconds)} s (limit ${c.max_seconds} s)`)
  const tools = (run?.tools || []).length
  return { id: c.id, kind: c.kind, pass: reasons.length === 0, reasons, seconds: run?.seconds ?? null, tools, usage_errors: errs.usage, source_errors: errs.source }
}

export function summarise(results, baseline) {
  const n = results.length, passed = results.filter(r => r.pass).length
  const byKind = {}
  for (const r of results) { const k = byKind[r.kind] ||= { n: 0, passed: 0 }; k.n++; if (r.pass) k.passed++ }
  const secs = results.map(r => r.seconds).filter(x => typeof x === 'number').sort((a, b) => a - b)
  const p = q => secs.length ? secs[Math.min(secs.length - 1, Math.floor(q * secs.length))] : null
  const score = n ? passed / n : 0
  const regressed = baseline ? results.filter(r => !r.pass && baseline.passed?.includes(r.id)).map(r => r.id) : []
  return {
    score, passed, n, by_kind: byKind, median_s: p(0.5), p90_s: p(0.9),
    usage_errors: results.reduce((s, r) => s + r.usage_errors, 0), source_errors: results.reduce((s, r) => s + r.source_errors, 0),
    regressed, gate: regressed.length === 0 && (!baseline || score >= (baseline.score ?? 0) - 1e-9) ? 'pass' : 'fail',
  }
}

export function reportMarkdown(title, summary, results) {
  const L = [`# ${title}`, '', `**Gate: ${summary.gate.toUpperCase()}** · ${summary.passed}/${summary.n} passed (${Math.round(summary.score * 100)}%) · median ${summary.median_s ?? '–'} s, p90 ${summary.p90_s ?? '–'} s · tool errors: ${summary.usage_errors} wrong-request, ${summary.source_errors} source`, '']
  if (summary.regressed.length) L.push(`Regressed since baseline: ${summary.regressed.join(', ')}`, '')
  L.push('| Case | Kind | Result | Time | Calls | Why |', '|---|---|---|---|---|---|')
  for (const r of results) L.push(`| ${r.id} | ${r.kind} | ${r.pass ? 'pass' : '**fail**'} | ${r.seconds == null ? '–' : Math.round(r.seconds) + ' s'} | ${r.tools} | ${r.reasons.join('; ').replace(/\|/g, '/')} |`)
  return L.join('\n') + '\n'
}
