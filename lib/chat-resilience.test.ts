// lib/chat-resilience.test.ts
import { describe, it, expect } from 'vitest'
import {
  isTransientError, isTimeoutError, toolFailureReason, toolFailureContent,
  modelFailureNotice, friendlyRequestError, toolFetchTimeoutMs, modelIdleTimeoutMs, longToolTimeoutMs,
} from './chat-resilience'

// The exact shape from the v1.6.109 incident (req 9qt672nh).
function undiciTerminated(): Error {
  const cause = Object.assign(new Error('Body Timeout Error'), { name: 'BodyTimeoutError', code: 'UND_ERR_BODY_TIMEOUT' })
  return Object.assign(new TypeError('terminated'), { cause })
}

describe('error classification', () => {
  it('classifies the incident error (TypeError terminated / BodyTimeoutError) as transient + timeout', () => {
    const e = undiciTerminated()
    expect(isTransientError(e)).toBe(true)
    expect(isTimeoutError(e)).toBe(true)
  })
  it('classifies AbortSignal.timeout errors', () => {
    const e = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    expect(isTimeoutError(e)).toBe(true)
    expect(isTransientError(e)).toBe(true)
  })
  it('classifies dropped connections as transient but not timeout', () => {
    const e = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    expect(isTransientError(e)).toBe(true)
    expect(isTimeoutError(e)).toBe(false)
  })
  it('does not treat ordinary errors as transient', () => {
    expect(isTransientError(new Error('Invalid SQL near SELEC'))).toBe(false)
    expect(isTimeoutError(new Error('403 Forbidden'))).toBe(false)
    expect(isTransientError(null)).toBe(false)
  })
})

describe('user/model-facing text never leaks the raw "terminated"', () => {
  it('tool failure reason names the source and the timeout', () => {
    const r = toolFailureReason('query_prism', undiciTerminated(), 30_000)
    expect(r).toBe('the Prism IoT source did not respond within 30s')
  })
  it('tool failure content tells the model to carry on', () => {
    const c = toolFailureContent('call_api', new Error('500 Internal Server Error'))
    expect(c).toMatch(/^call_api failed: the API source returned an error \(500 Internal Server Error\)\./)
    expect(c).toMatch(/answer from what you already have/)
  })
  it('model failure notice (no partial) is plain language', () => {
    const n = modelFailureNotice(undiciTerminated(), false)
    expect(n).toMatch(/AI model stopped responding/)
    expect(n).not.toMatch(/terminated/i)
  })
  it('model failure notice (partial) is a short trailing note', () => {
    const n = modelFailureNotice(undiciTerminated(), true)
    expect(n.startsWith('\n\n_(')).toBe(true)
    expect(n).toMatch(/continue/)
  })
  it('request-level error is friendly', () => {
    expect(friendlyRequestError(undiciTerminated())).toMatch(/lost the connection/)
    expect(friendlyRequestError(new Error('boom'))).toMatch(/Something went wrong/)
    expect(friendlyRequestError(undiciTerminated())).not.toMatch(/terminated/i)
  })
})

describe('timeout config', () => {
  it('defaults and env overrides with clamping', () => {
    expect(toolFetchTimeoutMs(undefined)).toBe(30_000)
    expect(toolFetchTimeoutMs('45000')).toBe(45_000)
    expect(toolFetchTimeoutMs('5')).toBe(30_000)
    expect(modelIdleTimeoutMs(undefined)).toBe(90_000)
    expect(modelIdleTimeoutMs('120000')).toBe(120_000)
    expect(longToolTimeoutMs(undefined)).toBe(120_000)
  })
})

describe('provider account issues', () => {
  it('credit exhaustion says who must act, not "try a narrower question"', async () => {
    const { modelFailureNotice, providerAccountIssue } = await import('./chat-resilience')
    const err = Object.assign(new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}'), { status: 400 })
    expect(providerAccountIssue(err)).toMatch(/run out of credit/)
    const n = modelFailureNotice(err, false)
    expect(n).toMatch(/administrator needs to add credit/)
    expect(n).not.toMatch(/narrower question/)
  })
  it('bad key, rate limit, and an ordinary error', async () => {
    const { providerAccountIssue } = await import('./chat-resilience')
    expect(providerAccountIssue(Object.assign(new Error('401 authentication_error invalid x-api-key'), { status: 401 }))).toMatch(/API key/)
    expect(providerAccountIssue(Object.assign(new Error('429 rate_limit_error'), { status: 429 }))).toMatch(/rate-limiting/)
    expect(providerAccountIssue(new Error('something else'))).toBeNull()
  })
})
