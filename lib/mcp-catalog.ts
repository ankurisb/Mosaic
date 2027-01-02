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
  group?: string         // optional grouping hint (e.g. 'auth') for the form; 'advanced' fields sit in a collapsed section
  default?: string       // value used when the field is left blank
  // Kept by Mosaic only (encrypted with the connection) and NOT passed to the sidecar — e.g. the OPC UA
  // login, which Mosaic uses itself to open the session so the AI and the sidecar's env never hold it.
  sessionOnly?: boolean
  options?: string[]     // fixed choices (rendered as a select)
  optionLabels?: Record<string, string>   // display text per option value
  // Shown (and, if required, required) only when another field has one of these values ('' = left blank).
  showWhen?: { key: string; in: string[] }
}

/** Is this field in play for these values (showWhen)? */
export function fieldActive(f: McpCatalogField, vals: Record<string, string | undefined>): boolean {
  if (!f.showWhen) return true
  return f.showWhen.in.includes(String(vals[f.showWhen.key] ?? '').trim())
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
  dataDir?: string           // a private persistent volume mounted here (e.g. a certificate store that must survive restarts)
  cmd?: string[]             // arguments appended to the image's entrypoint (plain tokens, no shell)
  // fixedEnv values may use {{SIDECAR_NAME}} (the container's name on the Mosaic network).
  certPin?: 'opcua' | 'litmus' | 'kepware' | 'maximo' | 'pi' | 'ih' | 'cdf'   // the form offers "Read server certificate" and pins it (OPC UA: SHA-1 thumbprint; Litmus: SHA-256)
  wizard?: 'litmus' | 'kepware' | 'maximo' | 'pi' | 'ih' | 'cdf'        // guided setup with live checks (Settings → MCP servers)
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
  {
    id: 'maximo',
    name: 'IBM Maximo (Maximo Application Suite Manage)',
    blurb: 'Work orders, assets, locations, preventive maintenance, failures, service requests and inventory from IBM Maximo (MAS Manage 8.x / 9.x, or 7.6.1.x), through Mosaic\'s own Maximo connector: exact counts and trends, reliability (MTBF, MTTR), PM compliance and stock positions. Read-only unless you set Allow writes; writes (create work orders and service requests, work logs, status, field updates, never deletes) each need a person\'s approval in chat.',
    image: `ghcr.io/ankurisb/mosaic-maximo-mcp:${process.env.MOSAIC_VERSION || 'latest'}`,   // same release as Mosaic
    port: 8812,
    transport: 'http',
    path: '/mcp',
    color: '#0F62FE',
    memoryMb: 256,            // small Node bridge; read-only filesystem
    fixedEnv: {},
    generatedToken: { env: 'MCP_TOKEN' },
    guide: '/docs/maximo',
    certPin: 'maximo',
    wizard: 'maximo',
    authNote: 'Use an API key of a dedicated Maximo user: read-only for questions (no Save, Delete or status-change rights); with Allow writes, give it insert/update on Work Order Tracking and Service Requests only. The key stays encrypted in Mosaic and inside the connector container; the AI never sees it. Run the setup checks before saving.',
    fields: [
      { key: 'MAXIMO_URL', label: 'Maximo address', required: true, placeholder: 'https://main.manage.example.com/maximo', help: 'The Manage application root ending in /maximo: open Manage in a browser and copy the address up to and including /maximo.' },
      { key: 'MAXIMO_AUTH', label: 'Sign-in', options: ['apikey', 'maxauth', 'basic'], default: 'apikey', optionLabels: { apikey: 'API key (MAS 8/9, Maximo 7.6.1.2+)', maxauth: 'Maximo user and password (native sign-in, Maximo 7.6)', basic: 'User and password, HTTP Basic (7.6 with LDAP / application-server security)' }, help: 'API key is best where Maximo offers API keys. Maximo 7.6 without API keys: choose the user and password form its sign-in uses (native Maximo users: maxauth; LDAP or WebSphere security: HTTP Basic). Run setup checks tells you if the choice is wrong.' },
      { key: 'MAXIMO_USER', label: 'Maximo user', required: true, group: 'auth', showWhen: { key: 'MAXIMO_AUTH', in: ['maxauth', 'basic'] }, placeholder: 'MXREADER', help: 'A dedicated read-only Maximo user.' },
      { key: 'MAXIMO_PASSWORD', label: 'Password', secret: true, required: true, group: 'auth', showWhen: { key: 'MAXIMO_AUTH', in: ['maxauth', 'basic'] }, help: 'Stored encrypted and sent only in a request header after the certificate check; never in an address or a log, and never shown to the AI.' },
      { key: 'MAXIMO_APIKEY', label: 'API key', secret: true, required: true, group: 'auth', showWhen: { key: 'MAXIMO_AUTH', in: ['apikey', ''] }, help: 'Created in Manage\'s API Keys application (search "API Keys" in the Manage menu) for the Maximo user Mosaic connects as. Paste it here; it is stored encrypted and never shown to the AI.' },
      { key: 'MAXIMO_CERT_SHA256', label: 'Certificate fingerprint (SHA-256)', placeholder: 'read it with the button; needed for private certificates', help: 'Required when Maximo uses a self-signed or company-CA certificate (most on-premises MAS installs). Optional for a publicly trusted certificate (IBM SaaS): pinning it still blocks a swapped certificate.' },
      { key: 'MAXIMO_SITES', label: 'Sites this connection may read', placeholder: 'BEDFORD,NASHUA (blank = all the user may read)', help: 'Optional. Mosaic adds these sites to every query and refuses others, on top of the Maximo user\'s own site access.' },
      { key: 'MAXIMO_API_PATH', label: 'API route', default: '/api', placeholder: '/api', help: 'Leave /api (MAS and Maximo 7.6.1.2+). Only very old 7.6 systems need /oslc.' },
      { key: 'MAXIMO_CA_PEM', label: 'Company CA certificate (PEM, optional)', secret: true, group: 'auth', placeholder: '-----BEGIN CERTIFICATE----- …', help: 'Only if you prefer to trust your company CA instead of pinning one certificate. Pasted as text.' },
      { key: 'MAXIMO_TIMEOUT_MS', label: 'Request timeout (ms, optional)', placeholder: '60000', help: 'How long one Maximo request may take before Mosaic gives up. Raise it (e.g. 120000) only for a slow Maximo; most requests take well under a second.' },
      { key: 'MAXIMO_ALLOW_WRITE', label: 'Allow writes (1 = yes)', placeholder: 'leave blank for read-only', help: 'Offers tools to create work orders and service requests, add work logs, change status and update fields (never delete). Every write still waits for a person\'s approval in Mosaic chat. The API key\'s Maximo user also needs write access to those applications.' },
      { key: 'MAXIMO_ATTACHMENT_MAX_MB', label: 'Largest attachment to read (MB, optional)', placeholder: '20', help: 'Mosaic reads the text of attachments on Maximo records (inspection reports, permits, quotes: PDF, Word, Excel, text) when a question needs it, and keeps nothing. Larger files are not downloaded.' },
      { key: 'MAXIMO_ALLOW_PEOPLE', label: 'People data (0 = off)', placeholder: 'leave blank: on', help: 'Lets Mosaic read labour, crafts, crews, shifts and person records (who did the work, hours by technician), read-only. Phone numbers, e-mail and home addresses, birth dates, pay rates, card and bank numbers are never passed on, whatever this setting. Set 0 to keep all people records out.' },
      { key: 'MAXIMO_ALLOW_HTTP', label: 'Allow plain HTTP (1 = yes)', placeholder: 'leave blank', help: 'Only for an isolated network: with http:// the API key crosses the network unencrypted.' },
    ],
  },
  {
    id: 'pi',
    name: 'AVEVA PI System (PI Web API)',
    blurb: 'Tags, current values, history, PI-computed summaries (time-weighted averages, totals, minimum/maximum, percent good), the AF asset hierarchy and event frames (downtime, excursions) from an AVEVA PI System, through its PI Web API and Mosaic\'s own PI connector. Read-only: the connector only sends GET requests. Bad values (I/O Timeout, Shutdown, Comm Fail) are reported as such, never averaged.',
    image: `ghcr.io/ankurisb/mosaic-pi-mcp:${process.env.MOSAIC_VERSION || 'latest'}`,   // same release as Mosaic
    port: 8813,
    transport: 'http',
    path: '/mcp',
    color: '#00A3E0',
    memoryMb: 256,            // small Node bridge; read-only filesystem
    fixedEnv: {},
    generatedToken: { env: 'MCP_TOKEN' },
    guide: '/docs/pi',
    certPin: 'pi',
    wizard: 'pi',
    authNote: 'Use a dedicated service account that is read-only in PI (a PI mapping with Read on the points) and in AF (Read on the database). PI Web API must accept Basic sign-in over HTTPS for it (the guide shows the one setting), or use bearer / OIDC. The password stays encrypted in Mosaic and inside the connector container; the AI never sees it. Run the setup checks before saving.',
    fields: [
      { key: 'PI_URL', label: 'PI Web API address', required: true, placeholder: 'https://pisrv01.plant.local/piwebapi', help: 'The PI Web API root, ending in /piwebapi. Open it in a browser on the PI network: it answers with a list of links.' },
      { key: 'PI_AUTH', label: 'Sign-in', options: ['basic', 'bearer', 'oidc'], default: 'basic', optionLabels: { basic: 'User and password (Basic, over HTTPS)', bearer: 'Bearer token', oidc: 'OIDC client credentials (AVEVA Identity or your IdP)' }, help: 'Basic is the usual choice for a service account. Windows-only (Kerberos) PI Web API servers need Basic added to their authentication methods; Run setup checks tells you.' },
      { key: 'PI_USER', label: 'Service account', required: true, group: 'auth', showWhen: { key: 'PI_AUTH', in: ['basic', ''] }, placeholder: 'PLANT\\svc-mosaic-pi', help: 'DOMAIN\\user or user@domain. A dedicated read-only account, never piadmin.' },
      { key: 'PI_PASSWORD', label: 'Password', secret: true, required: true, group: 'auth', showWhen: { key: 'PI_AUTH', in: ['basic', ''] }, help: 'Stored encrypted and sent only in a request header after the certificate check; never in an address or a log, and never shown to the AI.' },
      { key: 'PI_TOKEN', label: 'Bearer token', secret: true, required: true, group: 'auth', showWhen: { key: 'PI_AUTH', in: ['bearer'] }, help: 'A token PI Web API accepts. Tokens expire: prefer OIDC client credentials, which Mosaic renews itself.' },
      { key: 'PI_OIDC_TOKEN_URL', label: 'Token address', required: true, group: 'auth', showWhen: { key: 'PI_AUTH', in: ['oidc'] }, placeholder: 'https://identity.plant.local/identitymanager/connect/token', help: 'The OAuth token endpoint of AVEVA Identity (or the IdP PI Web API trusts).' },
      { key: 'PI_OIDC_CLIENT_ID', label: 'Client ID', required: true, group: 'auth', showWhen: { key: 'PI_AUTH', in: ['oidc'] } },
      { key: 'PI_OIDC_CLIENT_SECRET', label: 'Client secret', secret: true, required: true, group: 'auth', showWhen: { key: 'PI_AUTH', in: ['oidc'] } },
      { key: 'PI_OIDC_SCOPE', label: 'Scope (optional)', group: 'auth', showWhen: { key: 'PI_AUTH', in: ['oidc'] }, placeholder: 'e.g. piwebapi', help: 'Only if the identity provider needs one for PI Web API.' },
      { key: 'PI_CERT_SHA256', label: 'Certificate fingerprint (SHA-256)', placeholder: 'read it with the button; needed for self-signed certificates', help: 'PI Web API installs with a self-signed certificate by default: read it, compare it with the server, and pin it. Optional for a publicly trusted certificate.' },
      { key: 'PI_DATA_SERVER', label: 'Default PI Data Archive', placeholder: 'PISRV01 (blank when there is only one)', help: 'Tags given by name are read from this server. The AI can still use full paths (\\\\SERVER\\tag) for others.' },
      { key: 'PI_AF_DATABASE', label: 'Default AF database', placeholder: '\\\\AFSRV01\\Plant (blank when there is only one)', help: 'Assets and event frames come from this database. Copy the path the setup checks list.' },
      { key: 'PI_CA_PEM', label: 'Company CA certificate (PEM, optional)', secret: true, group: 'auth', placeholder: '-----BEGIN CERTIFICATE----- …', help: 'Only if you prefer to trust your company CA instead of pinning one certificate. Pasted as text.' },
      { key: 'PI_TIMEOUT_MS', label: 'Request timeout (ms, optional)', placeholder: '60000', help: 'How long one PI Web API request may take. Raise it only for a slow server or very long history reads.' },
      { key: 'PI_ALLOW_HTTP', label: 'Allow plain HTTP (1 = yes)', placeholder: 'leave blank', help: 'Only for an isolated network: with http:// the credentials cross the network unencrypted.' },
    ],
  },
  {
    id: 'ih',
    name: 'Siemens Insights Hub (formerly MindSphere)',
    blurb: 'Assets and their hierarchy, aspects and variables, current values, time-series history, Insights Hub\'s pre-computed aggregates (hourly/daily averages, totals, minimum/maximum), events and alarms, gateway connectivity (which machines stopped sending), maintenance cases and asset files from Siemens Insights Hub — public cloud, virtual private cloud or local private cloud — through Mosaic\'s own connector. Any machine Siemens connects (S7, OPC UA, Modbus, Rockwell, Sinumerik, Fanuc …) arrives in the same shape. Read-only unless you list write operations; every documented Insights Hub GET endpoint is reachable and checked against Siemens\' API specs.',
    image: `ghcr.io/ankurisb/mosaic-ih-mcp:${process.env.MOSAIC_VERSION || 'latest'}`,   // same release as Mosaic
    port: 8814,
    transport: 'http',
    path: '/mcp',
    color: '#009999',
    memoryMb: 384,
    fixedEnv: {},
    generatedToken: { env: 'MCP_TOKEN' },
    guide: '/docs/insights-hub',
    certPin: 'ih',
    wizard: 'ih',
    authNote: 'Use a technical user with read roles only (created in Insights Hub → Settings → Technical users by the tenant admin). Its secret stays encrypted in Mosaic and inside the connector container; the AI never sees it. Run the setup checks before saving: they also tell you which address style and API versions your Insights Hub uses.',
    fields: [
      { key: 'IH_REGION', label: 'Where your Insights Hub runs', options: ['eu1', 'eu2', 'us1', 'cn1', 'private'], default: 'eu1', optionLabels: { eu1: 'Public cloud — Europe 1 (eu1)', eu2: 'Public cloud — Europe 2 (eu2)', us1: 'Public cloud — United States (us1)', cn1: 'Public cloud — China (cn1)', private: 'Private cloud (virtual or local) / other address' }, help: 'Shown in your Insights Hub address (e.g. <tenant>.eu1.mindsphere.io). A private cloud uses its own addresses: enter them below.' },
      { key: 'IH_TENANT', label: 'Tenant name', required: true, placeholder: 'e.g. acmeauto', help: 'The first part of your Insights Hub address (https://<tenant>-launchpad.eu1.mindsphere.io). Used for the token address.' },
      { key: 'IH_API_BASE', label: 'API gateway address', required: true, showWhen: { key: 'IH_REGION', in: ['private'] }, placeholder: 'https://gateway.insightshub.plant.local', help: 'Your private cloud\'s API gateway (ask the team that runs it).' },
      { key: 'IH_AUTH', label: 'Sign-in', options: ['technical_user', 'app_credentials', 'bearer'], default: 'technical_user', optionLabels: { technical_user: 'Technical user (recommended)', app_credentials: 'App credentials (Developer Cockpit)', bearer: 'Bearer token (tests only)' }, help: 'A technical user is a client ID and secret made for machine access. Mosaic renews its token itself.' },
      { key: 'IH_CLIENT_ID', label: 'Client ID', required: true, group: 'auth', showWhen: { key: 'IH_AUTH', in: ['technical_user', 'app_credentials', ''] }, help: 'Shown with the technical user (or app credentials) in Insights Hub.' },
      { key: 'IH_CLIENT_SECRET', label: 'Client secret', secret: true, required: true, group: 'auth', showWhen: { key: 'IH_AUTH', in: ['technical_user', 'app_credentials', ''] }, help: 'Shown only once when it is created. Stored encrypted; sent only to the token address over HTTPS.' },
      { key: 'IH_TOKEN_URL', label: 'Token address', group: 'auth', showWhen: { key: 'IH_AUTH', in: ['technical_user', ''] }, placeholder: 'filled from region and tenant: https://<tenant>.piam.<region>.mindsphere.io/oauth/token', help: 'Leave blank for the public cloud. A private cloud: the token address its team gives you.' },
      { key: 'IH_APP_NAME', label: 'App name', required: true, group: 'auth', showWhen: { key: 'IH_AUTH', in: ['app_credentials'] } },
      { key: 'IH_APP_VERSION', label: 'App version', required: true, group: 'auth', showWhen: { key: 'IH_AUTH', in: ['app_credentials'] } },
      { key: 'IH_HOST_TENANT', label: 'Host tenant', required: true, group: 'auth', showWhen: { key: 'IH_AUTH', in: ['app_credentials'] } },
      { key: 'IH_USER_TENANT', label: 'User tenant', required: true, group: 'auth', showWhen: { key: 'IH_AUTH', in: ['app_credentials'] } },
      { key: 'IH_TOKEN', label: 'Bearer token', secret: true, required: true, group: 'auth', showWhen: { key: 'IH_AUTH', in: ['bearer'] }, help: 'For tests only: tokens expire within hours and are not renewed.' },
      { key: 'IH_CERT_SHA256', label: 'Certificate fingerprint (SHA-256, private cloud)', placeholder: 'only for a private cloud with its own certificate', help: 'Public cloud: leave blank (Siemens\' certificates are publicly trusted). Private cloud with a company CA: paste the CA below, or read and pin the gateway certificate.' },
      { key: 'IH_CA_PEM', label: 'Company CA certificate (PEM, private cloud)', secret: true, placeholder: '-----BEGIN CERTIFICATE----- …', help: 'Trust your private cloud\'s CA instead of pinning one certificate.' },
      { key: 'IH_HTTPS_PROXY', label: 'HTTPS proxy (if the plant reaches the internet through one)', secret: true, placeholder: 'http://proxy.plant.local:3128', help: 'Mosaic tunnels to Insights Hub through it (CONNECT). user:password@ in the address if the proxy needs a login.' },
      { key: 'IH_PATH_STYLE', label: 'API path style', group: 'advanced', options: ['', 'classic', 'xcelerator'], optionLabels: { '': 'Automatic (setup checks confirm)', classic: 'Classic: /api/<service>/v3', xcelerator: 'New Siemens addresses: /<service>-<number>/v3' }, help: 'The setup checks try both and tell you which one your Insights Hub answers on.' },
      { key: 'IH_VERSIONS', label: 'API versions per service', group: 'advanced', placeholder: 'e.g. iottsaggregates=v3', help: 'Private clouds sometimes run older versions; the setup checks recommend this when needed.' },
      { key: 'IH_SERVICE_SUFFIX', label: 'Service number in new-style paths', group: 'advanced', placeholder: '1000001700', help: 'Only if Siemens gives your tenant a different number.' },
      { key: 'IH_PATH_OVERRIDES', label: 'Path overrides', group: 'advanced', placeholder: 'service=/api/service/v3, …', help: 'Only for an unusual private cloud layout.' },
      { key: 'IH_WRITE_OPS', label: 'Write operations allowed', group: 'advanced', placeholder: 'leave blank: read-only', help: 'Operation names from Siemens\' API (list_endpoints shows them), e.g. CreateWom for creating a case. Each write also needs approval in the tool settings. Blank = Mosaic can never change Insights Hub.' },
      { key: 'IH_API_DENY', label: 'Services the AI may not reach', group: 'advanced', placeholder: 'oauthauthorizationserver,technicaltokenmanager,identitymanagement', help: 'Defaults keep token services and user management (personal data) out of reach.' },
      { key: 'IH_CONCURRENCY', label: 'Parallel requests', group: 'advanced', placeholder: '4', help: 'Lower it if Insights Hub reports its rate limit often.' },
      { key: 'IH_RETRIES', label: 'Retries on rate limit / temporary errors', group: 'advanced', placeholder: '4' },
      { key: 'IH_TIMEOUT_MS', label: 'Request timeout (ms)', group: 'advanced', placeholder: '60000' },
      { key: 'IH_HISTORY_CAP', label: 'Most records in one history read', group: 'advanced', placeholder: '100000' },
      { key: 'IH_EVENT_CAP', label: 'Most events in one search', group: 'advanced', placeholder: '10000' },
      { key: 'IH_ASSET_CACHE_S', label: 'Asset list reused for (s)', group: 'advanced', placeholder: '300', help: 'How long the asset list and names are cached inside the connector.' },
      { key: 'IH_ASSET_SCAN_CAP', label: 'Most assets read for the name map', group: 'advanced', placeholder: '50000' },
      { key: 'IH_QC_MODE', label: 'Quality codes', group: 'advanced', options: ['', 'auto', 'opcua', 'opcda'], optionLabels: { '': 'Automatic', auto: 'Automatic', opcua: 'OPC UA status codes', opcda: 'OPC DA quality (0–255)' }, help: 'How "<variable>_qc" values are read. Automatic handles both.' },
      { key: 'IH_ALLOW_HTTP', label: 'Allow plain HTTP (1 = yes)', group: 'advanced', placeholder: 'leave blank', help: 'Only for an isolated test network.' },
    ],
  },
  {
    id: 'datamosaix',
    name: 'Rockwell FactoryTalk DataMosaix',
    blurb: 'Assets and their hierarchy, time series and data points (current, history, Cognite\'s time-weighted aggregates in the plant\'s time zone), downtime and alarm events, files, relationships and data models from FactoryTalk DataMosaix — Rockwell\'s industrial DataOps platform (Cognite Data Fusion inside) — through Mosaic\'s own connector. Signs in with credentials from the DataMosaix Management Console. Read-only unless you list write operations; every documented endpoint is checked against Cognite\'s API spec.',
    image: `ghcr.io/ankurisb/mosaic-cdf-mcp:${process.env.MOSAIC_VERSION || 'latest'}`,
    port: 8815, transport: 'http', path: '/mcp', color: '#CD163F', memoryMb: 384,
    fixedEnv: { CDF_AUTH: 'datamosaix' },
    generatedToken: { env: 'MCP_TOKEN' },
    guide: '/docs/datamosaix', certPin: 'cdf', wizard: 'cdf',
    authNote: 'Create credentials for Mosaic in the DataMosaix Management Console (Extractor Info → Add → Save and Create Credentials) and give its group READ capabilities only. The secret stays encrypted in Mosaic and inside the connector container; the AI never sees it.',
    fields: [
      { key: 'CDF_CLUSTER', label: 'Cluster', required: true, placeholder: 'e.g. westeurope-1, az-eastus-1, aw-was-gp-001, az-pnq-gp-001', help: 'Chosen when the DataMosaix project was created in FactoryTalk Hub; it is the first part of https://<cluster>.cognitedata.com.' },
      { key: 'CDF_PROJECT', label: 'Project', required: true, placeholder: 'the DataMosaix project name' },
      { key: 'CDF_CLIENT_ID', label: 'Client ID', required: true, group: 'auth', help: 'From the DataMosaix Management Console.' },
      { key: 'CDF_CLIENT_SECRET', label: 'Client secret', secret: true, required: true, group: 'auth', help: 'Shown once when the credentials are created. Sent only to FactoryTalk Hub\'s sign-in service over HTTPS.' },
      { key: 'CDF_HTTPS_PROXY', label: 'HTTPS proxy (if the plant reaches the internet through one)', secret: true, placeholder: 'http://proxy.plant.local:3128' },
      { key: 'CDF_TOKEN_URL', label: 'Token address', group: 'advanced', placeholder: 'https://datamosaix-prod.us.auth0.com/oauth/token', help: 'FactoryTalk Hub\'s sign-in service; change only if Rockwell gives you another.' },
      { key: 'CDF_AUDIENCE', label: 'Audience', group: 'advanced', placeholder: 'https://cognitedata.com' },
      { key: 'CDF_CA_PEM', label: 'CA certificate (PEM) — only behind a TLS-inspecting proxy', secret: true, group: 'advanced', placeholder: '-----BEGIN CERTIFICATE----- …' },
      { key: 'CDF_CERT_SHA256', label: 'Certificate fingerprint to pin (SHA-256)', group: 'advanced', help: 'Only if the network team asks for pinning. Cognite\'s own certificates are publicly trusted.' },
      { key: 'CDF_TIME_ZONE', label: 'Plant time zone for daily/weekly/monthly figures', group: 'advanced', placeholder: 'e.g. America/Chicago, Asia/Kolkata (blank = UTC)' },
      { key: 'CDF_MODE', label: 'Project organisation', group: 'advanced', options: ['', 'auto', 'classic', 'datamodel'], optionLabels: { '': 'Automatic (setup checks show it)', auto: 'Automatic', classic: 'Classic (asset-centric)', datamodel: 'Data model (Cognite Core Data Model)' } },
      { key: 'CDF_BASE_URL', label: 'Full API address (instead of the cluster)', group: 'advanced', placeholder: 'https://<cluster>.cognitedata.com' },
      { key: 'CDF_WRITE_OPS', label: 'Write operations allowed', group: 'advanced', placeholder: 'leave blank: read-only', help: 'Operation names from Cognite\'s API (list_endpoints shows them), e.g. createEvents. Each write also needs approval in the tool settings.' },
      { key: 'CDF_API_DENY', label: 'API areas the AI may not reach', group: 'advanced', placeholder: '/groups,/securitycategories,/sessions,/principals,/profiles,/postgresgateway', help: 'Defaults keep access management and user profiles out of reach.' },
      { key: 'CDF_CONCURRENCY', label: 'Parallel requests', group: 'advanced', placeholder: '4' },
      { key: 'CDF_RETRIES', label: 'Retries on rate limit / temporary errors', group: 'advanced', placeholder: '4' },
      { key: 'CDF_TIMEOUT_MS', label: 'Request timeout (ms)', group: 'advanced', placeholder: '60000' },
      { key: 'CDF_HISTORY_CAP', label: 'Most raw data points in one read', group: 'advanced', placeholder: '100000' },
      { key: 'CDF_DP_PAGE', label: 'Raw data points per request', group: 'advanced', placeholder: '10000 (Cognite maximum 100000)' },
      { key: 'CDF_EVENT_CAP', label: 'Most events in one search', group: 'advanced', placeholder: '10000' },
      { key: 'CDF_ASSET_CACHE_S', label: 'Names and paths reused for (s)', group: 'advanced', placeholder: '300' },
      { key: 'CDF_ALLOW_HTTP', label: 'Allow plain HTTP (1 = yes)', group: 'advanced', placeholder: 'leave blank', help: 'Only for an isolated test network.' },
    ],
  },
  {
    id: 'cognite',
    name: 'Cognite Data Fusion',
    blurb: 'Assets and their hierarchy, time series and data points (current, history, time-weighted aggregates in the plant\'s time zone), events, files, relationships and data models (classic or Cognite Core Data Model) from a Cognite Data Fusion project, through Mosaic\'s own connector. Signs in as a Microsoft Entra app (or another OIDC provider). Read-only unless you list write operations; every documented endpoint is checked against Cognite\'s API spec.',
    image: `ghcr.io/ankurisb/mosaic-cdf-mcp:${process.env.MOSAIC_VERSION || 'latest'}`,
    port: 8815, transport: 'http', path: '/mcp', color: '#2E2E2E', memoryMb: 384,
    fixedEnv: {},
    generatedToken: { env: 'MCP_TOKEN' },
    guide: '/docs/cognite', certPin: 'cdf', wizard: 'cdf',
    authNote: 'Register an app in Microsoft Entra ID (or your project\'s identity provider), create a client secret, and add the app to a CDF group with READ capabilities only. The secret stays encrypted in Mosaic and inside the connector container.',
    fields: [
      { key: 'CDF_CLUSTER', label: 'Cluster', required: true, placeholder: 'e.g. westeurope-1, az-eastus-1, api', help: 'The first part of https://<cluster>.cognitedata.com.' },
      { key: 'CDF_PROJECT', label: 'Project', required: true },
      { key: 'CDF_AUTH', label: 'Sign-in', options: ['entra', 'oidc', 'bearer'], default: 'entra', optionLabels: { entra: 'Microsoft Entra app (recommended)', oidc: 'Other OIDC provider (client credentials)', bearer: 'Bearer token (tests only)' } },
      { key: 'CDF_TENANT_ID', label: 'Entra tenant ID', required: true, group: 'auth', showWhen: { key: 'CDF_AUTH', in: ['entra', ''] } },
      { key: 'CDF_CLIENT_ID', label: 'Client ID', required: true, group: 'auth', showWhen: { key: 'CDF_AUTH', in: ['entra', 'oidc', ''] } },
      { key: 'CDF_CLIENT_SECRET', label: 'Client secret', secret: true, required: true, group: 'auth', showWhen: { key: 'CDF_AUTH', in: ['entra', 'oidc', ''] } },
      { key: 'CDF_TOKEN_URL', label: 'Token address', required: true, group: 'auth', showWhen: { key: 'CDF_AUTH', in: ['oidc'] } },
      { key: 'CDF_SCOPES', label: 'Scopes', group: 'auth', showWhen: { key: 'CDF_AUTH', in: ['oidc'] }, placeholder: 'https://<cluster>.cognitedata.com/.default' },
      { key: 'CDF_AUDIENCE', label: 'Audience', group: 'auth', showWhen: { key: 'CDF_AUTH', in: ['oidc'] } },
      { key: 'CDF_TOKEN', label: 'Bearer token', secret: true, required: true, group: 'auth', showWhen: { key: 'CDF_AUTH', in: ['bearer'] } },
      { key: 'CDF_HTTPS_PROXY', label: 'HTTPS proxy (if the plant reaches the internet through one)', secret: true, placeholder: 'http://proxy.plant.local:3128' },
      { key: 'CDF_CA_PEM', label: 'CA certificate (PEM) — only behind a TLS-inspecting proxy', secret: true, group: 'advanced', placeholder: '-----BEGIN CERTIFICATE----- …' },
      { key: 'CDF_CERT_SHA256', label: 'Certificate fingerprint to pin (SHA-256)', group: 'advanced', help: 'Only if the network team asks for pinning. Cognite\'s own certificates are publicly trusted.' },
      { key: 'CDF_TIME_ZONE', label: 'Plant time zone for daily/weekly/monthly figures', group: 'advanced', placeholder: 'e.g. America/Chicago, Asia/Kolkata (blank = UTC)' },
      { key: 'CDF_MODE', label: 'Project organisation', group: 'advanced', options: ['', 'auto', 'classic', 'datamodel'], optionLabels: { '': 'Automatic (setup checks show it)', auto: 'Automatic', classic: 'Classic (asset-centric)', datamodel: 'Data model (Cognite Core Data Model)' } },
      { key: 'CDF_BASE_URL', label: 'Full API address (instead of the cluster)', group: 'advanced', placeholder: 'https://<cluster>.cognitedata.com' },
      { key: 'CDF_WRITE_OPS', label: 'Write operations allowed', group: 'advanced', placeholder: 'leave blank: read-only', help: 'Operation names from Cognite\'s API (list_endpoints shows them), e.g. createEvents. Each write also needs approval in the tool settings.' },
      { key: 'CDF_API_DENY', label: 'API areas the AI may not reach', group: 'advanced', placeholder: '/groups,/securitycategories,/sessions,/principals,/profiles,/postgresgateway', help: 'Defaults keep access management and user profiles out of reach.' },
      { key: 'CDF_CONCURRENCY', label: 'Parallel requests', group: 'advanced', placeholder: '4' },
      { key: 'CDF_RETRIES', label: 'Retries on rate limit / temporary errors', group: 'advanced', placeholder: '4' },
      { key: 'CDF_TIMEOUT_MS', label: 'Request timeout (ms)', group: 'advanced', placeholder: '60000' },
      { key: 'CDF_HISTORY_CAP', label: 'Most raw data points in one read', group: 'advanced', placeholder: '100000' },
      { key: 'CDF_DP_PAGE', label: 'Raw data points per request', group: 'advanced', placeholder: '10000 (Cognite maximum 100000)' },
      { key: 'CDF_EVENT_CAP', label: 'Most events in one search', group: 'advanced', placeholder: '10000' },
      { key: 'CDF_ASSET_CACHE_S', label: 'Names and paths reused for (s)', group: 'advanced', placeholder: '300' },
      { key: 'CDF_ALLOW_HTTP', label: 'Allow plain HTTP (1 = yes)', group: 'advanced', placeholder: 'leave blank', help: 'Only for an isolated test network.' },
    ],
  },
  {
    id: 'opcua',
    name: 'OPC UA (OPC Foundation official MCP server)',
    blurb: 'Browse, live values and history from any OPC UA server (PLCs, Kepware, gateways), through the OPC Foundation\'s official MCP server. Read-only in Mosaic.',
    // Pinned by digest: the exact build Mosaic was tested with (OPC UA MCP Server 2.0.4.3, profile services,history).
    image: 'ghcr.io/opcfoundation/uanetstandard/mcpserver@sha256:0856d5f7b76cf0e045a63bfb811e0694c29f3bdf99b23d0e8e761f69f5d5d3cc',
    port: 5100,
    transport: 'http',
    path: '/mcp',
    color: '#1A4C8B',
    memoryMb: 512,            // .NET server; ~80 MB idle, ~310 MB after a month of raw HistoryRead for 3 machines
    dataDir: '/home/app',     // its OPC UA client certificate must stay the same across restarts (the plant trusts it once).
                              // The image runs as uid 1654 and owns /home/app; Docker seeds the empty volume with that ownership.
    cmd: ['--transport', 'http', '--port', '5100'],
    fixedEnv: {
      HOME: '/home/app',                                            // certificate store + ASP.NET keys live on the data volume
      Kestrel__Endpoints__Http__Url: 'http://0.0.0.0:5100',     // the server otherwise listens on localhost only
      McpServer__Http__AllowedHosts__0: '{{SIDECAR_NAME}}',     // host-header check (DNS-rebinding guard)
      OPCUA_MCP_TOOL_PROFILE: 'services,history',
    },
    generatedToken: { env: 'OPCUA_MCP_HTTP_TOKEN' },
    guide: '/docs/opcua',
    certPin: 'opcua',
    authNote: 'Mosaic opens the OPC UA session itself with the login below; the AI never sees it. Read and confirm the server certificate before saving.',
    fields: [
      { key: 'OPCUA_ENDPOINT', label: 'OPC UA server address', required: true, sessionOnly: true, placeholder: 'opc.tcp://kepware01.plant.local:49320', help: 'The opc.tcp:// address of the PLC, gateway or OPC UA server.' },
      { key: 'OPCUA_SECURITY_MODE', label: 'Security mode', sessionOnly: true, options: ['', 'SignAndEncrypt', 'Sign', 'None'], placeholder: 'strongest offered', help: 'Leave blank to use the strongest the server offers. None only on an isolated network.' },
      { key: 'OPCUA_AUTH', label: 'Login', sessionOnly: true, options: ['Anonymous', 'Username'], default: 'Anonymous', group: 'auth' },
      { key: 'OPCUA_USERNAME', label: 'Username', sessionOnly: true, group: 'auth', help: 'Only for Login = Username. Use a read-only account on the OPC UA server.' },
      { key: 'OPCUA_PASSWORD', label: 'Password', secret: true, sessionOnly: true, group: 'auth' },
      { key: 'OPCUA_CERT_THUMBPRINT', label: 'Server certificate thumbprint (SHA-1)', required: true, sessionOnly: true, placeholder: 'read it with the button, then check it', help: 'Mosaic connects only while the server presents this certificate. Compare it with the one shown on the OPC UA server before saving.' },
    ],
  },
  {
    id: 'kepware',
    name: 'PTC Kepware (Kepware Server / KEPServerEX)',
    blurb: 'Every machine onboarded in Kepware, whatever its protocol (Modbus, Siemens S7, Rockwell, Mitsubishi, BACnet, ...): live values and browse over Kepware\'s OPC UA server, plus the project inventory, device health and event log from its Configuration API. Read-only in Mosaic.',
    // Values travel through the same pinned OPC Foundation MCP server as the OPC UA connector.
    image: 'ghcr.io/opcfoundation/uanetstandard/mcpserver@sha256:0856d5f7b76cf0e045a63bfb811e0694c29f3bdf99b23d0e8e761f69f5d5d3cc',
    port: 5100,
    transport: 'http',
    path: '/mcp',
    color: '#0B5394',
    memoryMb: 512,
    dataDir: '/home/app',
    cmd: ['--transport', 'http', '--port', '5100'],
    fixedEnv: {
      HOME: '/home/app',
      Kestrel__Endpoints__Http__Url: 'http://0.0.0.0:5100',
      McpServer__Http__AllowedHosts__0: '{{SIDECAR_NAME}}',
      OPCUA_MCP_TOOL_PROFILE: 'services,history',
    },
    generatedToken: { env: 'OPCUA_MCP_HTTP_TOKEN' },
    guide: '/docs/kepware',
    certPin: 'kepware',
    wizard: 'kepware',
    authNote: 'Mosaic opens the OPC UA session and calls the Configuration API itself with the logins below; the AI never sees them. Use a Kepware user in a read-only group. Run the setup checks before saving.',
    fields: [
      { key: 'OPCUA_ENDPOINT', label: 'Kepware OPC UA address', required: true, sessionOnly: true, placeholder: 'opc.tcp://kepware01.plant.local:49320', help: 'Kepware\'s OPC UA endpoint (port 49320 by default). Kepware listens on localhost only until an endpoint is added for the network adapter (OPC UA Configuration Manager).' },
      { key: 'OPCUA_SECURITY_MODE', label: 'Security mode', sessionOnly: true, options: ['', 'SignAndEncrypt', 'Sign', 'None'], placeholder: 'strongest offered', help: 'Leave blank to use the strongest the endpoint offers (Basic256Sha256 Sign & Encrypt on a default Kepware install).' },
      { key: 'OPCUA_AUTH', label: 'OPC UA login', sessionOnly: true, options: ['Username', 'Anonymous'], default: 'Username', group: 'auth', help: 'Kepware refuses anonymous logins by default; keep it that way.' },
      { key: 'OPCUA_USERNAME', label: 'Kepware username', sessionOnly: true, group: 'auth', help: 'A Kepware user (Administration → Settings → User Manager) in a group that may read tags but not write them. The same user is used for the Configuration API.' },
      { key: 'OPCUA_PASSWORD', label: 'Kepware password', secret: true, sessionOnly: true, group: 'auth' },
      { key: 'OPCUA_CERT_THUMBPRINT', label: 'OPC UA server certificate thumbprint (SHA-1)', required: true, sessionOnly: true, placeholder: 'read it with the button, then check it', help: 'Compare with Kepware\'s certificate in OPC UA Configuration Manager → Instance Certificates.' },
      { key: 'KEPWARE_CONFIG_URL', label: 'Configuration API address', sessionOnly: true, placeholder: 'https://kepware01.plant.local:57512', help: 'HTTPS, port 57512 by default. Enable it in Administration → Settings → Configuration API Service. Without it Mosaic still reads values, but not the inventory, device health or event log.' },
      { key: 'KEPWARE_API_USER', label: 'Configuration API user (if different)', sessionOnly: true, help: 'Leave blank to use the Kepware username above.' },
      { key: 'KEPWARE_API_PASSWORD', label: 'Configuration API password (if different)', secret: true, sessionOnly: true },
      { key: 'KEPWARE_CONFIG_CERT_SHA256', label: 'Configuration API certificate (SHA-256)', sessionOnly: true, placeholder: 'read it with the button, then check it', help: 'Mosaic sends the login only to this certificate.' },
      { key: 'OPCUA_ENDPOINT_BACKUP', label: 'Backup Kepware server: OPC UA address (optional)', sessionOnly: true, placeholder: 'opc.tcp://kepware02.plant.local:49320', help: 'A second Kepware server with the same project (e.g. a redundant pair). Mosaic uses it only when the primary cannot be reached, and says so in its answers. Same login as above.' },
      { key: 'OPCUA_CERT_THUMBPRINT_BACKUP', label: 'Backup server: OPC UA certificate thumbprint (SHA-1)', sessionOnly: true, placeholder: 'shown by the setup checks; compare on the backup server', help: 'Run the setup checks: they show the backup server\'s thumbprint to compare and paste here.' },
      { key: 'KEPWARE_CONFIG_URL_BACKUP', label: 'Backup server: Configuration API address (optional)', sessionOnly: true, placeholder: 'https://kepware02.plant.local:57512' },
      { key: 'KEPWARE_CONFIG_CERT_SHA256_BACKUP', label: 'Backup server: Configuration API certificate (SHA-256)', sessionOnly: true, placeholder: 'shown by the setup checks', help: 'Mosaic sends the login to the backup server only with this certificate.' },
    ],
  },
  {
    id: 'litmus',
    name: 'Litmus Edge (Litmus official MCP server)',
    blurb: 'DeviceHub devices and tags, live values, DataHub history, digital twins and system events from Litmus Edge, through Litmus Automation\'s official MCP server. Read-only in Mosaic.',
    // Pinned by digest: the exact build Mosaic was tested with (Litmus MCP Server 1.5.0, Dec 2026).
    image: 'ghcr.io/litmusautomation/litmus-mcp-server@sha256:8a2ec33fe3fb150391ffb957a5366a45b9c5e670413161b7f1ae8a7353798104',
    port: 8000,
    transport: 'http',
    path: '/mcp',
    color: '#12302E',
    memoryMb: 512,
    dataDir: '/data',                                   // holds the trust file (Litmus Edge's confirmed certificate)
    cmd: ['/app/.venv/bin/python3', 'src/server.py'],   // the MCP server only; the image's default also starts an unauthenticated web chat UI
    fixedEnv: {
      HOME: '/tmp', XDG_CACHE_HOME: '/tmp/.cache',      // the SDK caches under $HOME; the root filesystem stays read-only
      REQUESTS_CA_BUNDLE: '/data/mosaic-trust.pem',     // the ONLY certificates the server trusts: Litmus Edge's confirmed one
      SSL_CERT_FILE: '/data/mosaic-trust.pem',
      VALIDATE_CERTIFICATE: 'true',
    },
    guide: '/docs/litmus',
    certPin: 'litmus',
    wizard: 'litmus',
    authNote: 'Mosaic adds these credentials to each request itself; the AI never sees them and the server keeps none. Use the setup wizard to check each step.',
    fields: [
      { key: 'LITMUS_URL', label: 'Litmus Edge URL', required: true, sessionOnly: true, placeholder: 'https://le-pune-01.plant.local', help: 'HTTPS address of Litmus Edge (host or host:port).' },
      { key: 'LITMUS_TLS_NAME', label: 'Name on the certificate', sessionOnly: true, placeholder: 'only if the URL is an IP the certificate does not cover', help: 'Mosaic connects using this name and maps it to the URL\'s address, so the certificate check still passes.' },
      { key: 'LITMUS_CLIENT_ID', label: 'API client ID (OAuth 2.0)', required: true, sessionOnly: true, help: 'System → Access Control → Tokens → OAuth 2.0 Client, in the Viewers group only.' },
      { key: 'LITMUS_CLIENT_SECRET', label: 'API client secret', required: true, secret: true, sessionOnly: true },
      { key: 'LITMUS_DB_USER', label: 'DataHub user (history)', sessionOnly: true, help: 'DataHub → DB Users, READ on tsdata. Leave blank for live values only.' },
      { key: 'LITMUS_DB_PASSWORD', label: 'DataHub password', secret: true, sessionOnly: true },
      { key: 'LITMUS_NATS_TOKEN', label: 'NATS token (optional, live topics)', secret: true, sessionOnly: true },
      { key: 'LITMUS_CERT_SHA256', label: 'Litmus Edge certificate fingerprint (SHA-256)', required: true, sessionOnly: true, placeholder: 'read it with the button, then check it', help: 'Mosaic connects only while Litmus Edge presents this certificate.' },
      { key: 'LITMUS_CA_PEM', label: 'Company root CA (PEM, optional)', sessionOnly: true, help: 'Only if Litmus Edge uses a company-CA certificate and does not send the full chain.' },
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
    authNote: e.authNote, guide: e.guide, certPin: e.certPin, wizard: e.wizard,
    fields: e.fields.map(f => ({ key: f.key, label: f.label, secret: !!f.secret, required: !!f.required, placeholder: f.placeholder, help: f.help, group: f.group, default: f.default, options: f.options, optionLabels: f.optionLabels, showWhen: f.showWhen })),
  }))
}
