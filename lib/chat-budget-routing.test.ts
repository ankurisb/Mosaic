import { describe, it, expect } from 'vitest'
import { shouldStopLoss, countClarifyRounds, normaliseClarify, MAX_CLARIFY_ROUNDS } from './chat-budget'

describe('shouldStopLoss', () => {
  it('fires at >=60% of budget only when no data rows were seen', () => {
    expect(shouldStopLoss(23, 40, 0)).toBe(false)
    expect(shouldStopLoss(24, 40, 0)).toBe(true)
    expect(shouldStopLoss(30, 40, 5)).toBe(false)
    expect(shouldStopLoss(10, 0, 0)).toBe(false)
  })
})

describe('countClarifyRounds', () => {
  it('counts assistant turns that asked the user', () => {
    const cells = [
      JSON.stringify([{ name: 'ask_user', input: {} }]),
      [{ name: 'call_api' }, { name: 'ask_user' }],
      JSON.stringify([{ name: 'call_api' }]),
      null, 'not json',
    ]
    expect(countClarifyRounds(cells)).toBe(2)
    expect(MAX_CLARIFY_ROUNDS).toBe(3)
  })
})

describe('normaliseClarify', () => {
  it('trims, dedupes and caps options at 4', () => {
    const c = normaliseClarify({ question: ' Which line? ', options: ['Line 1', 'Line  1', 'Line 2', 'Line 3', 'Line 4', 'Line 5', ''] })
    expect(c.question).toBe('Which line?')
    expect(c.options).toEqual(['Line 1', 'Line 2', 'Line 3', 'Line 4'])
    expect(c.allow_best_guess).toBe(true)
  })
  it('defaults a missing question and honours allow_best_guess=false', () => {
    const c = normaliseClarify({ allow_best_guess: false })
    expect(c.question.length).toBeGreaterThan(5)
    expect(c.options).toEqual([])
    expect(c.allow_best_guess).toBe(false)
  })
})
