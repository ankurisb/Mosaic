// middleware.ts
// Central write-block for the read-only `auditor` role (see lib/roles.ts).
//
// Mosaic's routes each check `role === 'admin'` themselves; an auditor is not an
// admin, so admin writes are already refused there. This gate closes everything
// else in one place: any non-read request (POST/PUT/PATCH/DELETE — API calls and
// Next.js server actions alike) from an auditor session is refused with 403,
// except sign-in/out and changing their own password.
//
// The role is read from the session cookie WITHOUT verifying the signature,
// because middleware runs in the edge runtime and cannot load the signing key
// (it may live in a file). That is safe for this decision: the check can only
// restrict. A forged token claiming `auditor` gains nothing, and removing
// `auditor` from a real token breaks its signature, so getSession() rejects it.
// getSession() also ends any session whose token disagrees with the database
// about auditor status, so a role change takes effect at the next sign-in.
import { NextResponse, type NextRequest } from 'next/server'
import { decodeJwt } from 'jose'
import { auditorRequestAllowed, auditorNeedsAction } from './lib/roles'

const COOKIE_NAME = 'claude_session' // keep in step with lib/auth.ts

export async function middleware(req: NextRequest) {
  const token = req.cookies.get(COOKIE_NAME)?.value
  if (!token) return NextResponse.next()
  let role: unknown
  try { role = decodeJwt(token).role } catch { return NextResponse.next() }
  if (role !== 'auditor') return NextResponse.next()

  const { pathname } = req.nextUrl
  let action: string | null = null
  if (auditorNeedsAction(req.method, pathname)) {
    try {
      const body = await req.clone().json()
      action = typeof body?.action === 'string' ? body.action : null
    } catch { action = null }
  }
  if (auditorRequestAllowed(req.method, pathname, action)) return NextResponse.next()
  return NextResponse.json(
    { error: 'Read-only auditor access: changes are not permitted.' },
    { status: 403 },
  )
}

export const config = {
  // Everything except static assets.
  matcher: ['/((?!_next/static|_next/image|favicon.ico|assets/).*)'],
}
