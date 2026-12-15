'use client'
// components/CopilotRoot.tsx
// ---------------------------------------------------------------------------
// Mounts the Copilot panel beside the routed app, in the PERSISTENT root layout
// (so navigating the main view never unmounts the panel or aborts its stream).
//
// Zero-impact when the COPILOT_PANEL flag is off: it renders children untouched.
// When on, it still hides on the pre-app routes (login / setup / docs), where
// there is no session and no main view to drive.
// ---------------------------------------------------------------------------

import { usePathname } from 'next/navigation'
import { CopilotProvider } from '@/lib/copilot-context'
import CopilotPanel from '@/components/CopilotPanel'

const HIDE_PREFIXES = ['/login', '/setup', '/docs']

export default function CopilotRoot({ enabled, children }: { enabled: boolean; children: React.ReactNode }) {
  const pathname = usePathname() || '/'
  const hidden = !enabled || HIDE_PREFIXES.some(p => pathname === p || pathname.startsWith(p + '/'))

  if (hidden) return <>{children}</>

  return (
    <CopilotProvider>
      <div className="app-vh-shell" style={{ display: 'flex', width: '100%', height: 'var(--app-vh, 100dvh)', overflow: 'hidden' }}>
        <div style={{ flex: 1, minWidth: 0, height: '100%' }}>{children}</div>
        <CopilotPanel />
      </div>
    </CopilotProvider>
  )
}
