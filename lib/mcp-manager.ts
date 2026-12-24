// Client for the mcp-manager sidecar (see mcp-manager/server.mjs). The Mosaic web app is
// unprivileged — it never touches Docker — and instead asks the manager to provision / remove /
// inspect MCP sidecars over a narrow, token-authenticated API on the internal network.

const MANAGER_URL = process.env.MCP_MANAGER_URL || 'http://mcp-manager:9100'
const MANAGER_TOKEN = process.env.MCP_MANAGER_TOKEN || ''

export function managerConfigured(): boolean { return !!MANAGER_TOKEN }

async function call(method: string, path: string, body?: unknown, timeoutMs = 180000): Promise<Record<string, unknown>> {
  if (!MANAGER_TOKEN) throw new Error('MCP manager is not configured on this server (MCP_MANAGER_TOKEN unset)')
  const res = await fetch(`${MANAGER_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MANAGER_TOKEN}` },
    body: body != null ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  let data: Record<string, unknown> = {}
  try { data = text ? JSON.parse(text) : {} } catch { /* non-JSON */ }
  if (!res.ok) throw new Error(String(data.error || `manager HTTP ${res.status}`))
  return data
}

export async function provisionSidecar(args: { name: string; image: string; env: Record<string, string>; port: number; memory_mb?: number; read_only?: boolean; data_dir?: string; cmd?: string[]; trust_pem?: string; extra_hosts?: Array<{ name: string; ip: string }>; trust_dirs?: string[] }): Promise<{ ok: boolean; id?: string }> {
  return call('POST', '/provision', args) as Promise<{ ok: boolean; id?: string }>
}
/** purge: also delete the sidecar's private data volume (only when the connection itself is deleted). */
export async function removeSidecar(name: string, opts: { purge?: boolean } = {}): Promise<void> { await call('POST', '/remove', { name, purge: !!opts.purge }, 30000) }
export async function sidecarStatus(name: string): Promise<Record<string, unknown>> { return call('GET', `/status?name=${encodeURIComponent(name)}`, undefined, 15000) }
/** OPC UA status-code names a managed sidecar logged recently (no log text). */
export async function sidecarLastCodes(name: string, sinceS = 60): Promise<string[]> {
  const r = await call('GET', `/last-codes?name=${encodeURIComponent(name)}&since_s=${sinceS}`, undefined, 10000)
  return Array.isArray(r.codes) ? (r.codes as unknown[]).map(String).filter(c => /^Bad[A-Za-z]+$/.test(c)) : []
}
export async function managerHealth(): Promise<Record<string, unknown>> { return call('GET', '/health', undefined, 8000) }
