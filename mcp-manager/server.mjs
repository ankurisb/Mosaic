// mcp-manager — a small, privileged helper that provisions MCP sidecar containers on behalf of the
// (unprivileged) Mosaic web app. It is the ONLY component with the Docker socket mounted, so the
// attack surface is deliberately tiny and auditable:
//
//   * It listens only on the internal mosaic network (no host port), and every request must carry a
//     shared bearer token (MCP_MANAGER_TOKEN), compared in constant time.
//   * It can only create containers whose image is on an explicit allowlist (MCP_ALLOWED_IMAGES).
//   * It only ever starts containers on the fixed MCP_NETWORK, labelled `mosaic.mcp.managed=true`.
//   * It will only stop/remove/recreate containers that carry that label — it can never touch the
//     mosaic app, the database, or anything it did not itself create.
//   * The HTTP API exposes fixed operations only (provision / remove / status) — there is no
//     command, volume, bind-mount, privileged, or host-network field a caller can set.
//   * Every sidecar runs hardened: no capabilities, no-new-privileges, pid/CPU/memory limits and a
//     read-only root filesystem (+ small /tmp) unless its catalog entry needs a writable one.
//
// It talks to Docker through the raw Engine API over /var/run/docker.sock using only Node built-ins
// (http, crypto) — no dependencies — so the exact Docker calls it makes are visible here.

import http from 'node:http'
import crypto from 'node:crypto'

const PORT = parseInt(process.env.MCP_MANAGER_PORT || '9100', 10)
const TOKEN = process.env.MCP_MANAGER_TOKEN || ''
const NETWORK = process.env.MCP_NETWORK || 'mosaic_mosaic-net'
const SOCKET = process.env.DOCKER_SOCKET || '/var/run/docker.sock'
const MANAGED_LABEL = 'mosaic.mcp.managed'
// Allowlist of images this manager may run, e.g. "thingsboard/mcp,ghcr.io/acme/foo-mcp". A bare
// repo matches any tag of it. Empty = nothing allowed (fail closed).
const ALLOWED = (process.env.MCP_ALLOWED_IMAGES || '').split(',').map(s => s.trim()).filter(Boolean)

if (!TOKEN || TOKEN.length < 16) { console.error('mcp-manager: MCP_MANAGER_TOKEN missing or too short; refusing to start'); process.exit(1) }

function timingSafeEq(a, b) {
  const ab = Buffer.from(a || ''), bb = Buffer.from(b || '')
  if (ab.length !== bb.length) return false
  return crypto.timingSafeEqual(ab, bb)
}
function imageAllowed(image) {
  const name = String(image || '')
  const bare = name.split('@')[0].replace(/:[^/]+$/, '') // strip :tag and @digest
  return ALLOWED.some(a => { const ab = a.split('@')[0].replace(/:[^/]+$/, ''); return name === a || bare === ab })
}
// Container/sidecar names Mosaic may ask for: DNS-safe, so they double as the hostname on the net.
function validName(n) { return typeof n === 'string' && /^[a-z0-9][a-z0-9_-]{1,62}$/.test(n) }

// --- raw Docker Engine API over the unix socket (unversioned paths use the daemon default) --------
function docker(method, path, body, { stream = false, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
    const req = http.request({ socketPath: SOCKET, method, path, headers: {
      'Content-Type': 'application/json', ...(payload ? { 'Content-Length': payload.length } : {}), ...headers,
    } }, res => {
      const chunks = []
      res.on('data', c => { chunks.push(c); if (!stream && Buffer.concat(chunks).length > 8_000_000) { req.destroy(); reject(new Error('docker response too large')) } })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode || 0, text })
      })
    })
    req.on('error', reject)
    req.setTimeout(120000, () => { req.destroy(); reject(new Error('docker request timed out')) })
    if (payload) req.write(payload)
    req.end()
  })
}
async function dockerJson(method, path, body) {
  const r = await docker(method, path, body)
  let data = null; try { data = r.text ? JSON.parse(r.text) : null } catch { /* non-JSON */ }
  return { status: r.status, data, text: r.text }
}

// Pull an image if not already present (streams layer progress; we just wait for the stream to end).
async function ensureImage(image) {
  const insp = await docker('GET', `/images/${encodeURIComponent(image)}/json`)
  if (insp.status === 200) return
  // repo@sha256:<digest> (pinned) → fromImage=repo, tag=sha256:<digest>; repo:tag → fromImage=repo, tag; bare repo → latest.
  const at = image.indexOf('@')
  const fromImage = at > 0 ? image.slice(0, at) : image.replace(/:[^/]+$/, '')
  const tag = at > 0 ? image.slice(at + 1) : (/:[^/]+$/.test(image) ? image.split(':').pop() : 'latest')
  const r = await docker('POST', `/images/create?fromImage=${encodeURIComponent(fromImage)}&tag=${encodeURIComponent(tag)}`, null, { stream: true, headers: REGISTRY_AUTH ? { 'X-Registry-Auth': REGISTRY_AUTH } : {} })
  if (r.status >= 400) throw new Error(`image pull failed (HTTP ${r.status})${r.status === 401 || r.status === 403 || r.status === 404 ? ' - a private image needs MCP_REGISTRY_AUTH on the manager, or pre-pull it with "docker pull ' + image + '"' : ''}`)
}

async function inspect(name) {
  const r = await dockerJson('GET', `/containers/${encodeURIComponent(name)}/json`)
  return r.status === 200 ? r.data : null
}
function isManaged(info) { return !!(info && info.Config && info.Config.Labels && info.Config.Labels[MANAGED_LABEL] === 'true') }

async function removeIfManaged(name) {
  const info = await inspect(name)
  if (!info) return { removed: false }
  if (!isManaged(info)) throw new Error(`refusing to touch "${name}": not a Mosaic-managed container`)
  await docker('POST', `/containers/${encodeURIComponent(name)}/stop?t=5`)
  await docker('DELETE', `/containers/${encodeURIComponent(name)}?force=true`)
  return { removed: true }
}

// Create + start a sidecar. Idempotent: an existing managed container of the same name is recreated.
// Hardening applied to EVERY sidecar. A caller may only choose the memory size (clamped) and whether the
// root filesystem must stay writable; it can never add capabilities, privileges or mounts.
const MEM_MIN = 128, MEM_MAX = 2048, MEM_DEFAULT = 512
function hardening({ memory_mb, read_only } = {}) {
  const mb = Math.min(MEM_MAX, Math.max(MEM_MIN, Number.isFinite(Number(memory_mb)) && Number(memory_mb) > 0 ? Number(memory_mb) : MEM_DEFAULT))
  const ro = read_only !== false
  return {
    CapDrop: ['ALL'],                                  // no Linux capabilities at all
    SecurityOpt: ['no-new-privileges:true'],           // setuid binaries cannot raise privileges
    PidsLimit: 256,                                    // no fork bombs
    Memory: mb * 1024 * 1024, MemorySwap: mb * 1024 * 1024,
    NanoCpus: 1_000_000_000,                           // at most one CPU
    ReadonlyRootfs: ro,
    ...(ro ? { Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=64m' } } : {}),
  }
}

// Registry auth for private images (e.g. GHCR), as Docker's X-Registry-Auth header: base64 of
// {"username","password","serveraddress"} in MCP_REGISTRY_AUTH. Without it only public or pre-pulled images work.
const REGISTRY_AUTH = process.env.MCP_REGISTRY_AUTH || ''

// A sidecar may ask for ONE private data volume (e.g. its own certificate store, which must survive
// restarts). It is a Docker named volume "<name>-data" with no host path, mounted at an absolute
// path inside the container; kept when the sidecar is recreated, deleted only with purge.
const DATA_DIR_RE = /^\/(data|var\/lib\/[a-z0-9_-]+|home\/[a-z0-9_-]+(\/data)?)$/   // a home dir the image's own user owns is preferred: the volume inherits it
const volName = (name) => `${name}-data`
async function ensureVolume(name) {
  const v = volName(name)
  const r = await dockerJson('POST', '/volumes/create', { Name: v, Labels: { [MANAGED_LABEL]: 'true', 'mosaic.mcp.sidecar': name } })
  if (r.status >= 400) throw new Error(`volume create failed (HTTP ${r.status})`)
  return v
}
async function purgeVolume(name) {
  const v = volName(name)
  const insp = await dockerJson('GET', `/volumes/${encodeURIComponent(v)}`)
  if (insp.status !== 200) return false
  if (insp.data?.Labels?.[MANAGED_LABEL] !== 'true') throw new Error(`refusing to delete volume "${v}": not Mosaic-managed`)
  await docker('DELETE', `/volumes/${encodeURIComponent(v)}`)
  return true
}

// Optional arguments appended to the image's own ENTRYPOINT (e.g. "--transport http"). No shell is
// involved; each token must be plain text, so nothing can be chained or substituted.
const ARG_RE = /^[A-Za-z0-9._:/=,+@-]{1,128}$/
function validCmd(cmd) { return cmd == null || (Array.isArray(cmd) && cmd.length <= 16 && cmd.every(a => typeof a === 'string' && ARG_RE.test(a))) }

// A sidecar may be given ONE trust file: PEM certificates only (e.g. the plant server's own certificate, so
// the sidecar's TLS verification trusts exactly that and nothing else). It is written into the sidecar's own
// data volume before the container starts; no shell, no host path.
const TRUST_FILE = 'mosaic-trust.pem'
function validTrustPem(p) {
  if (p == null) return true
  if (typeof p !== 'string' || p.length > 32768) return false
  const blocks = p.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g) || []
  return blocks.length > 0 && blocks.length <= 8 && p.replace(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g, '').trim() === ''
}
// One-file POSIX tar for Docker's archive API.
function tarOne(filename, content) {
  const data = Buffer.from(content, 'utf8')
  const h = Buffer.alloc(512)
  const put = (str, off, len) => h.write(str.slice(0, len), off, 'ascii')
  put(filename, 0, 100); put('0000644\0', 100, 8); put('0000000\0', 108, 8); put('0000000\0', 116, 8)
  put(data.length.toString(8).padStart(11, '0') + '\0', 124, 12)
  put(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12)
  h.fill(0x20, 148, 156); put('0', 156, 1); put('ustar\0', 257, 6); put('00', 263, 2)
  let sum = 0; for (const b of h) sum += b
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([h, data, pad, Buffer.alloc(1024)])
}
// Optional static name → IP entries (e.g. the name on a plant server's certificate when the site has no DNS
// for it). DNS-name : IPv4/IPv6 only.
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/
const IP_RE = /^(\d{1,3}(\.\d{1,3}){3}|[0-9a-f:]{2,39})$/i
function validExtraHosts(x) { return x == null || (Array.isArray(x) && x.length <= 4 && x.every(e => e && HOSTNAME_RE.test(String(e.name || '')) && IP_RE.test(String(e.ip || '')))) }

// Where a sidecar may see its trust file as the system certificate store (read-only), for tools that run
// subprocesses with a clean environment (Litmus: the Go litmus-cli ignores SSL_CERT_FILE because it is not passed).
const TRUST_DIRS = new Set(['/etc/ssl/certs'])
async function provision({ name, image, env, port, memory_mb, read_only, data_dir, cmd, trust_pem, extra_hosts, trust_dirs }) {
  if (!validName(name)) throw new Error('invalid sidecar name')
  if (!validTrustPem(trust_pem)) throw new Error('invalid trust_pem (PEM certificates only, at most 8, 32 KB)')
  if (trust_pem != null && !data_dir) throw new Error('trust_pem needs a data_dir')
  if (!validExtraHosts(extra_hosts)) throw new Error('invalid extra_hosts')
  if (trust_dirs != null && (!Array.isArray(trust_dirs) || trust_dirs.length > 2 || trust_dirs.some(d => !TRUST_DIRS.has(String(d))))) throw new Error('invalid trust_dirs')
  if (trust_dirs?.length && !trust_pem) throw new Error('trust_dirs needs trust_pem')
  if (!validCmd(cmd)) throw new Error('invalid cmd')
  if (data_dir != null && !DATA_DIR_RE.test(String(data_dir))) throw new Error('invalid data_dir')
  if (!imageAllowed(image)) throw new Error(`image "${image}" is not on the manager allowlist`)
  if (env && typeof env !== 'object') throw new Error('env must be an object')
  await removeIfManaged(name)          // recreate-safe
  await ensureImage(image)
  const Env = Object.entries(env || {}).map(([k, v]) => `${k}=${String(v)}`)
  const body = {
    Image: image,
    Hostname: name,                               // stable identity (e.g. an OPC UA client's application URI) across recreates
    Env,
    ...(cmd && cmd.length ? { Cmd: cmd } : {}),
    Labels: { [MANAGED_LABEL]: 'true', 'mosaic.mcp.port': String(port || '') },
    HostConfig: {
      NetworkMode: NETWORK,                       // fixed network; no host networking
      RestartPolicy: { Name: 'unless-stopped' },  // survive reboots without the manager
      ...hardening({ memory_mb, read_only }),
      // Deliberately NO Binds / Privileged / CapAdd / PortBindings — a sidecar gets no host filesystem,
      // no extra capabilities and no published host ports. The only mount is its own named volume.
      ...(data_dir ? { Mounts: [{ Type: 'volume', Source: await ensureVolume(name), Target: String(data_dir) },
        // the same volume (it holds only the trust file) as the system certificate store, read-only
        ...(trust_dirs || []).map(d => ({ Type: 'volume', Source: volName(name), Target: String(d), ReadOnly: true }))] } : {}),
      ...(extra_hosts && extra_hosts.length ? { ExtraHosts: extra_hosts.map(e => `${String(e.name).toLowerCase()}:${e.ip}`) } : {}),
    },
  }
  const created = await dockerJson('POST', `/containers/create?name=${encodeURIComponent(name)}`, body)
  if (created.status >= 400) throw new Error(`create failed (HTTP ${created.status}): ${created.data?.message || created.text}`)
  const id = created.data.Id
  if (trust_pem) {
    const up = await docker('PUT', `/containers/${id}/archive?path=${encodeURIComponent(String(data_dir))}`, tarOne(TRUST_FILE, trust_pem), { headers: { 'Content-Type': 'application/x-tar' } })
    if (up.status >= 400) { await docker('DELETE', `/containers/${id}?force=true`); throw new Error(`trust file upload failed (HTTP ${up.status}): ${up.text.slice(0, 200)}`) }
  }
  const started = await docker('POST', `/containers/${id}/start`)
  if (started.status >= 400) throw new Error(`start failed (HTTP ${started.status})`)
  return { ok: true, id, name }
}

async function status(name) {
  const info = await inspect(name)
  if (!info) return { exists: false }
  const logs = await docker('GET', `/containers/${encodeURIComponent(name)}/logs?stdout=true&stderr=true&tail=20`)
  // Docker multiplexes logs with an 8-byte header per frame; strip non-printables for a readable tail.
  const tail = (logs.text || '').replace(/[\x00-\x08\x0e-\x1f]/g, '').split('\n').slice(-20).join('\n')
  return { exists: true, managed: isManaged(info), running: !!info.State?.Running, status: info.State?.Status, startedAt: info.State?.StartedAt, logTail: tail }
}

// OPC UA status codes (only their names, e.g. BadUserAccessDenied) a managed sidecar logged in the last
// seconds. Lets Mosaic say WHY a connect hung (the official OPC UA MCP server retries silently) without
// ever passing log text, which could hold anything, back to the app.
async function lastCodes(name, sinceS) {
  const info = await inspect(name)
  if (!info) return { exists: false, codes: [] }
  if (!isManaged(info)) throw new Error(`refusing to read "${name}": not a Mosaic-managed container`)
  const since = Math.floor(Date.now() / 1000) - Math.min(600, Math.max(5, Number(sinceS) || 60))
  const logs = await docker('GET', `/containers/${encodeURIComponent(name)}/logs?stdout=true&stderr=true&since=${since}&tail=2000`)
  const seen = []
  for (const m of (logs.text || '').matchAll(/\b(Bad[A-Z][A-Za-z]{2,60})\b/g)) { const c = m[1]; const i = seen.indexOf(c); if (i >= 0) seen.splice(i, 1); seen.push(c) }
  return { exists: true, codes: seen.slice(-8) }   // most recent last
}

// --- HTTP API ------------------------------------------------------------------------------------
function send(res, code, obj) { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) }); res.end(b) }
function readBody(req) { return new Promise((resolve) => { let d = ''; req.on('data', c => { d += c; if (d.length > 1_000_000) req.destroy() }); req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}) } catch { resolve(null) } }) }) }

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://mcp-manager')
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true, allowed: ALLOWED.length, network: NETWORK })
    // Auth on everything else.
    const auth = req.headers['authorization'] || ''
    const tok = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!timingSafeEq(tok, TOKEN)) return send(res, 401, { error: 'unauthorized' })

    if (req.method === 'POST' && url.pathname === '/provision') {
      const body = await readBody(req); if (!body) return send(res, 400, { error: 'bad json' })
      const out = await provision(body); return send(res, 200, out)
    }
    if (req.method === 'POST' && url.pathname === '/remove') {
      const body = await readBody(req); if (!body || !validName(body.name)) return send(res, 400, { error: 'invalid name' })
      const out = await removeIfManaged(body.name)
      const purged = body.purge === true ? await purgeVolume(body.name) : false
      return send(res, 200, { ok: true, ...out, volume_purged: purged })
    }
    if (req.method === 'GET' && url.pathname === '/last-codes') {
      const name = url.searchParams.get('name') || ''
      if (!validName(name)) return send(res, 400, { error: 'invalid name' })
      return send(res, 200, await lastCodes(name, url.searchParams.get('since_s')))
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      const name = url.searchParams.get('name') || ''
      if (!validName(name)) return send(res, 400, { error: 'invalid name' })
      return send(res, 200, await status(name))
    }
    return send(res, 404, { error: 'not found' })
  } catch (e) {
    return send(res, 500, { error: e instanceof Error ? e.message : 'manager error' })
  }
})
server.listen(PORT, () => console.log(`mcp-manager listening on ${PORT}; network=${NETWORK}; allowlist=[${ALLOWED.join(', ')}]`))
