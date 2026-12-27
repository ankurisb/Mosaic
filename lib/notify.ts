// -- lib/notify.ts ---------------------------------------------
// Dispatch notifications to Slack, Teams, Email, and Webhook channels.
// Called by the scheduler route after a rule fires.

import { smtpClientName } from './smtp-name'
import { decrypt } from './encrypt'
import { getKey }  from './keys'
import { assertUrlSafe } from './ssrf-guard'

// SSRF guard for outbound notification webhooks (Slack/Teams/generic). These URLs
// are admin-supplied and fetched by the SERVER. We use LAN mode: an on-prem plant's
// own alerting endpoint or an internal Teams/Slack proxy legitimately lives on the
// private LAN, so private ranges are allowed — but loopback (Mosaic's own APIs) and
// cloud metadata (169.254.169.254) stay blocked, since those are the real attack
// targets. Public webhooks (hooks.slack.com, webhook.office.com) work as before.
async function guardWebhook(url: string, start: number): Promise<NotifyResult | null> {
  const safe = await assertUrlSafe(url, 'lan')
  if (!safe.ok) return { ok: false, error: `Webhook blocked: ${safe.reason}`, latency_ms: Date.now() - start }
  return null
}

export interface Channel {
  id:     string
  name:   string
  type:   string
  config: Record<string, unknown>
}

export interface NotifyResult {
  ok:         boolean
  message?:   string
  error?:     string
  latency_ms: number
}

// -- Main dispatcher -------------------------------------------
// Retries transient failures (network errors, timeouts, 429/5xx) with a short
// backoff, so a brief provider blip doesn't silently drop a plant alert. A
// permanent failure (bad config, 4xx auth) is not retried — retrying it wastes
// time and can't succeed. The FINAL result (after retries) is what the scheduler
// logs, so a genuinely-failed send is still recorded as an error.
export async function sendNotification(
  channel: Channel,
  message: string
): Promise<NotifyResult> {
  const MAX_ATTEMPTS = 3
  let last: NotifyResult = { ok: false, error: 'not attempted', latency_ms: 0 }
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    last = await sendOnce(channel, message)
    if (last.ok) return last
    // Only retry transient failures; give up immediately on permanent ones.
    if (!isTransient(last.error)) return last
    if (attempt < MAX_ATTEMPTS) {
      await new Promise(r => setTimeout(r, 400 * attempt)) // 400ms, 800ms backoff
    }
  }
  return last
}

// Decide whether a failure is worth retrying. Network/timeout/rate-limit/5xx are
// transient; auth/config/4xx are permanent.
function isTransient(error?: string): boolean {
  if (!error) return false
  const e = error.toLowerCase()
  if (/\b(429|500|502|503|504)\b/.test(e)) return true
  if (e.includes('timeout') || e.includes('timed out') || e.includes('etimedout')) return true
  if (e.includes('econnreset') || e.includes('econnrefused') || e.includes('enotfound') || e.includes('network') || e.includes('socket') || e.includes('fetch failed')) return true
  // Blocked-by-guard / bad-config are permanent — never retry.
  if (e.includes('blocked') || e.includes('no webhook') || e.includes('missing') || e.includes('not configured') || e.includes('not installed')) return false
  return false
}

async function sendOnce(
  channel: Channel,
  message: string
): Promise<NotifyResult> {
  const start = Date.now()
  try {
    switch (channel.type) {
      case 'slack':             return await sendSlack(channel.config,          message, start)
      case 'teams':             return await sendTeams(channel.config,          message, start)
      case 'webhook':           return await sendWebhook(channel.config,        message, start)
      case 'email':             return await sendEmail(channel.config,          message, start)
      case 'twilio_sms':        return await sendTwilioSMS(channel.config,      message, start)
      case 'twilio_whatsapp':   return await sendTwilioWhatsApp(channel.config, message, start)
      default:
        return { ok: false, error: `Unknown channel type: ${channel.type}`, latency_ms: Date.now() - start }
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Unknown error', latency_ms: Date.now() - start }
  }
}

// -- Slack -----------------------------------------------------
async function sendSlack(
  config: Record<string, unknown>,
  message: string,
  start: number
): Promise<NotifyResult> {
  const webhookUrlEnc = config.webhook_url as string
  if (!webhookUrlEnc) return { ok: false, error: 'No webhook_url configured', latency_ms: Date.now() - start }
  // webhook_url is stored encrypted by buildConfig in channels/route.ts; decrypt before use.
  const webhookUrl = decrypt(webhookUrlEnc)

  const blocked = await guardWebhook(webhookUrl, start)
  if (blocked) return blocked

  const res = await fetch(webhookUrl, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ text: message }),
    signal:  AbortSignal.timeout(8000),
  })
  if (!res.ok) return { ok: false, error: `Slack returned ${res.status}`, latency_ms: Date.now() - start }
  return { ok: true, message, latency_ms: Date.now() - start }
}

// -- Microsoft Teams -------------------------------------------
async function sendTeams(
  config: Record<string, unknown>,
  message: string,
  start: number
): Promise<NotifyResult> {
  const webhookUrlEnc = config.webhook_url as string
  if (!webhookUrlEnc) return { ok: false, error: 'No webhook_url configured', latency_ms: Date.now() - start }
  // webhook_url is stored encrypted by buildConfig in channels/route.ts; decrypt before use.
  const webhookUrl = decrypt(webhookUrlEnc)

  const blocked = await guardWebhook(webhookUrl, start)
  if (blocked) return blocked

  // Teams uses the Adaptive Card / MessageCard format
  const body = {
    '@type':    'MessageCard',
    '@context': 'https://schema.org/extensions',
    summary:    message.slice(0, 80),
    themeColor: '0078D4',
    sections:   [{ text: message }],
  }

  const res = await fetch(webhookUrl, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
    signal:  AbortSignal.timeout(8000),
  })
  if (!res.ok) return { ok: false, error: `Teams returned ${res.status}`, latency_ms: Date.now() - start }
  return { ok: true, message, latency_ms: Date.now() - start }
}

// -- Outbound webhook ------------------------------------------
async function sendWebhook(
  config: Record<string, unknown>,
  message: string,
  start: number
): Promise<NotifyResult> {
  const url = config.url as string
  if (!url) return { ok: false, error: 'No url configured', latency_ms: Date.now() - start }

  const blocked = await guardWebhook(url, start)
  if (blocked) return blocked

  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  // Optional auth header e.g. {"Authorization": "Bearer <token>"}
  const extraHeaders = config.headers as Record<string, string> | undefined
  if (extraHeaders) Object.assign(headers, extraHeaders)

  const payload = {
    message,
    timestamp: new Date().toISOString(),
    source:    'mosaic',
  }

  const res = await fetch(url, {
    method:  'POST',
    headers,
    body:    JSON.stringify(payload),
    signal:  AbortSignal.timeout(8000),
  })
  if (!res.ok) return { ok: false, error: `Webhook returned ${res.status}`, latency_ms: Date.now() - start }
  return { ok: true, message, latency_ms: Date.now() - start }
}

// -- Email (SMTP via nodemailer) -------------------------------
async function sendEmail(
  config: Record<string, unknown>,
  message: string,
  start: number
): Promise<NotifyResult> {
  const host = config.smtp_host as string
  const port = Number(config.smtp_port || 587)
  const user = config.smtp_user as string
  const passEnc = config.smtp_pass_enc as string
  const from = config.from_address as string
  // recipients is an array (e.g. ["ops@acme.com","mgr@acme.com"]); join for nodemailer
  const recipientsRaw = config.recipients
  const to = Array.isArray(recipientsRaw)
    ? recipientsRaw.join(", ")
    : (recipientsRaw as string || "")

  if (!host || !from || !to) {
    return { ok: false, error: 'Missing smtp_host, from_address or recipients', latency_ms: Date.now() - start }
  }

  const pass = passEnc ? decrypt(passEnc) : ''

  // Dynamic import -- nodemailer not always bundled
  const nodemailer = await import('nodemailer').catch(() => null)
  if (!nodemailer) {
    return { ok: false, error: 'nodemailer not installed -- run: npm install nodemailer', latency_ms: Date.now() - start }
  }

  const transporter = nodemailer.createTransport({
    host, port,
    secure: port === 465,
    auth: user ? { user, pass } : undefined,
    name: smtpClientName(from),
  })

  // Convert plain text message to basic HTML
  const html = `<div style="font-family:sans-serif;font-size:14px;line-height:1.6;max-width:600px;">
    ${message.replace(/\n/g, '<br>')}
    <hr style="margin:20px 0;border:none;border-top:1px solid #e0e0e0;">
    <p style="font-size:11px;color:#8a8a8a;">Sent by Mosaic . <a href="#">View dashboard</a></p>
  </div>`

  await transporter.sendMail({
    from,
    to,
    subject: message.split('\n')[0].slice(0, 100),
    text:    message,
    html,
  })

  return { ok: true, message, latency_ms: Date.now() - start }
}


// -- Email with PDF attachment --------------------------------
export async function sendReportEmail(opts: {
  recipients: string[]
  subject:    string
  body:       string
  pdfBuffer:  Buffer
  pdfName:    string
}): Promise<NotifyResult> {
  const start = Date.now()
  const sql   = (await import('./db')).getDb()

  // Load SMTP config from DB
  const [cfg] = await sql`SELECT * FROM smtp_config WHERE id = 'default' AND enabled = true`
  if (!cfg) {
    // Fall back to env vars
    const host = process.env.SMTP_HOST
    const port = Number(process.env.SMTP_PORT || 587)
    const user = process.env.SMTP_USER
    const pass = process.env.SMTP_PASS
    const from = process.env.SMTP_USER || 'mosaic@noreply.com'
    if (!host) return { ok: false, error: 'No SMTP config found — add one in Settings → Notifications', latency_ms: Date.now() - start }

    const nodemailer = await import('nodemailer').catch(() => null)
    if (!nodemailer) return { ok: false, error: 'nodemailer not installed', latency_ms: Date.now() - start }

    const t = nodemailer.createTransport({ host, port, secure: port === 465, auth: user ? { user, pass } : undefined, name: smtpClientName(from) })
    const info0 = await t.sendMail({
      from, to: opts.recipients.join(', '), subject: opts.subject,
      text: opts.body, html: opts.body.replace(/\n/g, '<br>'),
      attachments: [{ filename: opts.pdfName, content: opts.pdfBuffer, contentType: 'application/pdf' }],
    })
    return mailOutcome(info0, start)
  }

  const c = cfg as Record<string, unknown>
  const host     = c.host         as string
  const port     = Number(c.port  || 587)
  const user     = c.username     as string | undefined
  const passEnc  = c.password_enc as string | undefined
  const pass     = passEnc ? decrypt(passEnc) : undefined
  const from     = c.from_address as string

  const nodemailer = await import('nodemailer').catch(() => null)
  if (!nodemailer) return { ok: false, error: 'nodemailer not installed', latency_ms: Date.now() - start }

  const transporter = nodemailer.createTransport({
    host, port, secure: port === 465,
    auth: user ? { user, pass } : undefined,
    name: smtpClientName(from),
  })

  const info = await transporter.sendMail({
    from,
    to:      opts.recipients.join(', '),
    subject: opts.subject,
    text:    opts.body,
    html:    `<div style="font-family:sans-serif;font-size:14px;line-height:1.6;max-width:600px">
      ${opts.body.replace(/\n/g, '<br>')}
      <hr style="margin:20px 0;border:none;border-top:1px solid #e0e0e0">
      <p style="font-size:11px;color:#8a8a8a">Sent by Mosaic · Scheduled Report</p>
    </div>`,
    attachments: [{
      filename:    opts.pdfName,
      content:     opts.pdfBuffer,
      contentType: 'application/pdf',
    }],
  })

  return mailOutcome(info, start)
}

/** The relay's verdict on a sent message: accepted/rejected recipients, its reply line and the message id. */
function mailOutcome(info: { accepted?: unknown[]; rejected?: unknown[]; response?: string; messageId?: string }, start: number): NotifyResult {
  const rejected = (info.rejected || []).map(String)
  const detail = `${String(info.response || '').slice(0, 160)} ${info.messageId || ''}`.trim()
  if (rejected.length) return { ok: false, error: `Relay rejected ${rejected.join(', ')}: ${detail}`, latency_ms: Date.now() - start }
  return { ok: true, message: detail, latency_ms: Date.now() - start }
}

// -- Message template renderer ---------------------------------
// Replaces {variable} placeholders in a template string
export function renderTemplate(
  template: string,
  vars: Record<string, string | number>
): string {
  return template.replace(/\{(\w+)\}/g, (_, key) => String(vars[key] ?? `{${key}}`))
}

// -- Twilio SMS ------------------------------------------------
export async function sendTwilioSMS(
  config: Record<string, unknown>,
  message: string,
  start: number
): Promise<NotifyResult> {
  const accountSid = (config.account_sid as string) || await getKey('TWILIO_ACCOUNT_SID') || ''
  const authToken  = config.auth_token_enc
    ? decrypt(config.auth_token_enc as string)
    : (config.auth_token as string) || await getKey('TWILIO_AUTH_TOKEN') || ''
  const from       = config.from_number as string
  const to         = config.to_number   as string

  if (!accountSid || !authToken || !from || !to)
    return { ok: false, error: 'Missing account_sid, auth_token, from_number or to_number', latency_ms: Date.now() - start }

  const url  = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`
  const body = new URLSearchParams({ From: from, To: to, Body: message })

  const res = await fetch(url, {
    method:  'POST',
    headers: {
      'Authorization': 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'),
      'Content-Type':  'application/x-www-form-urlencoded',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(10000),
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as Record<string, unknown>
    return { ok: false, error: `Twilio SMS error ${res.status}: ${err.message || res.statusText}`, latency_ms: Date.now() - start }
  }
  return { ok: true, message, latency_ms: Date.now() - start }
}

// -- Twilio WhatsApp -------------------------------------------
// Requires a Meta-approved message template for business-initiated messages.
// Template params are substituted into the approved template body.
export async function sendTwilioWhatsApp(
  config: Record<string, unknown>,
  message: string,
  start: number
): Promise<NotifyResult> {
  const accountSid    = (config.account_sid as string) || await getKey('TWILIO_ACCOUNT_SID') || ''
  const authToken     = config.auth_token_enc
    ? decrypt(config.auth_token_enc as string)
    : (config.auth_token as string) || await getKey('TWILIO_AUTH_TOKEN') || ''
  const from          = `whatsapp:${config.from_number as string}`
  const to            = `whatsapp:${config.to_number   as string}`
  const templateSid   = config.template_sid as string | undefined
  const contentVars   = config.content_variables as Record<string, string> | undefined

  if (!accountSid || !authToken || !config.from_number || !config.to_number)
    return { ok: false, error: 'Missing account_sid, auth_token, from_number or to_number', latency_ms: Date.now() - start }

  const url = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`

  // Use approved template if provided, else fall back to freeform (sandbox only)
  const body = new URLSearchParams({ From: from, To: to })
  if (templateSid) {
    body.set('ContentSid', templateSid)
    if (contentVars) body.set('ContentVariables', JSON.stringify(contentVars))
  } else {
    body.set('Body', message) // Freeform -- only works in Twilio sandbox
  }

  const res = await fetch(url, {
    method:  'POST',
    headers: {
      'Authorization': 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'),
      'Content-Type':  'application/x-www-form-urlencoded',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(10000),
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as Record<string, unknown>
    return { ok: false, error: `Twilio WhatsApp error ${res.status}: ${err.message || res.statusText}`, latency_ms: Date.now() - start }
  }
  return { ok: true, message, latency_ms: Date.now() - start }
}
