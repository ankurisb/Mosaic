import { assertUrlSafe } from './ssrf-guard'

// lib/mcp-client.ts — MCP transport clients (Streamable HTTP, legacy HTTP+SSE, stdio) and the
// initialize handshake. Pure transport: no policy, no audit. Callers go through lib/mcp-gateway.ts,
// which applies tool allow-lists, write blocking, rate limits, session reuse and result handling.

// -- Production MCP client (Streamable HTTP transport) ------------------------
// Real remote MCP servers require the full lifecycle, not a bare tools/list:
//   1. initialize  -> server returns capabilities + an Mcp-Session-Id header
//   2. notifications/initialized (ack; no response body)
//   3. tools/list / tools/call  -- every call carries the Mcp-Session-Id
// Servers may reply with application/json OR text/event-stream (SSE), so we
// send both in Accept and parse either. This is what makes MCP connections
// work against spec-compliant servers (hf.co/mcp, Cloudflare, etc.), not just
// trivial single-POST mocks.

export const MCP_PROTOCOL_VERSION = '2025-06-18'
// Versions this client can speak. Servers answer initialize with the version they will use; we
// adopt it for the MCP-Protocol-Version header when it's one we know, otherwise keep ours (most
// servers still accept 2025-06-18) and record it so admins can see a mismatch.
export const MCP_KNOWN_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

// Parse an MCP HTTP response body that may be JSON or an SSE stream. For SSE we
// take the last `data:` line's JSON (the JSON-RPC response for our id).
function parseMcpBody(contentType: string, text: string): Record<string, unknown> | null {
  if (contentType.includes('text/event-stream')) {
    const dataLines = text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).filter(Boolean)
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try { const j = JSON.parse(dataLines[i]); if (j && (j.result !== undefined || j.error !== undefined)) return j } catch { /* keep scanning */ }
    }
    return null
  }
  try { return JSON.parse(text) } catch { return null }
}

// MCP standardises the message layer (JSON-RPC: initialize / tools/list / tools/call) but NOT the
// transport. Three exist in the wild and a client only interoperates with a server on a shared one:
//   • 'http'  — Streamable HTTP (MCP 2025-03-26+): one URL, JSON-RPC over POST, session via header.
//   • 'sse'   — legacy HTTP+SSE (MCP 2024-11-05): GET <url> opens an event stream that first emits an
//               `endpoint` event naming a message URL; requests POST there and responses arrive back
//               on the stream (what Spring-AI servers such as the ThingsBoard MCP server expose).
//   • 'stdio' — the server runs as a local subprocess; JSON-RPC is newline-delimited over stdin/out.
// Every client speaks the same JSON-RPC above the transport, so callers use McpClient uniformly.
export type McpTransport = 'http' | 'sse' | 'stdio'

export interface McpClient {
  negotiatedVersion?: string
  serverVersion?: string
  rpc(method: string, params: Record<string, unknown>, isNotification?: boolean, timeoutMs?: number): Promise<Record<string, unknown> | null>
  close(): void
}

type Pending = { resolve: (v: Record<string, unknown> | null) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }

// -- Streamable HTTP (one endpoint, JSON-RPC over POST) -----------------------
class HttpMcpClient implements McpClient {
  private sessionId?: string
  negotiatedVersion = MCP_PROTOCOL_VERSION
  serverVersion?: string
  constructor(private endpoint: string, private token?: string, private maxBytes = 1_000_000, private extraHeaders: Record<string, string> = {}) {}
  async rpc(method: string, params: Record<string, unknown>, isNotification = false, timeoutMs = 30000) {
    const msg: Record<string, unknown> = { jsonrpc: '2.0', method, params }
    if (!isNotification) msg.id = 1
    const headers: Record<string, string> = {
      ...this.extraHeaders,   // per-connection headers some servers take credentials in (e.g. Litmus); set by the gateway only
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': this.negotiatedVersion,
    }
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId
    const res = await fetch(this.endpoint, { method: 'POST', headers, body: JSON.stringify(msg), signal: AbortSignal.timeout(timeoutMs) })
    const sid = res.headers.get('mcp-session-id')
    if (sid) this.sessionId = sid
    if (isNotification) return null
    if (!res.ok) throw new Error(`MCP server returned HTTP ${res.status}`)
    const text = await readCapped(res, this.maxBytes)
    const body = parseMcpBody(res.headers.get('content-type') || '', text)
    if (!body) throw new Error('MCP server returned an unparseable response')
    if (body.error) throw new Error(`MCP error: ${(body.error as { message?: string }).message || JSON.stringify(body.error)}`)
    return body
  }
  close() { /* stateless */ }
}

// -- Legacy HTTP+SSE (GET stream + POST message endpoint) ---------------------
class SseMcpClient implements McpClient {
  negotiatedVersion = MCP_PROTOCOL_VERSION
  serverVersion?: string
  private messageUrl = ''
  private ctrl = new AbortController()
  private pending = new Map<number, Pending>()
  private nextId = 1
  private closed = false
  private ready: Promise<void>
  private resolveReady!: () => void
  private rejectReady!: (e: Error) => void
  constructor(private sseUrl: string, private token?: string, private maxBytes = 1_000_000) {
    this.ready = new Promise((res, rej) => { this.resolveReady = res; this.rejectReady = rej })
  }
  async open(timeoutMs: number) {
    const headers: Record<string, string> = { Accept: 'text/event-stream' }
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`
    const res = await fetch(this.sseUrl, { method: 'GET', headers, signal: this.ctrl.signal })
    if (!res.ok || !res.body) throw new Error(`MCP SSE connect failed: HTTP ${res.status}`)
    this.readLoop(res.body).catch(e => this.failAll(e as Error))
    const timer = setTimeout(() => this.rejectReady(new Error('MCP SSE: server sent no endpoint event in time')), timeoutMs)
    try { await this.ready } finally { clearTimeout(timer) }
  }
  private async readLoop(stream: ReadableStream<Uint8Array>) {
    const reader = stream.getReader()
    const dec = new TextDecoder()
    let buf = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let idx: number
        while ((idx = buf.indexOf('\n\n')) >= 0) { const raw = buf.slice(0, idx); buf = buf.slice(idx + 2); this.handleEvent(raw) }
        if (buf.length > Math.max(2_000_000, this.maxBytes * 2)) throw new Error('MCP SSE stream exceeded buffer limit')
      }
    } finally { try { reader.releaseLock() } catch {} }
    if (!this.closed) this.failAll(new Error('MCP SSE stream closed by server'))
  }
  private handleEvent(raw: string) {
    let event = 'message'; const data: string[] = []
    for (const line of raw.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^\s/, ''))
    }
    const payload = data.join('\n')
    if (event === 'endpoint') {
      try { this.messageUrl = new URL(payload, this.sseUrl).toString() } catch { this.messageUrl = payload }
      this.resolveReady()
      return
    }
    if (!payload) return
    try {
      const msg = JSON.parse(payload) as Record<string, unknown>
      const id = msg.id as number | undefined
      if (id != null && this.pending.has(id)) {
        const p = this.pending.get(id)!; this.pending.delete(id); clearTimeout(p.timer)
        if (msg.error) p.reject(new Error(`MCP error: ${(msg.error as { message?: string }).message || JSON.stringify(msg.error)}`))
        else p.resolve(msg)
      }
    } catch { /* ignore non-JSON keepalives */ }
  }
  private failAll(e: Error) {
    try { this.rejectReady(e) } catch {}
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(e) }
    this.pending.clear()
  }
  async rpc(method: string, params: Record<string, unknown>, isNotification = false, timeoutMs = 30000) {
    await this.ready
    if (!this.messageUrl) throw new Error('MCP SSE: no message endpoint advertised')
    // The message URL is chosen by the server (via the endpoint event) — re-validate it against the
    // SSRF guard so a server can't redirect our POSTs at an internal address.
    const safe = await assertUrlSafe(this.messageUrl, 'lan')
    if (!safe.ok) throw new Error(`MCP SSE message endpoint blocked: ${safe.reason}`)
    const id = this.nextId++
    const msg: Record<string, unknown> = { jsonrpc: '2.0', method, params }
    if (!isNotification) msg.id = id
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`
    let waiter: Promise<Record<string, unknown> | null> | null = null
    if (!isNotification) {
      waiter = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('MCP SSE: timed out waiting for response')) }, timeoutMs)
        this.pending.set(id, { resolve, reject, timer })
      })
    }
    const res = await fetch(this.messageUrl, { method: 'POST', headers, body: JSON.stringify(msg), signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok && res.status !== 202) {
      const p = this.pending.get(id); if (p) { clearTimeout(p.timer); this.pending.delete(id) }
      throw new Error(`MCP SSE POST failed: HTTP ${res.status}`)
    }
    if (isNotification) return null
    // Most SSE servers ack the POST (200/202, empty) and deliver the result on the stream; a few
    // return it inline. Use an inline result if present, otherwise wait on the stream.
    try {
      const text = await readCapped(res, this.maxBytes)
      const body = parseMcpBody(res.headers.get('content-type') || '', text)
      if (body && body.id === id && (body.result !== undefined || body.error !== undefined)) {
        const p = this.pending.get(id); if (p) { clearTimeout(p.timer); this.pending.delete(id) }
        if (body.error) throw new Error(`MCP error: ${(body.error as { message?: string }).message || JSON.stringify(body.error)}`)
        return body
      }
    } catch (e) { if (!this.pending.has(id)) throw e /* inline error */ }
    return await waiter!
  }
  close() { this.closed = true; try { this.ctrl.abort() } catch {}; this.failAll(new Error('closed')) }
}

// -- stdio (local subprocess, newline-delimited JSON-RPC) ---------------------
// Launching a subprocess from admin config is a real surface, so it is restricted to a small set of
// known MCP launchers (no shell, literal argv) and can be disabled with MCP_STDIO_ENABLED=0.
const STDIO_ALLOWED = new Set(['docker', 'npx', 'node', 'uvx', 'uv', 'python', 'python3', 'deno', 'bunx', 'bun'])
function splitCommand(cmd: string): string[] {
  const out: string[] = []; let cur = ''; let q: string | null = null
  for (const c of cmd) {
    if (q) { if (c === q) q = null; else cur += c }
    else if (c === '"' || c === "'") q = c
    else if (/\s/.test(c)) { if (cur) { out.push(cur); cur = '' } }
    else cur += c
  }
  if (cur) out.push(cur)
  return out
}
class StdioMcpClient implements McpClient {
  negotiatedVersion = MCP_PROTOCOL_VERSION
  serverVersion?: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private proc: any
  private pending = new Map<number, Pending>()
  private nextId = 1
  private buf = ''
  private closed = false
  constructor(private command: string, private maxBytes = 1_000_000) {}
  async spawnProc() {
    if (process.env.MCP_STDIO_ENABLED === '0') throw new Error('MCP stdio transport is disabled on this server (MCP_STDIO_ENABLED=0)')
    const argv = splitCommand(this.command)
    if (!argv.length) throw new Error('MCP stdio: empty command')
    const bin = (argv[0].split('/').pop() || argv[0])
    if (!STDIO_ALLOWED.has(bin)) throw new Error(`MCP stdio: "${bin}" is not an allowed launcher (allowed: ${[...STDIO_ALLOWED].join(', ')})`)
    const { spawn } = await import('node:child_process')
    this.proc = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] })
    this.proc.stdout.setEncoding('utf8')
    this.proc.stdout.on('data', (chunk: string) => this.onData(chunk))
    this.proc.on('error', (e: Error) => this.failAll(e))
    this.proc.on('exit', (code: number | null) => { if (!this.closed) this.failAll(new Error(`MCP stdio process exited (code ${code})`)) })
  }
  private onData(chunk: string) {
    this.buf += chunk
    let idx: number
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim(); this.buf = this.buf.slice(idx + 1)
      if (!line) continue
      try {
        const msg = JSON.parse(line) as Record<string, unknown>
        const id = msg.id as number | undefined
        if (id != null && this.pending.has(id)) {
          const p = this.pending.get(id)!; this.pending.delete(id); clearTimeout(p.timer)
          if (msg.error) p.reject(new Error(`MCP error: ${(msg.error as { message?: string }).message || JSON.stringify(msg.error)}`))
          else p.resolve(msg)
        }
      } catch { /* server may log non-JSON to stdout; ignore */ }
    }
    if (this.buf.length > Math.max(2_000_000, this.maxBytes * 2)) this.buf = this.buf.slice(-Math.max(1_000_000, this.maxBytes))
  }
  private failAll(e: Error) { for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(e) } this.pending.clear() }
  async rpc(method: string, params: Record<string, unknown>, isNotification = false, timeoutMs = 30000) {
    const id = this.nextId++
    const msg: Record<string, unknown> = { jsonrpc: '2.0', method, params }
    if (!isNotification) msg.id = id
    const line = JSON.stringify(msg) + '\n'
    if (isNotification) { this.proc.stdin.write(line); return null }
    return await new Promise<Record<string, unknown> | null>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('MCP stdio: response timeout')) }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.proc.stdin.write(line)
    })
  }
  close() { this.closed = true; try { this.proc?.kill() } catch {}; this.failAll(new Error('closed')) }
}

// Read a fetch Response body as text, aborting once it exceeds maxBytes so a
// hostile server can't stream an unbounded payload into memory/context.
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return await res.text()
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.length
        if (total > maxBytes) { try { await reader.cancel() } catch {} ; throw new Error(`MCP response exceeded ${maxBytes} bytes`) }
        chunks.push(value)
      }
    }
  } finally { try { reader.releaseLock() } catch {} }
  return Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8')
}

// Connect + MCP handshake (initialize → notifications/initialized) for the chosen transport.
export async function mcpConnect(endpoint: string, token?: string, timeoutMs = 15000, transport: McpTransport = 'http', maxBytes = 1_000_000, extraHeaders?: Record<string, string>): Promise<McpClient> {
  let client: McpClient
  if (transport === 'stdio') {
    // No URL/SSRF check — `endpoint` is a launcher command, guarded in spawnProc().
    const sc = new StdioMcpClient(endpoint, maxBytes); await sc.spawnProc(); client = sc
  } else {
    // SSRF guard: these endpoints are admin-supplied URLs the SERVER fetches, so a malicious or
    // re-pointed endpoint could reach internal services. Validate at CALL time, not just at
    // registration (SSE re-validates its server-advertised message URL too). 'lan' mode: on-prem MCP
    // sidecars live on the plant/compose network, so private IPs are allowed while loopback (Mosaic's
    // own API) and cloud-metadata stay blocked.
    const safe = await assertUrlSafe(endpoint, 'lan')
    if (!safe.ok) throw new Error(`MCP endpoint blocked: ${safe.reason}`)
    if (transport === 'sse' && extraHeaders && Object.keys(extraHeaders).length) throw new Error('per-connection headers need the Streamable HTTP transport')
    if (transport === 'sse') { const s = new SseMcpClient(endpoint, token, maxBytes); await s.open(timeoutMs); client = s }
    else client = new HttpMcpClient(endpoint, token, maxBytes, extraHeaders)
  }
  const init = await client.rpc('initialize', { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'mosaic', version: '1.0' } }, false, timeoutMs)
  const sv = String(((init?.result as Record<string, unknown> | undefined)?.protocolVersion) || '')
  if (sv) { client.serverVersion = sv; if (MCP_KNOWN_VERSIONS.includes(sv)) client.negotiatedVersion = sv }
  try { await client.rpc('notifications/initialized', {}, true, timeoutMs) } catch { /* non-fatal */ }
  return client
}
