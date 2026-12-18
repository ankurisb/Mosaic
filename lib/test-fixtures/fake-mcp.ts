// lib/test-fixtures/fake-mcp.ts — a scriptable Streamable-HTTP MCP server for tests.
// Each test sets the tool list and per-tool handlers to reproduce a specific failure: write tools,
// tools that change between runs, huge results, tool errors, slow replies, dropped sessions,
// prompt-injection text. Not shipped in the app (only imported by *.test.ts).

import http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface FakeTool { name: string; description?: string; inputSchema?: unknown; annotations?: Record<string, unknown> }
export type Handler = (args: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>

export interface FakeMcp {
  url: string
  tools: FakeTool[]
  handlers: Record<string, Handler>
  protocolVersion: string
  stats: { initialize: number; calls: Record<string, number>; maxInflight: number; inflight: number; lastProtocolHeader?: string }
  /** When set, the next N tools/call requests fail at the HTTP layer (simulates a dropped session). */
  failNextCalls: number
  /** When set, every request must carry a bearer token this accepts, else HTTP 401. */
  requireToken?: (token: string) => boolean
  close(): Promise<void>
}

export async function startFakeMcp(init: Partial<Pick<FakeMcp, 'tools' | 'handlers' | 'protocolVersion'>> = {}): Promise<FakeMcp> {
  const state: FakeMcp = {
    url: '', tools: init.tools || [], handlers: init.handlers || {}, protocolVersion: init.protocolVersion || '2025-06-18',
    stats: { initialize: 0, calls: {}, maxInflight: 0, inflight: 0 }, failNextCalls: 0,
    close: async () => {},
  }
  let session = 0
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (state.requireToken) {
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
      if (!state.requireToken(tok)) { res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"invalid_token"}'); return }
    }
    const msg = JSON.parse(raw || '{}') as { id?: number; method: string; params?: Record<string, unknown> }
    state.stats.lastProtocolHeader = String(req.headers['mcp-protocol-version'] || '')
    const reply = (obj: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(200, { 'Content-Type': 'application/json', ...headers })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...obj as object }))
    }
    if (msg.method === 'initialize') {
      state.stats.initialize++
      reply({ result: { protocolVersion: state.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } }, { 'Mcp-Session-Id': `s${++session}` })
      return
    }
    if (msg.method === 'notifications/initialized') { res.writeHead(202).end(); return }
    if (msg.method === 'tools/list') { reply({ result: { tools: state.tools } }); return }
    if (msg.method === 'tools/call') {
      const name = String(msg.params?.name)
      state.stats.calls[name] = (state.stats.calls[name] || 0) + 1
      if (state.failNextCalls > 0) { state.failNextCalls--; res.writeHead(404).end('session not found'); return }
      const h = state.handlers[name]
      if (!h) { reply({ error: { code: -32602, message: `Unknown tool ${name}` } }); return }
      state.stats.inflight++; state.stats.maxInflight = Math.max(state.stats.maxInflight, state.stats.inflight)
      try { reply({ result: await h((msg.params?.arguments || {}) as Record<string, unknown>) }) }
      finally { state.stats.inflight-- }
      return
    }
    reply({ error: { code: -32601, message: 'method not found' } })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  state.close = () => new Promise<void>(r => { server.closeAllConnections?.(); server.close(() => r()) })
  return state
}

export const text = (v: unknown) => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v) }] })
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** Legacy HTTP+SSE flavour (what Spring-AI servers such as ThingsBoard's MCP expose): GET /sse opens
 *  a stream that first announces a message URL; POSTs there are acked 202 and answered on the stream. */
export async function startFakeSseMcp(tools: FakeTool[], handlers: Record<string, Handler>): Promise<{ url: string; initialize: () => number; close: () => Promise<void> }> {
  let inits = 0
  const streams = new Map<string, http.ServerResponse>()
  let n = 0
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://x')
    if (req.method === 'GET' && u.pathname === '/sse') {
      const sid = `s${++n}`
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      res.write(`event: endpoint\ndata: /message?sessionId=${sid}\n\n`)
      streams.set(sid, res)
      req.on('close', () => streams.delete(sid))
      return
    }
    if (req.method === 'POST' && u.pathname === '/message') {
      let raw = ''; for await (const c of req) raw += c
      const msg = JSON.parse(raw) as { id?: number; method: string; params?: Record<string, unknown> }
      const out = streams.get(String(u.searchParams.get('sessionId')))
      res.writeHead(202).end()
      if (!out || msg.id == null) return
      let payload: Record<string, unknown>
      if (msg.method === 'initialize') { inits++; payload = { result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-sse', version: '1' } } } }
      else if (msg.method === 'tools/list') payload = { result: { tools } }
      else if (msg.method === 'tools/call') { const h = handlers[String(msg.params?.name)]; payload = h ? { result: await h((msg.params?.arguments || {}) as Record<string, unknown>) } : { error: { code: -32602, message: 'unknown tool' } } }
      else payload = { error: { code: -32601, message: 'method not found' } }
      out.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...payload })}\n\n`)
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sse`
  return { url, initialize: () => inits, close: () => new Promise<void>(r => { for (const s of streams.values()) s.end(); server.closeAllConnections?.(); server.close(() => r()) }) }
}

/** Minimal OAuth 2.0 token endpoint (client_credentials). Tokens expire after `ttlSec`. */
export async function startFakeOAuth(clientId: string, clientSecret: string, ttlSec = 3600): Promise<{ url: string; issued: number; valid: (t: string) => boolean; revokeAll: () => void; setTtl: (s: number) => void; close: () => Promise<void> }> {
  let n = 0, ttl = ttlSec
  const live = new Map<string, number>()
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c
    const f = new URLSearchParams(raw)
    if (f.get('grant_type') !== 'client_credentials' || f.get('client_id') !== clientId || f.get('client_secret') !== clientSecret) {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'invalid_client', error_description: `bad secret ${f.get('client_secret')}` })); return
    }
    const tok = `tok-${++n}`
    live.set(tok, Date.now() + ttl * 1000)
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ access_token: tok, token_type: 'Bearer', expires_in: ttl }))
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/token`,
    get issued() { return n },
    valid: (t: string) => (live.get(t) || 0) > Date.now(),
    revokeAll: () => live.clear(),
    setTtl: (s: number) => { ttl = s },
    close: () => new Promise<void>(r => { server.closeAllConnections?.(); server.close(() => r()) }),
  }
}
