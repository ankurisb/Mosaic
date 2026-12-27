// lib/smtp-name.ts
// The name Mosaic gives itself in the SMTP greeting (EHLO/HELO). Without one,
// nodemailer uses the machine's hostname, which inside Docker is a bare container
// id such as "d4d239faca48". Google's SMTP relay (smtp-relay.gmail.com) refuses
// that with "421 4.7.0 Try again later, closing connection. (EHLO)", and other
// relays may do the same, so mail silently never leaves. Use a real domain name:
//   SMTP_EHLO_NAME env → the host of the app's public URL → the sender's domain.
export function smtpClientName(fromAddress?: string): string | undefined {
  const explicit = (process.env.SMTP_EHLO_NAME || '').trim()
  if (explicit) return explicit
  for (const k of ['MOSAIC_PUBLIC_URL', 'NEXTAUTH_URL', 'APP_URL', 'PUBLIC_URL']) {
    const v = (process.env[k] || '').trim()
    if (!v) continue
    try {
      const h = new URL(v).hostname
      if (h.includes('.') && !/^\d+(\.\d+){3}$/.test(h) && h !== 'localhost') return h
    } catch { /* not a URL */ }
  }
  const m = String(fromAddress || '').match(/@([A-Za-z0-9.-]+\.[A-Za-z]{2,})>?\s*$/)
  return m ? m[1].toLowerCase() : undefined
}
