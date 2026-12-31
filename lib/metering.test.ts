import { describe, it, expect, vi, afterEach } from 'vitest'
import { emitEvent, _resetMetering } from './metering'

afterEach(() => { vi.unstubAllGlobals(); delete process.env.OPENMETER_URL; _resetMetering() })

describe('metering', () => {
  it('after a failure, stops trying for 10 minutes (an unreachable host must not slow every tool call)', async () => {
    process.env.OPENMETER_URL = 'http://openmeter.invalid'
    const f = vi.fn(async () => { throw new Error('getaddrinfo EAI_AGAIN') })
    vi.stubGlobal('fetch', f)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await emitEvent('u', 'tool_call', { tool_name: 'x' } as never)
    await emitEvent('u', 'tool_call', { tool_name: 'x' } as never)
    await emitEvent('u', 'tool_call', { tool_name: 'x' } as never)
    expect(f).toHaveBeenCalledTimes(1)
  })
  it('does nothing when not configured', async () => {
    const f = vi.fn(); vi.stubGlobal('fetch', f)
    await emitEvent('u', 'tool_call', { tool_name: 'x' } as never)
    expect(f).not.toHaveBeenCalled()
  })
})
