import { describe, it, expect } from 'vitest'
import { looksLikeRecordId } from './audit'

describe('audit: a "key" argument that is a record id stays visible', () => {
  it('keeps work order, asset and item numbers', () => {
    for (const v of ['106308', 'WO-1001', '15754', 'PUMP-07', 'ABC123', 42]) expect(looksLikeRecordId(v)).toBe(true)
  })
  it('still redacts things shaped like secrets', () => {
    for (const v of ['sk-ant-0123456789', 'eyJhbGciOiJIUzI1NiJ9', 'AKIAIOSFODNN7EXAMPLE', 'aB3dE5gH7jK9mN', 'x'.repeat(40), '', null, { a: 1 }]) expect(looksLikeRecordId(v)).toBe(false)
  })
})
