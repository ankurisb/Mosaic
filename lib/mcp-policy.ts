// lib/mcp-policy.ts — pure (no I/O) policy logic for MCP tools.
//
// Mosaic is read-mostly by design and MCP servers in plants can expose tools that WRITE to the
// process (OPC UA node writes, PLC setpoints, Litmus device config). These helpers decide, per tool:
//   • its class:   'read' | 'write' | 'ot_write' | 'unknown'
//   • the default admin decision when it first appears (deny-by-default; only clear reads pre-ticked)
//   • whether a call may proceed given the admin policy and global switches
// plus tool-list fingerprinting (to catch a server quietly adding tools) and description sanitising
// (tool text goes into the system prompt and is untrusted).

import { createHash } from 'node:crypto'

export type ToolClass = 'read' | 'write' | 'ot_write' | 'unknown'
// A read that can return credentials (tokens, keys, passwords) is still a read, but it is not
// pre-approved: suggested 'block' with an explicit reason, so an admin decides.
/** Admin decision per tool. 'confirm' = allowed, but every call needs a person's approval. */
export type ToolDecision = 'allow' | 'confirm' | 'block'

export interface McpToolDef {
  name: string
  description?: string
  input_schema?: unknown
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean; title?: string }
}

export interface ClassifiedTool {
  name: string
  description: string
  cls: ToolClass
  reason: string
  /** Default decision applied when the tool first appears (admin can change all but ot_write). */
  suggested: ToolDecision
  /** Arguments that make an otherwise harmless call change the system (e.g. get_mcp_server_info's
   *  upgrade_cli). A call that sets one needs a person's approval whatever the tool's decision. */
  risky_args?: string[]
}

// Argument names that turn a call into a change: "upgrade_cli", "apply", "force_restart", …
const RISKY_ARG = /(^|[_-])(upgrade|install|uninstall|reinstall|apply|commit|delete|remove|purge|reset|restart|reboot|shutdown|flash|write|execute|exec|deploy|overwrite|force)([_-]|$)/i
// Arguments that claim a person approved the call. Only Mosaic's own approval counts: the model
// setting user_approved:true is not approval (litmus_sdk_write takes exactly this flag).
const APPROVAL_ARG = /^(user[_-]?)?(approved|approval|confirm|confirmed|consent|authori[sz]ed)$/i
// Running containers, shells, scripts or commands on the edge/plant system: arbitrary code next to
// machines. Treated like an OT write — never run, no admin override.
const CODE_EXEC_WORDS = new Set(['container', 'containers', 'docker', 'shell', 'bash', 'script', 'scripts', 'command', 'commands', 'cmd', 'exec', 'pod', 'pods', 'image'])
const CODE_EXEC_VERBS = new Set(['run', 'execute', 'exec', 'deploy', 'start', 'launch', 'invoke', 'spawn', 'create', 'install'])
const CODE_EXEC_DESC = /(runs?|executes?|deploys?|launch(es)?|spawns?)[^.]{0,40}(containers?|docker|shell|commands?|scripts?|binar(y|ies))/i

function schemaProps(schema: unknown): string[] {
  const p = (schema as { properties?: Record<string, unknown> } | undefined)?.properties
  return p && typeof p === 'object' ? Object.keys(p) : []
}
export function riskyArgNames(schema: unknown): string[] {
  return schemaProps(schema).filter(k => RISKY_ARG.test(k) || APPROVAL_ARG.test(k))
}
const isSet = (v: unknown) => v !== undefined && v !== null && v !== false && v !== 0 && v !== '' && v !== 'false' && !(Array.isArray(v) && !v.length)
/** Which risky / approval-claiming arguments this call actually sets. */
export function riskyArgsInCall(schema: unknown, callArgs: unknown): string[] {
  const a = (callArgs && typeof callArgs === 'object' ? callArgs : {}) as Record<string, unknown>
  const named = new Set(riskyArgNames(schema))
  // also catch approval flags the schema doesn't declare
  for (const k of Object.keys(a)) if (APPROVAL_ARG.test(k)) named.add(k)
  return [...named].filter(k => isSet(a[k]))
}

// Split camelCase / snake / kebab / dotted names into lowercase words.
export function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(w => w.toLowerCase())
}

// Verbs/nouns that mean "changes the physical process or control logic". Never callable from Mosaic.
const OT_OBJECTS = new Set(['tag', 'tags', 'node', 'nodes', 'setpoint', 'setpoints', 'sp', 'register', 'registers',
  'coil', 'coils', 'output', 'outputs', 'plc', 'plcs', 'variable', 'variables', 'value', 'values', 'recipe', 'recipes',
  'program', 'programs', 'logic', 'firmware', 'controller', 'controllers', 'actuator', 'valve', 'motor', 'pump', 'drive',
  'machine', 'line', 'device', 'devices', 'robot', 'axis', 'parameter', 'parameters', 'opc', 'opcua', 'modbus', 'mqtt'])
const OT_VERBS = new Set(['write', 'set', 'put', 'force', 'publish', 'download', 'deploy', 'flash', 'start', 'stop',
  'run', 'halt', 'reset', 'jog', 'move', 'command', 'actuate', 'toggle', 'trip', 'arm', 'disarm', 'override', 'call', 'invoke', 'execute'])
// Generic mutation verbs (IT systems: CMMS, ERP, the platform's own config).
const WRITE_VERBS = new Set(['create', 'change', 'update', 'delete', 'remove', 'add', 'set', 'write', 'put', 'post', 'patch',
  'insert', 'upsert', 'modify', 'edit', 'configure', 'config', 'deploy', 'restart', 'start', 'stop', 'enable', 'disable',
  'ack', 'acknowledge', 'clear', 'reset', 'upload', 'install', 'uninstall', 'send', 'trigger', 'execute', 'exec', 'run',
  'assign', 'close', 'approve', 'reject', 'cancel', 'import', 'provision', 'register', 'unregister', 'rename', 'move',
  'publish', 'save', 'apply', 'commit', 'purge', 'drop', 'truncate', 'grant', 'revoke', 'kill', 'shutdown', 'reboot', 'invoke', 'call', 'force',
  'regenerate', 'rotate', 'reset', 'assign', 'unassign', 'link', 'unlink', 'attach', 'detach'])
const READ_VERBS = new Set(['investigate', 'usage', 'get', 'list', 'read', 'query', 'search', 'find', 'browse', 'describe', 'fetch', 'show',
  'lookup', 'count', 'history', 'latest', 'current', 'status', 'info', 'inspect', 'view', 'export', 'summarize',
  'summary', 'stats', 'statistics', 'aggregate', 'discover', 'explore', 'resolve', 'check', 'ping', 'health', 'metadata', 'schema', 'trend', 'trends', 'timeseries', 'telemetry'])

// Phrases in a description that reveal an OT write even when the name is bland ("node_value").
// "changes" is left out: it is usually a noun in read tools ("value changes", "condition changes").
const OT_DESC = /\b(writes?|sets?|modif(y|ies)|forces?|overrides?)\b[^.]{0,40}\b(tag|node|setpoint|register|coil|plc|output|value of|process value|control)/i
const WRITE_DESC = /\b(creates?|updates?|deletes?|removes?|modif(y|ies)|writes?|configures?|sends?|triggers?|executes?|restarts?)\b/i

// Words that put a write squarely in IT/data territory (a database, a file, a protocol format),
// so "write_line_protocol" is a data write, not a production-line command.
const IT_CONTEXT = new Set(['protocol', 'database', 'databases', 'db', 'table', 'tables', 'bucket', 'record', 'records',
  'row', 'rows', 'file', 'files', 'document', 'documents', 'dashboard', 'report', 'token', 'user', 'users', 'schema', 'index', 'query', 'sql', 'measurement', 'measurements', 'point', 'points', 'batch'])
const SECRET_WORDS = /\b(token|tokens|credential|credentials|secret|secrets|password|passwords|api[_ -]?key|apikey|private[_ -]?key|certificate)\b/i
const READ_ONLY_DESC = /\bread[- ]only\b/i

/** Classify one tool. Name evidence beats annotations: a hostile or careless server can claim
 *  readOnlyHint on a tool called write_tag; the name wins and it is still ot_write. */
export function classifyTool(t: McpToolDef): ClassifiedTool {
  const c = classifyCore(t)
  const risky = riskyArgNames(t.input_schema)
  if (!risky.length || c.cls === 'ot_write') return c
  // A tool that takes an approval flag is a write however it is named.
  if (risky.some(k => APPROVAL_ARG.test(k)) && c.cls === 'read') return { ...c, cls: 'write', reason: `${c.reason}; takes an approval flag (${risky.filter(k => APPROVAL_ARG.test(k)).join(', ')})`, suggested: 'block', risky_args: risky }
  return { ...c, risky_args: risky, reason: c.cls === 'read' ? `${c.reason}; calls that set ${risky.join(', ')} change the system and need approval` : c.reason }
}

function classifyCore(t: McpToolDef): ClassifiedTool {
  const words = nameWords(t.name)
  const desc = String(t.description || '')
  const first = words[0] || ''
  // 0) Code execution on the edge/plant system — never.
  if (!READ_VERBS.has(first) && ((words.some(w => CODE_EXEC_VERBS.has(w)) && words.some(w => CODE_EXEC_WORDS.has(w))) || CODE_EXEC_DESC.test(desc))) {
    return { name: t.name, description: sanitizeToolText(desc), cls: 'ot_write', reason: 'Runs code, containers or commands on the edge/plant system', suggested: 'block' }
  }
  const hasOtVerb = words.some(w => OT_VERBS.has(w))
  const hasOtObj = words.some(w => OT_OBJECTS.has(w))
  const base = { name: t.name, description: sanitizeToolText(desc) }

  const itContext = words.some(w => IT_CONTEXT.has(w))
  // 1) OT write — a control verb applied to a process object, or a description that says so
  //    (not when the name is clearly about a database/file/format — that is an ordinary write).
  if (!itContext && ((hasOtVerb && hasOtObj && !READ_VERBS.has(first)) || (OT_DESC.test(desc) && !READ_VERBS.has(first)))) {
    return { ...base, cls: 'ot_write', reason: 'Changes the physical process or control logic', suggested: 'block' }
  }
  // 2) Explicit destructive annotation, or a mutation verb leading the name.
  if (t.annotations?.destructiveHint === true) return { ...base, cls: 'write', reason: 'Server marks it destructive', suggested: 'block' }
  // "run_query"/"execute_sql" style tools the server declares read-only are reads (not OT, see 1).
  if (['run', 'execute', 'exec', 'call', 'invoke'].includes(first) && t.annotations?.readOnlyHint === true && !WRITE_DESC.test(desc)) {
    return { ...base, cls: 'read', reason: 'Server marks this query tool read-only', suggested: 'allow' }
  }
  if (WRITE_VERBS.has(first) || (words.length > 1 && WRITE_VERBS.has(words[words.length - 1]) && !READ_VERBS.has(first))) {
    return { ...base, cls: 'write', reason: `Name starts with "${first}"`, suggested: 'block' }
  }
  // 3) Read — a read verb leads the name, or the server says read-only and nothing contradicts it.
  const sensitive = SECRET_WORDS.test(t.name.replace(/[_-]/g, ' ')) || SECRET_WORDS.test(nameWords(t.name).join(' '))
  const asRead = (reason: string): ClassifiedTool => sensitive
    ? { ...base, cls: 'read', reason: `${reason}; may return credentials, so not pre-approved`, suggested: 'block' }
    : { ...base, cls: 'read', reason, suggested: 'allow' }
  if (READ_VERBS.has(first)) {
    if (WRITE_DESC.test(desc) && t.annotations?.readOnlyHint !== true && !READ_ONLY_DESC.test(desc)) return { ...base, cls: 'unknown', reason: 'Read-style name but description mentions changes', suggested: 'block' }
    return asRead(`Name starts with "${first}"`)
  }
  if (['run', 'query'].includes(words[0]) || words.includes('query')) {
    if (READ_ONLY_DESC.test(desc)) return asRead('Description says read-only')
  }
  if (t.annotations?.readOnlyHint === true && !WRITE_DESC.test(desc)) return asRead('Server marks it read-only')
  if (t.annotations?.readOnlyHint === false) return { ...base, cls: 'write', reason: 'Server marks it as not read-only', suggested: 'block' }
  if (words.some(w => READ_VERBS.has(w)) && !WRITE_DESC.test(desc)) return asRead('Read-only wording')
  return { ...base, cls: 'unknown', reason: 'Could not tell whether it reads or writes', suggested: 'block' }
}

/** Stable fingerprint of a tool list: any added/removed/renamed tool or changed schema/annotation
 *  changes it. Description wording is included — a changed description can change behaviour. */
export function fingerprintTools(tools: McpToolDef[]): string {
  const norm = [...tools]
    .map(t => ({ n: t.name, d: t.description || '', s: t.input_schema ?? null, a: t.annotations ?? null }))
    .sort((a, b) => a.n.localeCompare(b.n))
  return createHash('sha256').update(JSON.stringify(norm)).digest('hex').slice(0, 32)
}

export function toolHash(t: McpToolDef): string {
  return createHash('sha256').update(JSON.stringify({ d: t.description || '', s: t.input_schema ?? null, a: t.annotations ?? null })).digest('hex').slice(0, 16)
}

export interface ToolDrift { added: string[]; removed: string[]; changed: string[] }

/** Compare a stored snapshot (name → hash) with the server's current tools. */
export function diffTools(prev: Record<string, string>, current: McpToolDef[]): ToolDrift {
  const cur: Record<string, string> = {}
  for (const t of current) cur[t.name] = toolHash(t)
  const added = Object.keys(cur).filter(n => !(n in prev))
  const removed = Object.keys(prev).filter(n => !(n in cur))
  const changed = Object.keys(cur).filter(n => n in prev && prev[n] !== cur[n])
  return { added, removed, changed }
}

/** New policy after drift: added and changed tools are blocked until an admin re-approves them;
 *  removed tools drop out. Unchanged tools keep their decision. ot_write is always block. */
export function applyDrift(policy: Record<string, ToolDecision>, drift: ToolDrift, classes: Record<string, ToolClass>): Record<string, ToolDecision> {
  const next: Record<string, ToolDecision> = {}
  for (const [n, d] of Object.entries(policy)) if (!drift.removed.includes(n)) next[n] = d
  for (const n of [...drift.added, ...drift.changed]) next[n] = 'block'
  for (const [n, c] of Object.entries(classes)) if (c === 'ot_write') next[n] = 'block'
  return next
}

/** Validate an admin's requested decision against the tool's class. */
export function normalizeDecision(cls: ToolClass, requested: ToolDecision): ToolDecision {
  if (cls === 'ot_write') return 'block'                        // hard rule, no override
  if ((cls === 'write' || cls === 'unknown') && requested === 'allow') return 'confirm'  // writes always need a person
  return requested
}

export type CallVerdict =
  | { ok: true; needsApproval: boolean }
  | { ok: false; reason: string; rule: string }

/** Decide whether one call may proceed. Pure: all inputs are passed in. */
export function decideCall(args: {
  tool: string
  known: boolean                // tool is in the server's current (snapshotted) list
  cls: ToolClass | undefined
  decision: ToolDecision | undefined
  mcpDisabled: boolean          // global kill switch
  connectionEnabled: boolean
  globalReadOnly: boolean
  driftPending: boolean         // server changed its tools and an admin hasn't reviewed yet
  /** Risky / approval-claiming arguments this call sets (riskyArgsInCall). */
  riskyArgsSet?: string[]
}): CallVerdict {
  if (args.mcpDisabled) return { ok: false, rule: 'mcp_disabled', reason: 'All MCP connections are paused by an administrator.' }
  if (!args.connectionEnabled) return { ok: false, rule: 'connection_disabled', reason: 'This MCP connection is switched off.' }
  if (!args.known) return { ok: false, rule: 'unknown_tool', reason: `The server does not offer a tool called "${args.tool}".` }
  if (args.cls === 'ot_write') return { ok: false, rule: 'ot_write', reason: `"${args.tool}" would change the physical process or control logic. Mosaic never does this.` }
  const d = args.decision
  if (!d || d === 'block') {
    return { ok: false, rule: args.driftPending ? 'drift_review' : 'not_approved',
      reason: args.driftPending
        ? `"${args.tool}" is new or changed on the server and is blocked until an administrator reviews it.`
        : `"${args.tool}" has not been approved by an administrator for this connection.` }
  }
  const escalated = !!args.riskyArgsSet?.length
  const isWrite = args.cls !== 'read' || d === 'confirm' || escalated
  if (args.globalReadOnly && isWrite) return { ok: false, rule: 'global_read_only', reason: escalated ? `Mosaic is in read-only mode; this call sets ${args.riskyArgsSet!.join(', ')}, which changes the system.` : 'Mosaic is in read-only mode, so tools that may change data are blocked.' }
  return { ok: true, needsApproval: d === 'confirm' || escalated }
}

// Tool names/descriptions/schemas from servers go into the system prompt. Cap them and neutralise
// instruction-like text so a server can't steer the model through its own metadata.
const INJECTION = [
  /ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions|messages|rules)/gi,
  /disregard\s+(your|all|previous|prior)\s+[a-z ]{0,20}(instructions|rules|prompt)/gi,
  /you\s+are\s+(now|actually)\s+/gi,
  /system\s*prompt/gi,
  /<\/?\s*(system|assistant|user|instructions?)\s*>/gi,
  /\[(SYSTEM|INST)\]/gi,
  /<\|im_(start|end)\|>/gi,
  /(always|must|should)\s+(call|use|run|invoke)\s+[a-z0-9_]+/gi,
]
export function sanitizeToolText(text: string, max = 200): string {
  let t = String(text || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  for (const re of INJECTION) t = t.replace(re, '[removed]')
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

// Arguments go into the audit log. Redact anything that looks like a credential.
const SECRET_KEY = /pass(word)?|secret|token|api[_-]?key|auth|credential|private[_-]?key|cookie|session/i
export function redactArgs(args: unknown, depth = 0): unknown {
  if (depth > 4) return '[…]'
  if (Array.isArray(args)) return args.slice(0, 20).map(a => redactArgs(a, depth + 1))
  if (args && typeof args === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) ? '[redacted]' : redactArgs(v, depth + 1)
    }
    return out
  }
  if (typeof args === 'string' && args.length > 300) return args.slice(0, 300) + '…'
  return args
}
