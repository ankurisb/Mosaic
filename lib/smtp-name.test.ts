import { describe, it, expect, afterEach } from 'vitest'
import { smtpClientName } from './smtp-name'

const KEYS = ['SMTP_EHLO_NAME', 'MOSAIC_PUBLIC_URL', 'NEXTAUTH_URL', 'APP_URL', 'PUBLIC_URL']
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]))
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] } })
const clear = () => { for (const k of KEYS) delete process.env[k] }

describe('smtpClientName', () => {
  it('prefers an explicit SMTP_EHLO_NAME', () => {
    clear(); process.env.SMTP_EHLO_NAME = 'mail.example.com'; process.env.NEXTAUTH_URL = 'https://app.example.com'
    expect(smtpClientName('a@b.com')).toBe('mail.example.com')
  })
  it('uses the public URL host, but not an IP or localhost', () => {
    clear(); process.env.NEXTAUTH_URL = 'https://mosaic.example.ai/'
    expect(smtpClientName('n@example.ai')).toBe('mosaic.example.ai')
    process.env.NEXTAUTH_URL = 'http://10.0.0.5:3001'
    expect(smtpClientName('n@example.ai')).toBe('example.ai')
    process.env.NEXTAUTH_URL = 'http://localhost:3001'
    expect(smtpClientName('Mosaic <n@Example.ai>')).toBe('example.ai')
  })
  it('returns undefined when nothing usable is known', () => {
    clear(); expect(smtpClientName('')).toBeUndefined()
  })
})
