'use client'
import React from 'react'
import { useState } from 'react'
import { useRouter } from 'next/navigation'
import ThemeToggle from '@/components/ThemeToggle'

export default function LoginPage() {
  const router = useRouter()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState(() => {
    if (typeof window !== 'undefined') {
      const p = new URLSearchParams(window.location.search).get('error')
      if (p === 'account_not_provisioned') return 'Your account has not been set up yet. Contact your administrator.'
      if (p === 'account_banned') return 'Your account has been disabled.'
      if (p === 'sso_failed') return 'Single sign-on failed. Please try again or use email and password.'
      if (p === 'oidc_discovery_failed') return 'The identity provider is not reachable. Please use email and password or contact your administrator.'
      if (p === 'token_exchange_failed') return 'Sign-in was cancelled or timed out. Please try again.'
      if (p === 'missing_code') return 'Sign-in was interrupted. Please try again.'
      if (p === 'account_not_provisioned') return 'Your account has not been set up yet. Contact your administrator.'
      if (p) return 'Sign-in failed. Please try again or use email and password.'
    }
    return ''
  })
  const [loading, setLoading] = useState(false)
  const [ssoProviders, setSsoProviders] = useState<Array<{ provider: string; enabled: number }>>([])

  React.useEffect(() => {
    fetch('/api/auth').then(r => r.json()).then(d => setSsoProviders((d.providers || []).filter((p: { enabled: number }) => p.enabled)))
  }, [])

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(''); setLoading(true)
    try {
      const res = await fetch('/api/auth', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'signin', email, password }),
      })
      const data = await res.json()
      if (!res.ok) { setError(data.error || 'Login failed'); return }
      router.push('/'); router.refresh()
    } catch { setError('Could not connect. Please try again.') }
    finally { setLoading(false) }
  }

  const inp: React.CSSProperties = { width: '100%', background: 'var(--bg)', border: '1px solid var(--border2)', borderRadius: 'var(--radius-sm)', padding: '10px 13px', fontSize: 'var(--fs-md)', color: 'var(--text)', outline: 'none', fontFamily: 'inherit' }
  const lbl: React.CSSProperties = { display: 'block', fontSize: 'var(--fs-sm)', fontWeight: 500, color: 'var(--text2)', marginBottom: 6 }

  return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', background: 'var(--bg)', padding: 24, position: 'relative' }}>
      <div style={{ position: 'fixed', top: 20, right: 20 }}><ThemeToggle /></div>

      <div className="slide-up" style={{ width: '100%', maxWidth: 380, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', boxShadow: 'var(--shadow-lg)', overflow: 'hidden' }}>
        <div style={{ padding: '32px 32px 24px' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 6 }}>
            <span style={{ fontFamily: 'var(--font-serif)', fontSize: 'var(--fs-2xl)', color: 'var(--text)' }}>Mosaic</span>
          </div>
          <p style={{ fontSize: 'var(--fs-md)', color: 'var(--text3)' }}>Sign in to continue</p>
        </div>

        <div style={{ padding: '0 32px 32px' }}>
          <form onSubmit={handleSubmit}>
            <div style={{ marginBottom: 12 }}>
              <label style={lbl}>Email</label>
              <input type="email" placeholder="you@company.com" value={email} onChange={e => setEmail(e.target.value)} required style={inp} />
            </div>
            <div style={{ marginBottom: 20 }}>
              <label style={lbl}>Password</label>
              <input type="password" placeholder="" value={password} onChange={e => setPassword(e.target.value)} required style={inp} />
            </div>
            {error && <div style={{ background: 'var(--red-bg)', border: '1px solid rgba(220,38,38,.2)', borderRadius: 'var(--radius-sm)', padding: '9px 13px', fontSize: 'var(--fs-sm)', color: 'var(--red-t)', marginBottom: 16 }}>{error}</div>}
            <button type="submit" disabled={loading} style={{ width: '100%', padding: 11, background: 'var(--accent-bg)', border: 'none', borderRadius: 'var(--radius-pill)', fontSize: 'var(--fs-lg)', fontWeight: 500, cursor: loading ? 'not-allowed' : 'pointer', color: 'var(--accent-fg)', opacity: loading ? .6 : 1, boxShadow: 'var(--shadow)', fontFamily: 'inherit' }}>
              {loading ? 'Signing in...' : 'Sign in'}
            </button>
          </form>

          {ssoProviders.length > 0 && (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '20px 0 16px' }}>
                <div style={{ flex: 1, height: 1, background: 'var(--border)' }} />
                <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--text3)' }}>or continue with</span>
                <div style={{ flex: 1, height: 1, background: 'var(--border)' }} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {ssoProviders.map(p => {
                  const label = p.provider === 'microsoft'
                    ? 'Microsoft'
                    : p.provider === 'google'
                      ? 'Google'
                      : 'Single Sign-On'

                  const logo = p.provider === 'microsoft'
                    ? <svg width="16" height="16" viewBox="0 0 21 21"><rect x="1" y="1" width="9" height="9" fill="#f25022"/><rect x="11" y="1" width="9" height="9" fill="#7fba00"/><rect x="1" y="11" width="9" height="9" fill="#00a4ef"/><rect x="11" y="11" width="9" height="9" fill="#ffb900"/></svg>
                    : p.provider === 'google'
                      ? <svg width="16" height="16" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.08 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.18 1.48-4.97 2.31-8.16 2.31-6.26 0-11.57-3.59-13.46-8.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>
                      : <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M8 1.5 L11.5 3.5 L11.5 7.5 C11.5 10.5 8 13.5 8 13.5 C8 13.5 4.5 10.5 4.5 7.5 L4.5 3.5 Z"/><circle cx="8" cy="7" r="1.5" fill="currentColor" stroke="none"/></svg>
                  return (
                    <a key={p.provider} href={`/api/auth/sso?provider=${p.provider}`}
                      style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, padding: '10px 16px', border: '1px solid var(--border2)', borderRadius: 'var(--radius-pill)', background: 'var(--bg)', color: 'var(--text)', fontSize: 'var(--fs-md)', fontWeight: 500, textDecoration: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>
                      {logo}
                      Continue with {label}
                    </a>
                  )
                })}
              </div>
            </>
          )}
        </div>

        <div style={{ padding: '14px 32px', borderTop: '1px solid var(--border)', textAlign: 'center' }}>
          {/* UGX.AI wordmark rendered via CSS mask so it takes the theme text colour
              (works in both light and dark). Logo asset is a transparent-bg glyph PNG. */}
          <span role="img" aria-label="UGX.AI" title="UGX.AI" style={{
            display: 'inline-block', width: 50, height: 14, verticalAlign: 'middle', background: 'var(--text3)',
            WebkitMaskImage: 'url(/ugx-logo.png)', maskImage: 'url(/ugx-logo.png)',
            WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
            WebkitMaskSize: 'contain', maskSize: 'contain',
            WebkitMaskPosition: 'center', maskPosition: 'center',
          }} />
        </div>
      </div>
    </div>
  )
}
