import { describe, it, expect } from 'vitest'
import { initialsOf } from './connector-initials'

describe('initialsOf', () => {
  it('skips vendor prefixes and takes two initials', () => {
    expect(initialsOf('IBM Maximo')).toBe('MA')
    expect(initialsOf('PTC Kepware')).toBe('KE')
    expect(initialsOf('Microsoft Fabric')).toBe('FA')
    expect(initialsOf('Litmus Edge')).toBe('LE')
    expect(initialsOf('OPC UA')).toBe('OPC')
    expect(initialsOf('AVEVA PI System')).toBe('PI')
    expect(initialsOf('Inductive Automation Ignition')).toBe('IG')
    expect(initialsOf('Ignition')).toBe('IG')
  })
})
