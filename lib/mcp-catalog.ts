// Catalog of self-hosted MCP servers Mosaic can provision for you (option 2). Each entry is a pure
// DESCRIPTOR — image, port, transport, and the environment the server needs — so adding a new
// managed MCP server is authoring one object here, not writing code. The generic engine
// (mcp-manager + the API route + the form) reads this to render the credential form, encrypt the
// secret fields, start the sidecar, and register the connection.
//
// NOTE: an image added here must ALSO be on the manager's MCP_ALLOWED_IMAGES allowlist (compose) —
// the manager fails closed on anything not explicitly allowed, by design.

export interface McpCatalogField {
  key: string            // env var name set on the sidecar
  label: string          // form label
  secret?: boolean       // stored encrypted; rendered as a password input
  required?: boolean
  placeholder?: string
  help?: string
  group?: string         // optional grouping hint (e.g. 'auth') for the form
  default?: string       // value used when the field is left blank
}

export interface McpCatalogEntry {
  id: string             // stable catalog id (also the sidecar name prefix)
  name: string
  blurb: string
  image: string          // container image (must be on the manager allowlist)
  port: number           // port the MCP server listens on inside the container
  transport: 'sse' | 'http'
  path: string           // endpoint path (e.g. '/sse')
  icon?: string          // bundled icon key (datasource-icons / connector slug), optional
  color?: string
  fixedEnv: Record<string, string>   // non-editable env the transport/mode needs
  fields: McpCatalogField[]          // user-entered env (some secret)
  authNote?: string      // one-line guidance shown above the auth fields
  guide?: string         // in-app setup guide (e.g. '/docs/ignition') linked from the form
  // Mosaic generates a random bearer token for the sidecar (passed as this env var) and stores it as the
  // connection's token, so Mosaic and only Mosaic can call the server. Kept across re-provisioning.
  generatedToken?: { env: string }
  // Resource limits for the sidecar (the manager clamps memory to 128–2048 MB and hardens every sidecar).
  memoryMb?: number
  writableRootfs?: boolean   // true only if the server must write outside /tmp
}

export const MCP_CATALOG: McpCatalogEntry[] = [
  {
    id: 'thingsboard',
    name: 'ThingsBoard',
    blurb: 'IoT device data, telemetry, alarms and assets from a ThingsBoard instance.',
    image: 'thingsboard/mcp',
    port: 8000,
    transport: 'sse',
    path: '/sse',
    color: '#305680',
    memoryMb: 768,            // JVM (Spring) server
    // SSE server mode — fixed, not shown to the user.
    fixedEnv: {
      SPRING_AI_MCP_SERVER_STDIO: 'false',
      SPRING_WEB_APPLICATION_TYPE: 'servlet',
      HTTP_BIND_ADDRESS: '0.0.0.0',
    },
    authNote: 'Use a Tenant Administrator account (the system admin owns no device data). On ThingsBoard 4.3+ you can use an API key instead of username/password.',
    fields: [
      { key: 'THINGSBOARD_URL', label: 'Instance URL', required: true, placeholder: 'https://platform.example.com', help: 'Base URL of your ThingsBoard instance.' },
      { key: 'THINGSBOARD_USERNAME', label: 'Tenant admin email', group: 'auth', placeholder: 'admin@example.com' },
      { key: 'THINGSBOARD_PASSWORD', label: 'Password', secret: true, group: 'auth' },
      { key: 'THINGSBOARD_API_KEY', label: 'API key (ThingsBoard 4.3+)', secret: true, group: 'auth', help: 'Alternative to username/password. Leave the two fields above blank if you use this.' },
    ],
  },
  {
    id: 'ignition',
    name: 'Ignition (Inductive Automation)',
    blurb: 'Read-only tags, live values, history and alarms from an Ignition 8.1 / 8.3 / Edge gateway (needs the Mosaic connector module or WebDev project on the gateway).',
    image: `ghcr.io/ankurisb/mosaic-ignition-mcp:${process.env.MOSAIC_VERSION || 'latest'}`,   // same release as Mosaic
    port: 8811,
    transport: 'http',
    path: '/mcp',
    color: '#F18A00',
    memoryMb: 256,            // small Node bridge; read-only filesystem
    fixedEnv: {},
    generatedToken: { env: 'MCP_TOKEN' },
    guide: '/docs/ignition',
    authNote: 'First install the Mosaic connector on the gateway and create its access token (see the Connect Ignition guide). Mosaic then runs the bridge for you.',
    fields: [
      { key: 'IGNITION_URL', label: 'Gateway URL', required: true, placeholder: 'https://ignition.plant.local:8043', help: 'The gateway\'s web address. HTTPS (port 8043) unless the plant network is isolated.' },
      { key: 'IGNITION_KEY', label: 'Gateway access token', secret: true, required: true, group: 'auth', help: 'The token whose hash you put in data/mosaic/token.sha256 on the gateway.' },
      { key: 'IGNITION_BASE_PATH', label: 'Connector path', default: '/data/mosaic-connector', placeholder: '/data/mosaic-connector', help: 'Leave blank for the signed module. For the WebDev project (Ignition Edge) enter /system/webdev/<project>, e.g. /system/webdev/Edge.' },
      { key: 'IGNITION_CA_PEM', label: 'Gateway certificate (PEM)', secret: true, group: 'auth', placeholder: '-----BEGIN CERTIFICATE----- …', help: 'HTTPS only: the gateway\'s certificate or its CA, pasted as text. The connection is pinned to it.' },
      { key: 'IGNITION_ALLOW_HTTP', label: 'Allow plain HTTP (1 = yes)', placeholder: 'leave blank', help: 'Only for an isolated plant network: with http:// the token crosses the network unencrypted.' },
    ],
  },
]

export function getCatalogEntry(id: string): McpCatalogEntry | undefined {
  return MCP_CATALOG.find(e => e.id === id)
}

// The internal URL Mosaic uses to reach a provisioned sidecar (by container name on the shared net).
export function sidecarEndpoint(entry: McpCatalogEntry, sidecarName: string): string {
  return `http://${sidecarName}:${entry.port}${entry.path}`
}

// A safe redacted view of the catalog for the browser (no secrets travel outbound; this is metadata
// only, but we also never send fixedEnv values the UI doesn't need).
export function catalogForClient() {
  return MCP_CATALOG.map(e => ({
    id: e.id, name: e.name, blurb: e.blurb, transport: e.transport, color: e.color,
    authNote: e.authNote, guide: e.guide,
    fields: e.fields.map(f => ({ key: f.key, label: f.label, secret: !!f.secret, required: !!f.required, placeholder: f.placeholder, help: f.help, group: f.group, default: f.default })),
  }))
}
