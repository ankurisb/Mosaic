// lib/roles.test.ts
import { describe, it, expect } from 'vitest'
import { auditorRequestAllowed, auditorNeedsAction, canViewAdmin, isRole } from './roles'
import { deriveSsoRole } from './sso-role'

describe('auditor role', () => {
  it('may read anything', () => {
    for (const m of ['GET', 'HEAD', 'OPTIONS', 'get']) expect(auditorRequestAllowed(m, '/api/audit')).toBe(true)
  })
  it('may not write anywhere', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const p of ['/api/chat', '/api/connections', '/api/audit', '/api/backup', '/api/users', '/settings', '/api/auth']) {
        expect(auditorRequestAllowed(m, p, null)).toBe(false)
      }
    }
  })
  it('may sign in, sign out and change only their own password', () => {
    expect(auditorRequestAllowed('POST', '/api/auth', 'signin')).toBe(true)
    expect(auditorRequestAllowed('POST', '/api/auth', 'signout')).toBe(true)
    expect(auditorRequestAllowed('POST', '/api/auth', 'saveSsoConfig')).toBe(false)
    expect(auditorRequestAllowed('POST', '/api/users', 'changePassword')).toBe(true)
    for (const a of ['setRole', 'invite', 'resetPassword', 'delete', 'ban']) expect(auditorRequestAllowed('POST', '/api/users', a)).toBe(false)
  })
  it('reads the body only where needed', () => {
    expect(auditorNeedsAction('POST', '/api/auth')).toBe(true)
    expect(auditorNeedsAction('POST', '/api/users')).toBe(true)
    expect(auditorNeedsAction('POST', '/api/chat')).toBe(false)
    expect(auditorNeedsAction('GET', '/api/users')).toBe(false)
  })
  it('views admin pages; a plain user does not', () => {
    expect(canViewAdmin({ role: 'admin' })).toBe(true)
    expect(canViewAdmin({ role: 'auditor' })).toBe(true)
    expect(canViewAdmin({ role: 'user' })).toBe(false)
    expect(canViewAdmin(null)).toBe(false)
  })
  it('only known roles are valid', () => {
    expect(isRole('auditor')).toBe(true)
    expect(isRole('superadmin')).toBe(false)
    expect(isRole('')).toBe(false)
  })
  it('SSO: auditor role is federated; admin wins if both asserted', () => {
    expect(deriveSsoRole('user', ['mosaic-auditor'])).toEqual({ role: 'auditor', federated: true })
    expect(deriveSsoRole('user', ['auditor', 'mosaic-admin'])).toEqual({ role: 'admin', federated: true })
  })
})
