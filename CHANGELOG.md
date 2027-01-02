# Changelog

All notable changes to Mosaic are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [1.6.269] - 2027-01-02
### Added
- Logos on the Siemens Insights Hub (Xcelerator mark), Rockwell FactoryTalk DataMosaix and Cognite Data Fusion cards, light and dark.
### Changed
- DataMosaix / Cognite: get_timeseries points to get_current_values for "which series are stale" questions (the live run used 7 per-series calls where one would do).

## [1.6.268] - 2027-01-02
### Fixed
- DataMosaix / Cognite: current values for a parent asset (a line, an area) read the time series of everything under it in one call, with `under` and `from_subtree`; before, it returned an error and the AI fetched each machine separately (seen in the live run). `subtree: false` keeps only the asset's own series.
- Cognite simulator: with SIM_TENANT set, an unknown Entra tenant is refused with AADSTS90002, so the setup checks' wrong-tenant explanation is tested.

## [1.6.267] - 2027-01-02
### Added
- Rockwell FactoryTalk DataMosaix and Cognite Data Fusion connectors (beta): two cards in Industrial connectors, one engine (`mosaic-cdf-mcp`). DataMosaix signs in through FactoryTalk Hub with Management Console credentials; Cognite through Entra ID (or another OIDC provider, or a token).
- Works with classic (asset-centric) and Cognite Core Data Model projects, detected automatically: asset tree and search with full paths, time series, current values with status and age, raw data points paged past Cognite's limits, time-weighted aggregates in the plant's time zone, events with subtype counts and durations, files, relationships, data-model views.
- Every documented Cognite read endpoint (480 operations in the spec index) through `call_api`; read/write comes from the permission Cognite documents for each operation, so POST list/search/aggregate calls are reads. Writes only for operations listed under Advanced settings; organisation administration (auth.cognite.com) refused.
- Setup checks: address, certificate, sign-in (Entra AADSTS and DataMosaix audience errors explained), project access, organisation, capabilities (required vs recommended, named), live data, least privilege, response time; commissioning record without secrets.
- Guides and pre-visit packs for both (/docs/datamosaix, /docs/cognite); the connectors deployment guide lists both.
- Simulator (Riverside bottling plant, classic and data-model modes, both sign-ins, rate limits, missing capabilities) and 31 tests.

## [1.6.266] - 2027-01-02
### Fixed
- Siemens Insights Hub connector: aggregate intervals also accept words (hour, day, daily, "2 hours"), which the AI used in the first live run (each cost a retry).
- Insights Hub simulator: Compressor B has its own gateway (the offline gateway no longer lists machines that still send data), the energy register integrates active power, unbiased noise, and the aggregate cache keys on the selected variables. Mosaic had flagged the first two inconsistencies itself in the live run.
- Insights Hub card and guide: the beta note no longer claims a Start for Free test that has not happened yet.

## [1.6.265] - 2027-01-02
### Added
- **Siemens Insights Hub connector (beta)** — Settings → Data sources → Industrial connectors → Siemens Insights Hub. Mosaic's own connector (`ghcr.io/ankurisb/mosaic-ih-mcp`) for Insights Hub (formerly MindSphere): public cloud (eu1, eu2, us1, cn1), virtual private cloud and local private cloud; classic (`/api/<service>/v3`) and new (`/<service>-<n>/v3`) API addresses; technical user or app credentials with automatic token renewal; certificate pinning or company CA; HTTPS proxy (CONNECT).
  - 18 tools: connection info, asset search/browse/details/list/types, current values, history (paged past Siemens' 2,000-record limit), pre-computed aggregates (split to Siemens' range and 200-item limits; v3 fallback for private clouds), events, gateway connectivity, cases, files, bulk (high-frequency) history, `list_endpoints`, `call_api` (any documented GET endpoint) and `call_api_write` (only operations the administrator lists; none by default).
  - Every request is checked against Siemens' published OpenAPI specifications (29 specs, 510 operations, bundled as `spec-index.json`). Quality codes decoded (OPC UA / OPC DA); bad values never averaged; ambiguous asset names reported, never guessed.
  - Setup checks: address and region, certificate/expiry, sign-in (tenant, roles), API address style (auto-detected, recommended), asset model quality, per-service access (missing roles named), live data and offline gateways, least privilege, response time. Recommended settings apply with one click. Commissioning record without secrets.
  - All limits configurable (Advanced settings). Simulator (`tools/ih-connector/sim`) with a two-site plant, deliberate faults, rate limits, expiring tokens, private-cloud mode and scale mode; 45 tests.
- Managed-connector forms: optional settings sit in a collapsed **Advanced settings** section.
- Guides: `/docs/insights-hub`, `/docs/insights-hub-previsit`, and `/docs/connectors` (deployment guide: public vs private cloud per platform, what the customer prepares, what the form does), linked from Industrial connectors.

## [1.6.264] - 2027-01-02
### Changed
- Settings menu: the 25 pages are grouped into six sections that fold open and shut. **Your account** (Password, Customization, Memory), **Organisation** (Setup, Users, Authentication, Notifications), **Data & AI** (Data sources, Connected tools, AI Provider, Business definitions, Analysis capabilities, RCA workflows), **Trust & compliance** (Guardrails, Answer reliability, AI Decision Log, Audit trail, Data retention), **Developers** (API keys, Developer API) and **System** (System health, Usage analytics, Backup & restore, Remote support, About).
  - Opening a page opens its section; the sections you open or close are remembered in the browser.
  - A closed section shows how many pages it holds. Sections with nothing visible to you (e.g. admin-only pages for a regular user) are hidden.
  - A test checks that every page belongs to exactly one section.

## [1.6.263] - 2027-01-02
### Changed
- **One type scale across the app.** About 2,000 literal font sizes in 79 components (20-odd different values: 9, 9.5, 10, 10.5, 11, 11.5, 12, 12.5 …) now use nine tokens in app/globals.css: `--fs-2xs` 10, `xs` 11, `sm` 12, `md` 13, `lg` 14, `xl` 16, `2xl` 20, `3xl` 28 and `4xl` 36 px.
  - Phones (≤760 px) step the whole scale up together (11.5 / 12.5 / 14 / 15 / 16 / 18 / 22 / 30 / 36). The per-component `isMobile ? 15 : 12` sizes are gone.
  - The same role gets the same size everywhere: menu items, chat titles, folder names, the account name and card titles are `--fs-md`; secondary lines (role, email, version, counts) `--fs-xs`; section captions `--fs-2xs`.
  - Settings → Customization → text size still zooms the whole page on top, so every size scales together.
- Named fonts (`Georgia`, `ui-monospace`, `monospace`) replaced by `var(--font-serif)` / `var(--font-mono)`.
- Folder rows in the chat list have the same padding as chat rows.
- A test fails on any new literal font size in components. SVG attributes and chart tick objects are exempt, because CSS variables don't apply there. DESIGN_SYSTEM.md and CLAUDE.md document the scale.

## [1.6.262] - 2027-01-02
### Changed
- Sidebar account footer (chat, the other pages, Settings): the name, role, email and version are sized like the menu items (15 px name on phones, 12.5–13 px on desktop; secondary lines 13 / 11 px instead of 10). The avatar and the account pop-up (Settings, Sign out) scale with them. The Small / Medium / Large text setting still zooms the whole page, so the footer scales with everything else.

## [1.6.261] - 2027-01-01
### Changed
- Data sources: on screens narrower than 720 px the sub-tab strip (Browse, Industrial connectors, Databases …) is one row that scrolls sideways, with no scrollbar, snapping to tabs, and the selected tab scrolled into view. On wider screens it wraps as before. The tabs are now a proper tablist (role and aria-selected).

## [1.6.260] - 2027-01-01
### Changed
- Industrial connectors: logos sit in a fixed-width slot (108 px, up to 30 px high), so the connector titles line up whatever the logo's proportions.

## [1.6.259] - 2027-01-01
### Changed
- Industrial connectors: the vendor logos (Ignition, Kepware, Litmus, OPC UA, IBM Maximo, AVEVA, Microsoft Fabric; ThingsBoard on file) are shown on the cards and in the detail panel. Each has a light version and a dark version (dark lettering turned light, brand colours kept); the theme picks one by CSS. Files are self-hosted, 96 px high, with transparent backgrounds and trimmed margins. The initials tile remains the fallback.
- Industrial connectors: removed the introductory paragraph under the page title.

## [1.6.258] - 2027-01-01
### Fixed
- The AVEVA PI connector image was missing from the MCP manager's default image allowlist (`MCP_ALLOWED_IMAGES`) and from the pre-pull list, so provisioning failed with "not on the manager allowlist". A new test fails if any catalog connector image is missing from either list. Existing installs: add `ghcr.io/ankurisb/mosaic-pi-mcp` to `MCP_ALLOWED_IMAGES` if you override it, then recreate `mcp-manager`.
- Connector logo placeholders use a short acronym as it is, and skip vendor names ("AVEVA PI System" → PI, "Inductive Automation Ignition" → IG).
- PI simulator: an account name that already has a domain is not prefixed again.

## [1.6.257] - 2027-01-01
### Added
- **AVEVA PI System connector (beta)**: a managed connector (`ghcr.io/ankurisb/mosaic-pi-mcp`, `tools/pi-connector`) that reads PI through PI Web API, GET only.
  - Tools: list_servers, search_points (name pattern and descriptor), browse_assets / find_assets / list_assets (AF hierarchy, templates, attributes and their PI points), get_current_values (quality and age), get_history (recorded paged exactly, interpolated, plot; partial reads say so), get_summary (PI-computed time-weighted average, min, max, total, count, std dev, range, percent good, delta, per interval) and search_event_frames (counts and hours grouped by element, template or an attribute such as Reason; open frames count to now).
  - Bad values (system digital states such as I/O Timeout and Shutdown) are reported as states and never averaged. Tags are addressed by name, path or AF attribute path, never by WebId.
  - Sign-in: Basic over HTTPS, bearer token, or OIDC client credentials (renewed automatically). The certificate is pinned (credentials are sent only after it matches), a CA can be given instead, and plain http only with an explicit flag. 4 parallel requests; transient failures are retried.
  - Setup checks (`lib/pi-check.ts`): address; certificate; sign-in via /system/userinfo, recognising Windows-only (Kerberos) servers with the Basic fix; version; Data Archives; AF databases; read access; least privilege; response time. There is a downloadable commissioning record with no secrets.
  - Industrial connectors card (Beta), Browse entry, guide (docs/PI.md) and pre-visit pack (docs/PI_PREVISIT.md).
  - PI Web API simulator (`tools/pi-connector/sim/pi-sim.mjs`) written from the public reference, with deliberate data problems (I/O Timeout windows, a shutdown, a flat-lined sensor, a stale tag, downtime frames including an open one). There are 43 tests: values, summaries and event-frame totals checked against independently computed truths, paging without duplicates, partial reads, quality, errors, a Kerberos-only server, OIDC, the MCP process over HTTP and over pinned TLS, and a changed certificate.

## [1.6.256] - 2027-01-01
### Added
- Industrial connectors: vendor logo tiles on each card and in the detail panel, replacing the coloured dot. Logos are self-hosted from `public/connectors/logos/<id>.svg|png` (no CDN, works air-gapped) and sit on a light tile in both themes (new tokens `--logo-tile`, `--logo-tile-border`). Without a file, the tile shows the connector's initials. See `public/connectors/logos/README.md` for file names.

## [1.6.255] - 2027-01-01
### Added
- Configurable data-source limits: Settings → Data sources → **Limits** (admin), with per-connection overrides under **Limits for this source** in a database connection's form. Covers queries at once per source, query and Entra connect timeouts, rows to the AI and to data files, tables and columns read from a schema, the schema re-read interval, Describe sampling/batching/parallelism, and asset-map rows per table. Resolution is default → environment variable → global → connection, every value is clamped to a safe range, changes apply within a minute with no restart, and every save is audited (`SOURCE_LIMITS_UPDATE`, old and new values). New: `lib/source-limits.ts`, `/api/source-limits`, migration 038 (`source_limits`, `db_connections.limits_json`), docs/LIMITS.md.
### Changed
- "Queries at once per source" now paces every database engine (Postgres, MySQL, Snowflake, BigQuery, Databricks, ClickHouse…), not only SQL Server/Fabric and APIs.
- A connection's stored `query_timeout_ms` of 30000 (the default every row got) no longer masks the configured timeout; a deliberately changed value still applies.
- Postgres deployments gain the `agents.last_event_seen` column (migration 037 had only reached SQLite).

## [1.6.254] - 2027-01-01
### Fixed
- Describe: draft keys are mapped back to the schema's own spelling. On Fabric the AI returned `dbo.t.col`, `t.col` and bare `col` in one draft, and about 40% of fields matched nothing. Keys that can't be mapped unambiguously are dropped, and duplicates keep the richer draft.
- Describe: Save sends large drafts in chunks of 400 (the server takes 500 per call), so a wide lakehouse can be saved in one click.
- Asset graph from databases: assets now come from tables named for a thing (dim_asset, assets, machines, equipment…), keyed by a readable code (asset_code) before a surrogate id, and labelled by the matching name column. Before, every table with an identifier became an asset source keyed by its first identifier: on a gold layer that made tenants (tenant_key), events and checksheet fields into "assets". Sources without such a table fall back to tables whose id names a thing (machine_id).

## [1.6.253] - 2027-01-01
### Fixed
- Describe on wide schemas: the whole schema went to the AI in one call, and a 23-table lakehouse (~250 columns) was cut off mid-JSON, so no field was drafted. Tables are now drafted in batches of about 60 columns, 3 at a time, and merged. A failed batch only loses its own tables, and the warning says so. Up to 24 tables are sampled.

## [1.6.252] - 2027-01-01
### Fixed
- SQL Server schema introspection failed on Fabric ("Invalid object name 'information_schema.tables'"): Fabric uses a case-sensitive collation, so catalog views are now written `INFORMATION_SCHEMA.*`. Views are included as well as tables, and all columns come back in one query rather than one round trip per table.
- Fabric setup checks: pasting the Fabric web address stops at Address with a copy-the-SQL-connection-string fix, instead of timing out on 1433 as if a firewall were at fault. A dropped connection on a Fabric host now points first to a mistyped workspace part of the connection string. The wrong-lakehouse fix no longer says names are case-sensitive (they are not).
### Docs
- FABRIC.md: "Teach Mosaic what the lakehouse holds" (Describe, asset map, description), "Find it later" (Industrial connectors card), expired-secret code, a time-zone note, and updated check causes.

## [1.6.251] - 2027-01-01
### Fixed
- SQL Server schema introspection built its own SQL-login config and ignored Entra service-principal sign-in, so the schema of every Fabric, Synapse and Azure SQL connection failed to load ("Authentication token is missing in the federated authentication message"). Chat then had no table list for the source, and Describe could not run. It now uses the same config as queries, with a 60 s introspection timeout.
- Entra sign-in gets at least 15 s to connect (a Fabric capacity's first connection measured 4.4 s against the 5 s default).

## [1.6.250] - 2027-01-01
### Fixed
- Chat: a database connection's description was never shown to the model (the query that lists databases left it out), so a description could not steer questions to the right source. The FTS flag was also missing.
- Asset graph: semantic keys of schema-qualified tables (`dbo.dim_asset.asset_name` on SQL Server/Fabric, `plant.t.col` on Postgres) were split at the first dot, so a whole schema became one bogus table and no assets were found. The table is now everything before the last dot, quoted part by part.
- Describe: row samples used `LIMIT`, which SQL Server/Fabric reject, so drafts were written without sample values. Samples are now dialect-aware (TOP / LIMIT / FETCH FIRST), cover up to 24 tables with dimension/master tables first, and the schema text sent for drafting goes up to 16k characters instead of 6k.
- Clarify chips: an option that is a source's internal id is shown as that source's name; an unknown bare id is dropped.
### Added
- Industrial connectors: Microsoft Fabric card. Its detail view shows the SQL analytics endpoint, lakehouse, workspace, how Mosaic signs in (client and tenant IDs, secret hidden), read-only state and description, and runs the setup checks in place. Edit opens the saved connection's form.

## [Unreleased]

## [1.6.249] - 2027-01-01
### Fixed
- Connector detail view: a failed call shows what happened ("the tool answered with an error", or the reason) and
  the arguments sent (as recorded in the audit trail, secrets redacted).

## [1.6.248] - 2027-01-01
### Fixed
- Connector detail view:
  - Activity counts every call of the last 7 days in the database. It stopped at 500 before, and a trigger
    polling every minute passes that quickly.
  - The last failure shows its reason.
  - Unset settings show as "Default: …" instead of looking saved.
  - Options show their labels, e.g. "API key (MAS 8/9…)" instead of "apikey".

## [1.6.247] - 2027-01-01
### Added
- Industrial connectors: clicking a card opens its detail view. For each connection it shows:
  - **Connects to:** every address the connector uses (gateway URL, Maximo address, OPC UA endpoint, Kepware
    Configuration API…).
  - **The connector Mosaic runs:** the address Mosaic reaches it at, protocol and authentication, container, image,
    resource limits and running state.
  - **Settings:** secret values never reach the browser; they show as "Set (hidden)".
  - **Tools:** each tool with its access decision (allowed, needs approval, blocked) and description.
  - **Activity:** calls and failures in the last 7 days, the most used tools, the last call and the last failure.
  - **Actions:** Test connection, Edit settings, Tool access.
- Connections API: `details` action (admin) with the above.
### Changed
- Editing a managed connection pre-fills its saved settings (non-secret values); secrets stay blank and blank keeps them.

## [1.6.246] - 2027-01-01
### Fixed
- Data sources: Back after Connect from Industrial connectors returns to Industrial connectors (was Browse).
- Industrial connector cards: the brand-colour dot has an outline, so dark brand colours show in dark mode.

## [1.6.245] - 2027-01-01
### Added
- Settings → Data sources → **Industrial connectors**: a card for each industrial connector (Ignition, PTC Kepware,
  Litmus Edge, OPC UA, IBM Maximo) with what it connects, the versions it supports and how many are connected.
  **Connect** opens that connector's form, **Guide** opens its setup guide, and **Pre-visit pack** the site checklist.
- Browse finds the same connectors (search "Maximo", "Kepware", "SCADA", "CMMS"…) and opens their forms.
- Every managed connector's form links its setup guide (before: only those with a setup wizard).

## [1.6.244] - 2027-01-01
### Changed
- Connect IBM Maximo guide (Docs → Connect IBM Maximo) rewritten end to end for the site's Maximo administrator and the
  Mosaic administrator: what Mosaic answers, the Maximo side (group, user, sign-in choice, certificate, network), the
  form field by field, every setup check, tool access, attachments, asset links, agent triggers, writes, rotation and
  updates, a manual path without managed servers, and troubleshooting by Maximo error code. Pre-visit pack updated.
### Fixed
- Tool access: a tool named "change_…" is classed as a write even when a server doesn't mark it, so it is never
  pre-approved.

## [1.6.243] - 2027-01-01
### Fixed
- Chat routing note gives the record key as well as the system ("BOILER 13387" → 23387@NASHUA), so the first
  lookup is the right one.
- Asset Explorer: a level with many nodes wraps every 14 (one group of 240 machines was 37,000 px wide);
  search results keep names on one line.

## [1.6.242] - 2027-01-01
### Fixed
- Asset graph: every node's properties (aliases, system, site, type) were lost when the graph was read, because
  the SQLite adapter already parses JSON text and it was parsed again. Chat now matches asset numbers given as
  aliases, and the Explorer shows each node's system and properties.
- Developer API keys: scopes stored as ["read","write"] fell back to read-only for the same reason.

## [1.6.241] - 2027-01-01
### Fixed
- Asset Explorer: groups are packed into rows instead of one long strip (hundreds of groups made the map about
  150 times wider than tall, so it shrank to a few pixels high); the canvas keeps a usable height on narrow
  screens; search and zoom no longer overlap there.

## [1.6.240] - 2027-01-01
### Changed
- Asset Explorer at Maximo scale: a group with more than 40 items shows only the linked ones (and the selection)
  plus one "N more" node; opening it shows the first 200. Search finds any asset by name or number. The server
  sends only what is drawn (the lab graph went from 11.7 MB per visit to the visible map).

## [1.6.239] - 2027-01-01
### Fixed
- Agent triggers (new records) re-took their baseline every minute and never fired: the database layer returns
  the stored list already parsed, and it was parsed again. Found on the lab with a real trigger; both forms are
  now read, and a save keeps the list.
- Asset links: no suggestions from a UUID "containing" an asset number, or between names whose numbers differ
  ("CNC2" / "CNC 20", "PUMP 101" / "PUMP 102"); containment is on whole words and numbers; same words and
  numbers score 0.9.

## [1.6.238] - 2027-01-01
### Fixed
- Chat: a relative period ("last 30 days") counts back from today, not from the latest record seen; if the
  data stops earlier, the answer keeps the user's window and says so.
- Release gate: documents case accepts the attachment's description; the cancelled-work-order savings case
  accepts "no basis for a saving".

## [1.6.237] - 2027-01-01
### Fixed
- Agent triggers (new records): records that arrive during a cooldown are held for the next run instead of
  being marked seen; records are marked seen only once their run has started, so a skipped or failed start
  cannot lose them. Each trigger check and any trigger error is now logged (the scheduler self-call dropped them).
- Agent builder: the trigger check no longer says "these become the starting point" when no record has the
  key field.

## [1.6.236] - 2027-01-01
### Fixed
- Asset graph: the build read only a preview of each page of MCP assets (a page of 1,000 is over the chat
  inline limit), so Maximo showed 369 of 19,312 assets. The build now takes the full result.

## [1.6.235] - 2027-01-01
Maximo made first-class beyond work orders: routing, the site's own objects, every sign-in, a least-privilege
recipe, assets linked to machine data, attachments, and agent triggers. The last three are generic (any MCP source).
### Added
- Routing: each MCP server's own summary of what it holds (source_summary, refreshed every 6 h) goes into the
  prompt, so a question about asset health, purchasing or safety goes to Maximo without naming it.
- Maximo: the site's own object structures found by discovery and placed by their securing application; IBM
  integration copies hidden unless asked.
- Maximo sign-in: API key, native user/password (maxauth) or HTTP Basic (LDAP); session cookie reuse;
  credentials only in headers; the form shows the fields of the chosen sign-in.
- Setup checks: the security-group recipe for the customer's Maximo administrator, from the coverage result.
- Asset graph: MCP sources and their assets (Maximo list_assets, asset maps) join the graph; same-as links are
  suggested across systems at scale and confirmed in Assets; a confirmed pair resolves as one machine in chat.
- Attachments: list_attachments / get_attachment on any Maximo record. Files returned by ANY MCP server
  (embedded resources) are read as text on the Mosaic side (PDF, Word, PowerPoint, Excel, CSV, text); base64
  never reaches the model; pictures and scans say they have no text.
- Agents: event triggers on any MCP source, either "a new record appears" (baseline first, once per new key) or
  "a value crosses a limit"; only tools allowed without approval; builder with Check now.
### Fixed
- PDF text extraction retries pdf.js's first-parse "bad XRef entry" on valid small PDFs (chat uploads too).
- NCR numbering test assumed the year 2026.

## [1.6.234] - 2026-12-31
Fixes from the first release-gate run over the new Maximo areas (22/33 on 1.6.233).
### Fixed
- No forced "Which plant should I look at?" for subjects only a maintenance system holds (purchase orders and
  requisitions, incidents, known errors, contracts, vendors, invoices, hazards, tag-outs, crafts, labour hours or
  cost, GL, job plans, inspection results, risk and health scores). Six gate questions were answered with it.
- A name not in Mosaic's plant catalogue (e.g. Maximo site BEDFORD) is no longer "unknown": the lookup names the
  connected systems that keep their own sites, assets and tags, and the model queries them.
- Asked for a person's phone or e-mail or a vendor's bank details, answers now say Mosaic withholds them by design
  (they never leaked; answers had suggested they might be blank or switchable by an administrator).

## [1.6.233] - 2026-12-31
Maximo: from 22 object structures to everything the server offers, checked against a real IBM MAS 9.
### Added
- **Discovery**: the connector reads Maximo's own list of object structures (`/api/apimeta`; 401 on the IBM MAS 9
  trial) and may query any of them, except security, administration and integration objects (users, API keys,
  security groups, scripts, endpoints, saved queries …), which are refused even if added. Older Maximo without
  apimeta keeps the built-in list.
- **`list_objects`** (by business area) and **`describe_object`** (field names, types, labels, value lists and child
  lists from `/api/jsonschemas`, no data), so the model uses real field names, including customer additions.
- **Dedicated tools**: `purchasing_status` (open and late orders, by vendor, what is on order for a job, requisitions
  waiting), `labour_summary` (actual LABTRANS hours by person, craft, work type, work order), `safety_for_work`
  (hazards, precautions and tag-outs on a job, from `wosafetylink`), `asset_downtime` (asset status history:
  events, hours, assets still down, availability). `get_record` works on any object with `key_field`.
- **People data** setting (`MAXIMO_ALLOW_PEOPLE`, on by default): labour, crafts, crews, shifts, person records
  read-only. Phone, e-mail, home address, birth date, pay rate, card and bank numbers are never passed on, on any
  object (real MAS 9 vendors carry bank accounts; people and vendor contacts carry procurement card numbers).
- **Coverage by area** in the setup checks: for each area, readable / count only / refused with Maximo's reason
  (BMXAA9886E site, BMXAA9887E organisation, BMXAA0024E read, BMXAA9301E object structure) and the fix.
- Simulator: purchasing, labour, safety, incidents and problems, asset status history, meter readings,
  inspections, GL, health and predict scores, KPIs, documents, material issues, assignments, work logs, on the
  real MAS 9 field names; `apimeta` and `jsonschemas`; organisation, authorisation and distinct refusals.
- Release gate: 23 more Maximo questions across purchasing, labour, safety, service desk, downtime, meters,
  inspections, health, KPIs, finance, documents and privacy (35 in all).
### Fixed
- Breakdowns on count-only objects where Maximo also refuses `distinct` (BMXAA9757E / BMXAA10000E on the IBM
  trial) keep the total and explain why, instead of failing.
- Explanations for BMXAA9887E, BMXAA9301E and BMXAA4216E.

## [1.6.232] - 2026-12-31
### Fixed
- **Every outgoing connection could wait about 10 s.** OPENMETER_URL named a host that does not resolve; each tool
  call started a metering lookup that held one of Node's 4 shared DNS threads for 5 s, and lookups for MCP
  servers, databases, APIs and the AI model queued behind them (measured on production: a 2 ms lookup took 10 s
  with 5 metering lookups in flight). Metering now pauses for 10 minutes after a failure, and the container runs
  with 16 such threads (UV_THREADPOOL_SIZE).
- Answer reliability: the five summary cards fit on one row.
- Chat release gate: counts that move with the clock (overdue PMs) are checked within a small tolerance.

## [1.6.231] - 2026-12-31
Answer reliability, after the 31 Dec Maximo chat that could not say why work orders were cancelled.
### Added
- **Forgiving tool arguments for every tool** (lib/arg-coerce.ts). Built-in tools and every MCP server's tools
  (Maximo, Kepware, Litmus, OPC UA, Ignition, customer servers) have near-miss arguments repaired against the
  tool's own schema when exactly one repair fits: singular/plural and letter case in allowed values, "5" for 5,
  a single value for a list, siteId for siteid, Read_History for read_history. Nothing is invented or dropped.
  The model is told what was reinterpreted; the audit records it.
- **Wrong-request errors are marked** (`error_kind: "usage"`) with how to fix the call ("must be one of …, did you
  mean …", missing required arguments), and the per-turn stop uses the mark instead of matching text.
- **Tool contract tests** generated from every tool schema (built-in, Maximo, recorded official OPC UA and Litmus
  tool lists): sound schemas, unambiguous allowed values, near-misses repaired, correct calls untouched, and every
  Maximo object name variant reaching the right object. They found two connector gaps, fixed here.
- **Simulator fidelity check**: the Maximo simulator must have every field and child list the connector reads
  (tasks, materials, long descriptions, PM sequences, SR status history and work log, job plans added).
  `shape-capture.mjs` records a real Maximo's field names (no values) for comparison.
- **Chat release gate** (evals/chat): questions asked through the real chat, right answers read straight from the
  simulator, deterministic scoring (right facts, no invented ones, no internals, honest about gaps, source errors,
  time), smoke and full sets, regression against a baseline.
- **Settings → Answer reliability**: daily share of answers that could not get everything, wrong requests vs source
  errors, repeat-failure stops, an alert when the rate jumps, and export of failed answers as draft gate cases.
- **Honest answers on failure**: the prompt keeps "the source has no such data" apart from "I couldn't retrieve it"
  and bans describing internals; when a lookup failed and was never fixed and the answer is silent about it, a
  plain "not everything could be retrieved" line is added.
### Fixed
- Questions that already say where to look ("Using Maximo, … in total", "across all sites") no longer get a forced
  "Which plant should I look at?".
- Maximo connector: argument errors say what was wrong and which object names exist (not internal mxapi names).
- A Maximo object structure that does not exist on a server counts as a wrong request, not a failing source.

## [1.6.230] - 2026-12-31
### Fixed
- **Maximo: opening a record by a singular name failed.** get_record (and search/count defaults) only knew the exact
  names "workorders", "assets", …; "workorder", "WO", "work order" now resolve to the same object with its key and
  fields. Real chat: four get_record calls for "workorder" were refused and the answer could not say why work
  orders were cancelled.
- **Wrong-argument errors no longer block the source.** The per-turn stop counted a refused argument the same as a
  failing server, so the corrected fifth call was never run. Argument errors now have their own cap (6) and do not
  count toward the 3-failures stop.
- MCP audit rows now say where slow calls waited (`list_ms`, `queue_ms`, when over 1 s).
- **Chat end no longer waits on metering.** The usage event to an unreachable OpenMeter was awaited (3 s timeout).
- **Audit shows which record a read touched.** An argument named `key` holding a short record id (wonum, assetnum)
  is kept; secret-shaped values are still redacted.
### Added
- **Maximo get_record returns status history and work log** for work orders and service requests, including the
  memo typed at each status change, which is where Maximo keeps cancellation and hold reasons. Falls back to the
  base record if the object structure has no such child.
- Maximo simulator: status history with cancellation and waiting-for-material memos, and cancellation notes.

## [1.6.229] - 2026-12-31
### Added
- **Follow-up buttons that fit the answer.** Every main-chat answer now ends with 2-3 next questions specific to
  it (the record, machine, period or check it discussed) instead of the fixed Go deeper / Simplify / Examples /
  What next. The model appends a hidden `<followups>` list (stripped live while streaming and from what is stored);
  if it gives none, a small fast-model call proposes them (8 s cap); if that fails, the generic buttons remain.
  None on clarifying questions or failed turns; RCA actions still take precedence. A button only sends its text:
  anything that would change data still goes through the approval card. Opt-in per request (`followups: true`),
  so the panel builder, dashboard dock and Copilot are unaffected. Stored in `messages.followups`
  (migration 035) so they come back when a chat is reopened. `lib/followups.ts`, 8 tests.
### Fixed (from the live write test on production, 31 Dec)
- Audit trail: a write held for approval is logged as `MCP_APPROVAL_REQUESTED` (was `MCP_BLOCKED` / failure) and
  the person's decision as `MCP_APPROVAL_DECISION` with the arguments approved (was `MCP_POLICY_UPDATE`).
- Maximo write tools name the record `record` (wonum / ticketid / key): an argument called `key` was masked as a
  secret in the audit log, so the trail showed the work order as `[REDACTED]`. `key` is still accepted.

## [1.6.228] - 2026-12-31
### Changed
- Maximo catalog and form text: read-only unless *Allow writes*; API-key guidance for writes.
### Fixed (found on a real IBM MAS 9 SaaS trial, 31 Dec)
- Maximo user identity read from MAS 9's `whoami` (`loginUserName`, `loginID`, `personId`, `defaultOrg`); the
  overview and setup checks showed an empty user id on MAS.
- A user with no site authorisation (Maximo `BMXAA9886E`: work orders, assets, locations, PMs, inventory hidden;
  SRs and sites still visible) is named as such in answers and in the setup checks, with the Security Groups fix,
  instead of a generic "rejected the query".
- Least-privilege check: MAS 9 has no `MXAPIUSER` (404 BMXAA4216E, previously read as "cannot read users");
  now also warns when the key's user can see API key records (`MXAPIAPIKEY`).
- Simulator answers `whoami` in the MAS 9 shape and models the no-site user (`no_site` fault).
- **Users who may count but not read** (Maximo `BMXAA0024E` "The action READ is not allowed", seen on the trial):
  `count_records` falls back to Maximo counts per value / per period (the earliest date found by binary search
  on counts), so breakdowns and trends stay exact; listing records and sums say why they cannot be done.
- **Unknown attribute** in a filter: real Maximo answers 400 `BMXAA8781E`; the simulator returned 0 rows, which
  hid the mistake. The simulator now errors like Maximo and the message tells the model to check field names.
- Verified on the real MAS 9 trial (read-only, via the user's own session): `count=1`, `distinct`, `in [...]`,
  `"%x%"`, ISO dates and `="*"` / `!="*"` all accepted, with consistent totals (151 + 324 = 475).

## [1.6.227] - 2026-12-31
### Added
- **Maximo writes (opt-in).** New connection setting *Allow writes* (`MAXIMO_ALLOW_WRITE=1`) offers
  `create_workorder`, `create_service_request`, `add_worklog`, `change_status` (Maximo's changeStatus, its rules
  apply) and `update_record` (plain fields; never key, site, org or status). Rules in the bridge: no DELETE and no
  override but PATCH is ever sent; writes stay in the connection's sites; an identical call within 10 minutes is
  not written twice; writes are never retried automatically; every write reads the record back. Tools are listed
  as not read-only, so Mosaic classes them as writes: each call needs a person's approval. Simulator models
  Maximo's create / PATCH / MERGE / changeStatus semantics and a read-only user. 12 new tests.
### Fixed
- **Editing a database connection wiped its Entra tenant ID** (and Snowflake warehouse/role, Databricks HTTP
  path): the list API did not return those fields, so the edit form saved them blank. The list now returns them,
  the form loads them, and an update keeps stored values when the form sends them empty.

## [1.6.226] - 2026-12-30
### Added
- **Microsoft Fabric setup checks** (Settings → Data sources → Microsoft Fabric / Synapse → *Run setup checks*,
  `lib/fabric-check.ts`, also for Azure SQL / Synapse with Entra sign-in): address, network (DNS + TCP 1433),
  Entra sign-in with AADSTS codes turned into causes (wrong/expired secret, wrong tenant, app not in tenant,
  Conditional Access), access to the lakehouse/warehouse (workspace access, tenant setting, wrong item name,
  paused capacity, throttling), tables visible (0 → SQL endpoint not synced), read-only (the app's database
  permissions; warns on Contributor+), workspaces the app can see (Fabric REST), response time. Downloadable
  check record without credentials; audited as `DB_SETUP_CHECK`. Works on unsaved form values or a saved
  connection (the stored secret stays on the server).
- In-app guide **Connect Microsoft Fabric** (`/docs/fabric`).
### Fixed
- **T-SQL row cap broke `SELECT DISTINCT` and `SELECT TOP n` questions** on every SQL Server / Azure SQL /
  Fabric source (chat and Query Builder): the cap was inserted as `SELECT TOP 500 DISTINCT …` /
  `SELECT TOP 500 TOP 5 …`. Now placed after `DISTINCT`, and a query's own `TOP` is kept (`mssqlTop`).
- Query Builder, connection test and health monitor used `mssql.connect()`, which returns the driver's single
  global pool whatever config is passed: two SQL Server connections used close together could run against the
  wrong server. Each now opens its own pool.
- Health monitor ignored Entra sign-in for SQL Server-family connections, so Fabric / Azure SQL connections
  showed as unhealthy.
### Changed
- SQL Server-family queries (chat) run at most 3 at a time per connection (Fabric capacities throttle bursts);
  Entra-signed errors reach chat with the cause and fix attached (e.g. capacity paused, app not added to the
  workspace).

## [1.6.225] - 2026-12-30
### Fixed
- **1.6.224 shipped without the SQL Server driver** ("Cannot find module 'mssql'" for every SQL Server, Azure
  SQL and Fabric connection; production was rolled back to 1.6.223 within minutes). Cause: tedious 20 and the
  newest @azure packages require Node 22; the image runs Node 20, and because `mssql` was an *optional*
  dependency npm dropped it silently. Now: `mssql` 12.8.4 is a required dependency, tedious is pinned to 19.2.2
  (Node 18.17+), and the @azure packages are pinned to the Node 20-compatible set 1.6.223 shipped.
- New test `lib/runtime-engines.test.ts` fails the build when any production package needs a newer Node than the
  Dockerfile's, and when `mssql` is optional again.

## [1.6.224] - 2026-12-30
### Fixed
- **Microsoft Fabric / Azure SQL with Entra sign-in never connected** ("Connection lost - socket hang up" in ~100 ms).
  `mssql` 10 bundled its own tedious 16.7.1, which Fabric's SQL endpoint drops during the handshake; the
  top-level tedious was newer but unused. Found on the first real Fabric workspace (the 1.6.28 test used a
  fake host, which fails the same way). Upgraded to `mssql` 12.8.4 with tedious pinned to 20.4.4 (override);
  verified the new driver reaches Microsoft sign-in on the real endpoint. All SQL Server paths use it.
### Changed
- Catalog: **Microsoft Fabric / Synapse** now opens the connection form with Entra service-principal sign-in,
  port 1433 and **read-only on**; Snowflake, Databricks, BigQuery and Redshift also open with read-only on.
### Added
- Maximo connection form: optional request timeout (`MAXIMO_TIMEOUT_MS`, default 60 s, clamped 1 s–10 min), so the
  "raise the timeout" advice chat gives for a slow Maximo is something an admin can actually do.

## [1.6.223] - 2026-12-30
### Fixed
- Maximo connector: inventory reads the item's total on-hand balance from `curbaltotal` (what Maximo's inventory
  object holds; `curbal` is the per-bin balance), so reorder-point and stock-out answers work on a real Maximo.
  `curbal` is still accepted if present.
### Changed
- Maximo connector accepts the names people and models reach for first: object `workorder` / `work orders` / `WO` /
  `asset` / `service request` …, and symbol operators (`>=`, `<`, `!=`, …) alongside `gte`, `lt`, `ne`. Found in
  live chat tests, where the first call of a question failed on these.
- Maximo tools now say that with no site filter they cover every site, so chat answers for all sites instead of asking.
- Maximo simulator: available balance never exceeds current balance; a bad control request no longer stops it.

## [1.6.222] - 2026-12-30
### Added
- IBM Maximo as a first-class connector (Settings → MCP servers → IBM Maximo). Mosaic's own read-only MCP bridge
  (`ghcr.io/ankurisb/mosaic-maximo-mcp`, built with each release, run by the MCP manager) reads Maximo's REST API
  (MAS Manage 8.x/9.x, Maximo 7.6.1.2+) with an API key: work orders, assets, locations, PMs, service requests,
  inventory, plus allow-listed job plans, failure codes, meters and classifications. Never users, keys or security.
  Tools: maximo_overview, search_records, get_record, count_records (exact counts, group-by, time series by
  per-period Maximo counts, sums), reliability_summary (failures, MTTR, MTBF with definitions), pm_compliance,
  inventory_status, query_records. GET only; validated query values (no oslc.where injection); optional site
  restriction applied to every query; certificate pinning with the request written only after the pin matches;
  4 requests at a time, 60 s each, transient 5xx/resets retried twice; unsorted paging avoided (key order) and
  duplicates detected. Answers that cannot be exact say complete:false and how to narrow.
- Maximo setup checks (address, certificate trust/pin and expiry, API key via whoami, read access per object,
  least privilege, sites, response time) and a commissioning record; Connect IBM Maximo guide and pre-visit pack.
- Maximo REST simulator (tools/maximo-connector/sim) with 250,000 work orders and fault switches; 24 tests;
  scripts/test/maximo-stress.mjs scale run (all answers checked against the data).

## [1.6.221] - 2026-12-29
### Added
- Chat and agents can run a Digest: new tool `run_digest` runs a Digest template (e.g. the Daily Performance
  Summary) for a date through the same engine and data mapping as the scheduled Digest, so the figures in chat are
  the Digest's own (line output vs previous day, production by machine and shift, downtime by reason, 24-hour split,
  per-machine availability and OEE). Respects the chat's selected sources. In the agent builder too.
- Chat names the columns of FactoryOS's unlabelled report rows (runtime and downtime reports) from the Digest's field
  map (FactoryOS's own export headers). Found live: chat could not tell that position 15 is setup time.
### Fixed
- Calls to one API source are paced (3 at a time across chat, agents and Digests; `API_SOURCE_CONCURRENCY`) and a
  read that timed out is tried once more. Found live: a slow source answered a burst of chat requests with timeouts
  and part of the machines were left out of an answer.

## [1.6.220] - 2026-12-29
### Fixed
- Scheduled reports and agents run after a restart even when nobody opens Mosaic. Found live: after the 1.6.219
  deploy no scheduler tick happened (an agent's 17:00 slot was missed) because the built-in scheduler was started as a
  side effect of the first page or API request, not at boot. It now starts in the server's boot sequence
  (instrumentation), so an overnight reboot or a deploy no longer silently skips the morning reports.

## [1.6.219] - 2026-12-29
### Fixed
- Agent runs cut off by a restart no longer block the agent for an hour. Found live: a run open when 1.6.217 was
  deployed stayed 'running', so the scheduler (correctly) skipped the agent's next slots as busy. Runs execute inside
  the server process, so any run still 'running' that started before the process did is now closed straight away
  ("interrupted: Mosaic restarted during the run"); hung runs are still closed after an hour.

## [1.6.218] - 2026-12-29
### Fixed
- Kepware backup failover is decided by reachability, not speed. Found live: an 8 s limit on the primary's
  Configuration API sent a healthy primary to the backup while it serialised a 40,000-tag channel. Mosaic now fails
  over only when no TCP connection to the primary opens within 3 s (re-checked every 15 s), or when a request fails
  and the primary has become unreachable; a reachable primary gets the normal timeout.
- Kepware answers no longer claim a server answered when nothing was asked: an answer served from Mosaic's inventory
  cache says "not contacted for this answer" instead of "primary" (found live: the model concluded the primary was
  partly up during an outage).
- Kepware inventory: a channel listed by Kepware but gone (404) or forbidden (403) when read is left out and named
  (unreadable_channels) instead of failing the whole inventory, read or health action.

## [1.6.217] - 2026-12-29
### Fixed
- Scheduled and event agents no longer pile up when a run is slow or hangs. Found live: with a data source down, a
  20-minute agent started a new run on every 1-minute scheduler tick, because its last-run time was written only after
  the run finished (event agents had the same pattern for their edge state). The slot is now claimed before the run,
  an agent whose previous run is still going is skipped (and the skip is reported), and runs left 'running' for over
  an hour (a restart or a hang) are closed as failed with the reason.

## [1.6.216] - 2026-12-29
### Fixed
- Kepware/OPC UA backup failover now works when the primary drops off the network. Found live on 1.6.215: with the
  primary's ports blocked, OPC UA calls hung until the 60 s timeout and the MCP server never reported the session as
  lost, so Mosaic never switched. With a backup configured, Mosaic now checks (TCP, 3 s) that the server the session
  is on still answers before each call and switches when it does not; a read that hangs mid-call is checked, switched
  and repeated once; and it returns to the primary once that has answered again for 5 minutes. Each switch is audited
  (stage opcua_server_switched, with the reason).
- Setup checks apply the private-network address guard to the backup server addresses too.

## [1.6.215] - 2026-12-29
### Added
- Kepware: optional backup server on the same connection (OPC UA address and certificate, Configuration API address
  and certificate). Mosaic fails over only when the primary cannot be reached, never on a changed certificate or a
  refused login; answers name the server that answered; a dead primary is skipped for a minute at a time. Setup checks
  test the backup (certificates, login, same channel count) and flag a backup that shares the primary's certificate.
### Fixed
- Kepware inventory: nameless entries in a Configuration API reply are skipped and tag groups are walked at most 8
  levels deep, so a malformed reply can no longer drive hundreds of requests.

## [1.6.214] - 2026-12-29
### Fixed
- OPC UA and Kepware connections recover straight after the server restarts. Found live: after a Kepware runtime
  restart the official OPC UA MCP server kept the old session in its own reconnect loop (13 attempts, about 7 minutes)
  and a Connect under the same name did not replace it, so reads failed with BadSecureChannelClosed until that loop
  gave up. Reopening now uses a new session name and disconnects the old one.

## [1.6.213] - 2026-12-29
### Added
- Agents: the builder offers `query_kepware` (on by default), `compute_oee` and `screen_fleet_tags`, and MCP
  connections (Kepware, OPC UA, Ignition, Litmus …) can be chosen as the agent's data-source scope.
### Fixed
- MCP connection logins: surrounding whitespace and line breaks are removed from usernames and passwords on save and
  in the setup checks (copied from a terminal, a password arrived with extra characters and Kepware refused it). The
  Kepware login check's advice now mentions a stray % or space at the end.

## [1.6.212] - 2026-12-29
### Added
- Kepware health and setup checks report an EXPIRED time-limited licence as an error, naming the stopped drivers.
  Live test: when the demo licence expired, Kepware stopped the drivers, tags read as unknown node ids and every
  device error flag stayed false, so only the event log showed it. Health now reads all event levels (it needs the
  "Starting … device driver" entries to tell whether the driver came back).

## [1.6.211] - 2026-12-29
### Changed
- Kepware inventory: one `content=serialize` request per channel, four channels at a time (falls back to walking the
  tree); concurrent requests for the same project share one read. A 50,000-tag project took 23 s and two parallel
  calls each re-read it.
- Kepware health: the per-device spot-check is one OPC UA request instead of one per device (61 devices took 55–86 s).
### Added
- OPC UA errors (OPC UA and Kepware connections) now say why reads fail when the MCP server only reports "not
  connected": the latest status code it logged (login rejected, certificate not trusted, connection failing).
### Fixed
- Kepware guidance named the Mosaic client certificate "urn:mosaic…"; Kepware shows it as "OPC UA MCP Server"
  (urn:mcp-kepware-…:UA:McpServer).

## [1.6.210] - 2026-12-29
### Fixed
- Kepware namespace: Kepware's NamespaceArray lists its server URI (which contains "KEPServerEX") before the tag
  namespace, so 1.6.209 picked ns=1 and every tag read failed. The exact "KEPServerEX" entry is now preferred and the
  index is confirmed by reading `_System._DateTime` before it is used; otherwise ns=2.
### Added
- Kepware health: a Modbus Float reading exactly 0.0 with Good quality is reported as a possible word-order
  mismatch (Kepware flushes the swapped value to 0, so the magnitude check alone missed it in the lab).

## [1.6.209] - 2026-12-29
### Added
- Kepware: stale values (Good but older than 3 × scan rate, at least 60 s, on Kepware's own clock) are flagged and
  left out of read statistics; Uncertain quality counted separately; source timestamps returned.
- Kepware: tag namespace index read from the server's NamespaceArray instead of assuming `ns=2`.
- Kepware: certificate expiry warnings (30 days) for the OPC UA and Configuration API certificates, in setup checks
  and health.
- Kepware: event-log times converted to UTC using the server's clock (`_System._DateTime` / `_DateTimeLocal`); the
  span of the log that was read is stated, with a warning when a busy log puts older faults out of reach.
- Kepware: bulk reads batched per device with a pause between batches (Kepware polls every tag that is read).
- Kepware: commissioning record download from the setup checks; Kepware pre-visit pack (/docs/kepware-previsit).
### Fixed
- `query_kepware` now applies data-access rules, like `query_mcp`.
- A tag or device missing from the cached project triggers one re-read of the project (renamed/added in Kepware).

## [1.6.208] - 2026-12-29
### Added
- `query_kepware` action `read`: current values of every tag matching a channel/device/pattern (up to 5,000), read
  by Mosaic in batches of 500, with counts by quality and min/max/mean computed in code and all rows in a data file.
  Live test: asking for 1,000 Modbus tags previously used up the turn after 300 tags.
### Fixed
- Kepware health: event-log communication errors for a device that is communicating now are reported as resolved;
  when device status cannot be read over OPC UA (e.g. Kepware does not yet trust Mosaic's certificate) the summary
  no longer reports "0 devices with errors".

## [1.6.207] - 2026-12-29
### Added
- PTC Kepware connector (Settings → MCP servers → PTC Kepware). Reads every machine onboarded in Kepware, whatever
  its protocol (Modbus, Siemens S7, Rockwell, Mitsubishi, BACnet ...), through two read-only Kepware interfaces:
  values over Kepware's OPC UA server (the pinned OPC Foundation MCP server, same session and policy as OPC UA) and
  the project over the Configuration API (HTTPS, GET only, admin paths refused, certificate pinned by SHA-256 and
  checked before the login is sent).
- `query_kepware` tool: `inventory` (channels, devices, tags with driver, address, data type and OPC UA node id;
  filtered and paged; 10,000+ tag projects), `health` (each device's `_System._Error` flag plus set-ups that give
  wrong values with Good quality: Modbus device in server mode, simulated devices, 32-bit word order, demo licence,
  anonymous OPC UA) and `events` (event log, repeats folded).
- Setup checks in the connection form (endpoint, security, anonymous login, both certificates, login, read-only
  user, inventory, configuration findings, event log) and the guide /docs/kepware.

## [1.6.206] - 2026-12-28
### Changed
- Report PDFs are no longer stored. A scheduled digest is generated, emailed to its recipients and discarded; Run now
  returns the PDF to the browser as a download. Mosaic keeps only the run record (`report_instances`: time, status,
  size, page count) and the delivery record (`report_deliveries`: recipient, outcome, mail server reply). Previously
  PDFs were written to `<cwd>/data/reports`, which is not on a persistent volume, so every deploy deleted them and left
  broken Open/Download links.
- Runs without a PDF show "PDF not kept" on the Digests page; the viewer explains where the PDF went.
- A boot data migration deletes PDFs written by earlier versions under `data/reports` and clears their paths.
  Other stored paths (e.g. chat RCA exports) are untouched.

## [1.6.205] - 2026-12-28
### Fixed
- Template reports read every page of a line's machine list. FactoryOS returns a line's machines four per page
  (`summaries.next`); the report engine read only the first page, so a line with more than four machines (GPP's
  Balancer Shaft has 10) was reported with four. Paging also now writes merged items back at nested paths
  (`summaries.results`), not only top-level ones.

## [1.6.204] - 2026-12-28
### Fixed
- Audit trail integrity check no longer reports a break when events are written at the same moment. Cause: events
  written concurrently (parallel MCP calls; the nightly verify and retention purge) read the same chain tip, so the
  chain forked; the checker walked events in timestamp order and treated the fork as a break (first on 12 Oct 2026).
  No event was altered or deleted: on 28 Dec all 22,558 production events matched their own checksum and linked to an
  existing event. Writes are now serialised through one queue, with the timestamp and the previous checksum taken in
  order. The checker follows each event's link instead of timestamp order and still fails on a modified event, an
  event deleted from the middle, a second chain start, or any fork after writes were serialised
  (`chain_serialised_since`). The 46 earlier same-moment branches are reported as historical in the Audit page.
- Retention purge no longer rewrites the oldest surviving event's prev_hash (which would have broken that event's
  checksum at the first purge, due Oct 2027). It records the removed link in `chain_anchors` instead.

## [1.6.203] - 2026-12-28
### Added
- Auditor role (read-only) for an independent auditor or assessor. An auditor sees the admin settings (users, audit
  trail, data sources, guardrails, retention, backups, usage, AI decision log, system health, policy documents) with a
  "Read-only auditor access" banner, and cannot change anything: middleware.ts refuses every write request
  (POST/PUT/PATCH/DELETE, API calls and server actions) from an auditor session, except sign-in, sign-out and changing
  their own password. Auditors do not chat or query source systems; the home page sends them to Settings. Remote
  support stays admin-only. Secrets stay masked (the read endpoints already mask them for non-admins). Admins set the
  role from Users (new role selector per user); Keycloak roles `auditor` / `mosaic-auditor` federate to it.
- A session ends when the user's auditor status changes, so the next sign-in carries the new role.
### Fixed
- Only known roles (admin, user, auditor) can be stored; user creation and role change accepted any string.
### Changed
- instrumentation.ts now loads its Node-only work from instrumentation-node.ts, so the edge build (needed for
  middleware) compiles.

## [1.6.202] - 2026-12-27
### Added
- Template reports detect an incomplete plant day: when a report is built before the plant day ends (the next day's
  first shift start, from the tenant's shift calendar and time zone), it carries an "Incomplete day" banner and the
  commentary is told to say so and not read falls in output as performance problems. Found when a manual 05:08 IST
  run described a day whose night shift ran until 07:00.
### Fixed
- The commentary heading no longer sits alone at the foot of the first page.

## [1.6.201] - 2026-12-27
### Added
- Template reports order shift periods by the tenant's shift calendar (start time within the plant's day, wrapping
  past midnight; a shift before a break that starts at the same time) instead of the API's key order. Echjay reads
  Shift 1, LUNCH 1, Shift 2, LUNCH 2 (Zoho's order); ASK's eleven periods read S1, Shift Change 1, Tea Break, Lunch,
  Tea Break 2, S2, Shift Change 2, Dinner, Tea Break 3, Tea Break 4, Shift End.
- Data mappings can follow pagination (`paginate: { next, items }`): the page link's query string is applied to the
  dataset's own path, since proxies rewrite the link's host and prefix (FactoryOS's links drop /api).
- FactoryOS v1 mapping: `shift_periods` dataset (/api/settings/shifts/).
### Fixed
- Chart axes repeated tick labels for small values (0.2, 0.2, 0.1, 0.1); tick precision now follows the step size.

## [1.6.200] - 2026-12-27
### Fixed
- Scheduled report emails were never sent on SQLite deployments. The SQLite layer auto-parses JSON-looking TEXT
  columns into objects, and the scheduler then ran JSON.parse(String(recipients)): String() of an array of objects
  is "[object Object]", the parse failed silently and every report had zero recipients, so the email step was
  skipped with no error. Postgres (which returns text) was unaffected. Same double-parse fixed in four other places
  that silently fell back to defaults on SQLite: API default headers in graph materialisation, the stale-catalogue
  marker on a 404, MCP tool-snapshot lookups, and the backend profile lookup for template reports.
- New lib/json-col (jsonCol): reads a JSON column the same way on both databases.

## [1.6.199] - 2026-12-27
### Added
- Report email delivery is recorded per recipient in report_deliveries (sent or failed, the relay's reply line and
  message id, or the error), so whether a scheduled report email left Mosaic is answerable from the database and the
  Reports page's delivery counts, which previously stayed at zero because nothing wrote that table. The relay's
  verdict is read from nodemailer's accepted/rejected lists; a rejected recipient now counts as a failure.
- A report email that throws no longer aborts the scheduler's report loop; it is recorded as failed.

## [1.6.198] - 2026-12-27
### Fixed
- Emails (scheduled reports, alerts, welcome emails) were never delivered through Google's SMTP relay. Inside Docker,
  Mosaic greeted the relay with the container's hostname (a bare id like "d4d239faca48"), which smtp-relay.gmail.com
  refuses with "421 4.7.0 Try again later, closing connection. (EHLO)". Mosaic now greets with a real domain name:
  SMTP_EHLO_NAME if set, else the host of the app's public URL, else the sender address's domain.
- A failed scheduled-report email is now logged (it was only returned in the scheduler's response, which nobody
  reads), and a successful one is logged too.

## [1.6.197] - 2026-12-27
### Fixed
- AI text in reports could come back empty: newer default models (e.g. claude-sonnet-5-6) think adaptively before
  answering, and the small output budgets (600 tokens for report narratives, 900 for template commentary) could be
  spent entirely on thinking (stop_reason max_tokens, no text block). Budgets are now 4,000 and 8,000 tokens, and
  report narratives read every text block instead of only the first.
- The commentary number check no longer flags day numbers in dates written in words ("26 December",
  "December 26, 2026").

## [1.6.196] - 2026-12-27
### Fixed
- Template reports: the AI commentary was dropped when the model's reply did not start with a text block (extended
  thinking puts a thinking block first). Every text block is now read, and an empty reply shows a visible note
  instead of a silently missing section.
- Template report PDFs no longer leave the first page empty: a template section is no longer wrapped in a block that
  forbids page breaks, and each line's charts sit in rows of at most two, which Chromium can break between pages.
### Changed
- Template report order: commentary first (an executive summary on page 1), then one page per line, then the
  downtime reconciliation.

## [1.6.195] - 2026-12-27
### Added
- Template reports (lib/report-engine). A report can now be one `template` section: a report template written in
  business terms (lib/report-templates/*.json: lines, machines, shift periods, stop reasons) plus the backend's data
  mapping (lib/backend-profiles/<profile>.mapping.json: endpoints, response walk and field positions, as data). The
  template repeats over whatever lines and machines the tenant has on the day, so one template serves every tenant
  of a backend; a new backend version (e.g. FactoryOS v2) is a new mapping file, with no code change.
  - First template: Daily Performance Summary (per line: output vs previous day, machine-wise production by shift,
    downtime by reason and machine, 24-hour split of cycle / downtime / setup time).
  - First mapping: FactoryOS v1 (get-daily-summary, runtime-report, downtime-report).
  - Named options per report. `downtime_rule`: `all` (default) or `legacy_last_per_period`, which reproduces the
    legacy FactoryOS/Zoho downtime chart (it keeps only the last stop reason per machine per shift). With the legacy
    rule a reconciliation table shows, per line, the 24-hour-split downtime, all stop reasons, what the chart shows,
    and the largest omissions.
  - AI commentary grounded in a FACTS object computed from the report's own data; every number in the commentary
    is checked against it and any it cannot trace is listed beneath it.
  - Server-side SVG bar charts (stacked or grouped, horizontal or vertical, segment and total labels); no client
    charting library or network access, so PDFs render air-gapped.
  - Golden check on a live tenant (22 Dec 2026 report): 138 of 139 printed values identical to the existing PDF; the
    one difference is a stop relabelled after the existing report's 08:45 snapshot.
- callServiceApi: service-level API calls (paths relative to the service base URL) through the same client as
  call_api, including the refusal of GETs that write.

## [1.6.194] - 2026-12-27
### Fixed
- API catalogues were missing most of a backend's endpoints. On FactoryOS, the stored catalogue had 138 operations
  while the server has 429 routes. Four causes, all fixed:
  - Discovery stopped at the first source found: a partial OpenAPI spec meant the server's route map was never read.
    Spec and route map are now merged (same path from both counts once; the spec's typed parameters win).
  - The Django route map was read wrongly. Each route is one list item holding one piece per nesting level
    ("reporting/" + "runtime-report/<slug1>/date/<slug2>/"), as `<code>` blocks or bare lines depending on the
    Django version; pieces were read on their own, losing the include prefixes. Mosaic also now finds where Django
    is mounted (the site root often serves a web app, with Django proxied at /api) and opens each include's own
    page, since Django lists one include level per page (capped at 120 pages; FactoryOS needs 28, about 7 s).
  - Routes with path parameters (per-asset, per-date reports) were dropped. They are now kept as templates such as
    /api/reporting/runtime-report/{slug1}/date/{slug2} with typed parameters; list_operations shows them.
  - Catalogues were per tenant and built lazily, so 21 of 24 FactoryOS tenants had none. One catalogue is now
    shared by every service on the same backend (same base URL).
- A 404 on a GET marks the catalogue stale (at most once an hour), so the next list_operations re-reads the backend.
  Each refresh records how many routes were added or removed.
### Added
- Backend profiles (lib/backend-profiles/*.json): per-backend knowledge kept as data, not code. A profile says how to
  recognise a backend from its routes and which GETs write. First profile: FactoryOS v1, whose
  /api/monitoring/daily-utilization-summary/{asset_id} recomputes and stores summary tables on a GET.
- GETs that write are refused in the API client itself (chat, reports and agents alike): the profiles' block lists,
  plus any path whose own words name a write action (update, delete, upload, assign, sync…). Such routes are also
  left out of the catalogue.
- Discovery reports coverage (from the spec, from the route map, with parameters, writes left out) and the
  recognised backend; shown in the API builder's discovery note.

## [1.6.193] - 2026-12-26
### Changed
- Charts and pictures in attached PDFs are cropped from their pages where the rest of the page is text (already
  sent as text), instead of rendering whole pages: a text page with one chart costs ~200–400 vision tokens instead
  of ~1,560. Scans and pages mostly covered by charts are still rendered whole. Vector charts are cropped with their
  axes, labels and legend. New stats-sidecar endpoint /render_visuals; an older sidecar falls back to whole pages.
  read_attachment crops too, with whole_pages: true for full pages.
- Every rendered image is at most 1568 px on its long side (Claude resizes larger images anyway; A3 pages were sent
  at 1820 px).
### Fixed
- A page with a modest chart (e.g. 300×165 pt on A4, ~10% of the page) could be missed: the image-coverage
  threshold for sending a page to vision is now 4% (logos and icons are 0.3–2%).
- Limits made portable across every route Mosaic runs Claude on (Claude API, Bedrock, Vertex, Foundry): at most 20
  images per request (rendered figures share the allowance with attached pictures), and the per-image cap is 5 MB
  base64-encoded (3.75 MB decoded), the Bedrock / Vertex limit.

## [1.6.192] - 2026-12-26
### Fixed
- Charts, pictures and scans in attached documents now reach the model. A PDF attached in chat used to go
  through text extraction only, so a dashboard export (the numbers all in chart images) arrived as titles and
  headline figures, and the model said it could not see the charts. The visual reader (page rendering + vision)
  existed only for files in a connected local folder.
  - PDF: each page is profiled (stats sidecar /pdf_profile: text, image coverage, filled vector shapes). Pages
    with charts, images or scans are rendered (110 dpi) and sent as images with the text. Up to
    CHAT_ATTACHMENT_PAGE_IMAGES (default 10) per message; pages left out are named.
  - Word / PowerPoint / Excel: chart data stored in the file is read exactly (title, categories, series values)
    and embedded pictures (screenshots, photos, pasted charts) are sent to vision, largest first.
- Follow-up questions about an attached file: the file only reached the turn it was attached to. Attached files
  (pictures too) are now kept with the conversation; later turns list them, and the new read_attachment tool
  opens one again as text, page images, or both. They are deleted with the conversation.

## [1.6.191] - 2026-12-24
### Fixed
- Litmus reports failures (DataHub login refused, Litmus Edge unreachable) as ordinary replies with
  `success: false`. They are now treated as tool errors, so the error path and the repeated-failure stop apply
  instead of the failure being handed to the model as data.

## [1.6.190] - 2026-12-24
### Fixed
- Litmus history replies that hit their record limit are now marked INCOMPLETE, with the span they actually
  cover. The official server never says so itself, and its tools keep different ends of the window:
  query_tag_data (max 500) keeps the newest records, get_historical_data_from_influxdb and
  get_device_historical_data keep the oldest, so the most recent data silently goes missing. Seen live: a
  2-hour read returned exactly 10,000 of ~18,000 rows (the first 67 minutes) with nothing marking it.
- get_device_historical_data matches device names loosely; a reply for a name that is not a device is now
  flagged so it is never presented as that device's data.

## [1.6.189] - 2026-12-24
### Fixed
- Litmus: tools the official server runs through its `litmus-cli` (Go) helper, such as tag status, came back
  with a `tls_warning` and were (correctly) refused. The server starts that helper with a clean environment, so
  the trust file set through SSL_CERT_FILE never reached it; it used the system store, failed on the edge
  certificate and was retried unverified. The sidecar's trust volume is now also mounted read-only as
  /etc/ssl/certs, so the helper verifies against exactly the confirmed certificate. Existing Litmus connections
  pick this up on Edit → Update & restart.
- Litmus: Litmus Edge's live-topic server (NATS, 4222) requires a login. Without a NATS token the four live-value
  tools only waited out a 30-second timeout each; they are now hidden and refused, and current values are taken
  as the latest stored point from DataHub (with its timestamp).

## [1.6.188] - 2026-12-24
### Changed
- Litmus setup wizard: the read-only check now reads the permission scopes Litmus Edge lists in the client's
  access token and passes only if all are View (plus auth:AcceptEula / auth:ChangePassword, which every Viewer
  holds). No change request is sent to Litmus Edge. Verified on 4.4.3, where the previous probe could not
  decide: Litmus looks a device up before it checks permissions, so stopping a non-existent device returns
  "not found" for any client. The probe remains as a fallback for tokens without scopes.

## [1.6.187] - 2026-12-24
### Fixed
- Litmus setup wizard: the read-only check sent a device ID that was not a UUID, so Litmus Edge rejected it on
  input validation and the check wrongly reported the client as able to change Litmus Edge. It now sends a
  random, non-existent device UUID; an answer with no permission decision (validation, not found) is shown as
  Check instead of Fix, and the remaining checks run.

## [1.6.186] - 2026-12-24
### Added
- Managed **Litmus Edge** connector on Litmus Automation's official MCP server (pinned image). Read-only:
  26 read tools pre-approved, every tool that changes Litmus Edge blocked; credentials stored encrypted and
  added per request as headers, never written into the container. The server runs without its web UI, with a
  read-only file system and all capabilities dropped.
- TLS to Litmus Edge is verified against the certificate the administrator confirmed (fingerprint pin, re-checked
  every 10 minutes); the sidecar trusts only that certificate. Any reply where the MCP server fell back to an
  unverified connection (`tls_warning`) is refused. An IP the certificate does not cover can be mapped to the
  certificate's own name.
- Litmus setup wizard with live checks run from the Mosaic server (address, ports 443/8086/4222, certificate,
  API client read-only probe, version, DataHub read and write probe, live topics, stored history per device),
  each with the exact fix, and a downloadable commissioning report with no credentials in it.
- Guides: Connect Litmus Edge, Litmus pre-visit pack (site questionnaire, admin to-do, preflight); and
  tools/litmus-preflight.sh (no credentials needed).
- The MCP manager can place a trust file in a sidecar's data volume and add host-name mappings.

## [1.6.185] - 2026-12-23
### Fixed
- OPC UA raw history could come back silently short on historians that cap values per call. Tested against
  the OPC Foundation's Historical Access reference server: the server issues continuation points correctly,
  but the official MCP server's HistoryRead tool drops them from its reply. Each HistoryRead window is now
  checked with one history_read_raw call after the last value read, for the densest tag (per-tag caps) and the
  last tag with data (per-reply caps); if more data exists the window is split and re-read. Costs at most two
  small calls per day window.

## [1.6.184] - 2026-12-23
### Fixed
- OPC UA fleet screens never completed when some machines had no history: the server answers an empty node
  with a status code (BadNoData, or BadHistoryOperationInvalid on some servers), which was treated as a failed
  read and retried forever. Such nodes now count as "no data" (BadHistoryOperationInvalid only when a raw read
  confirms the node is empty). Seen on a 1,000-machine test: 997 screened, 3 stuck as "remaining".
- Editing a managed connection without a label no longer resets its label to the catalog name.
### Docs
- Connect OPC UA: sizing note for large fleets (one tag per aggregated call; raise the connection limit).

## [1.6.183] - 2026-12-23
### Fixed
- OPC UA: a rejected login looked like an untrusted certificate. The official MCP server retries a failed
  connect silently, so Mosaic only saw a timeout and guessed. Mosaic now asks the MCP manager for the OPC UA
  status codes the sidecar logged during that attempt (code names only, never log text, managed containers only)
  and names the cause: login rejected / anonymous not allowed, client certificate not trusted, security mode
  refused, or server unreachable.

## [1.6.182] - 2026-12-23
### Fixed
- OPC UA raw history: follow-up questions on the same machine and period (by shift, by hour, Pareto) re-read
  the whole month and hit the connection's 60 calls/minute cap. Day windows are now cached (15 min for past
  days, 1 min for today) and chunked reads wait for the rate cap instead of failing.
- OPC UA: integer arguments above the server's declared maximum (history_read_raw maxResults > 500) are clamped
  to it instead of being rejected by the server.
- Managed OPC UA sidecar memory 384 → 512 MB (it reached ~355 MB after a month of raw history for 3 machines).

## [1.6.181] - 2026-12-23
### Fixed
- Raw history from the official OPC UA MCP server (OEE, downtime, quality screens): the reply shape
  `{results:[{nodeId, dataValues}]}` was not parsed, giving empty series. HistoryRead is now read a day at a
  time with all of a machine's tags in one call; a continuation point in the reply (the server capped the call,
  which this tool cannot follow) splits the window instead of returning a short series.

## [1.6.180] - 2026-12-23
### Changed
- OPC UA fleet screens accept a leading wildcard ("**/SpindleTemp"): every plant folder under Objects is crawled,
  skipping the standard Server/Aliases/Locations/DeviceSet folders.
- OPC UA guidance for the AI: check history support with the Historizing attribute or the "HA Configuration" child
  rather than probing with raw reads; history_read_raw takes at most 500 values per call (page with history_next);
  use screen_fleet_tags for one tag across many machines. All three were seen in the first live run.

## [1.6.179] - 2026-12-23
### Fixed
- Managed OPC UA connector crashed at start ("Access to the path '/data/.local' is denied"): the official image runs
  as uid 1654 and the new data volume was root-owned. The volume is now mounted on /home/app, which the image's user
  owns, so Docker seeds it with that ownership. "Read server certificate" lists each login type once.

## [1.6.178] - 2026-12-23
### Added
- Managed OPC UA connector on the OPC Foundation's official OPC UA MCP server (pinned by digest): Settings → MCP
  servers → Add managed server → OPC UA. Read-only preset (browse, live values, history reads; writes, methods,
  subscriptions and configuration blocked). Mosaic opens the OPC UA session itself, so the login never reaches the
  AI or the container. The server certificate is pinned by thumbprint ("Read server certificate" → "Use this
  certificate"); a changed certificate stops the connection. The client certificate persists in a per-connector
  volume. Fleet screens work over Browse/BrowseAll and history_read_processed. Guide: Docs → Connect OPC UA.

## [1.6.151] - 2026-12-20
### Fixed
- The "summarise what you found" fallback of research, Diagnose and Agents sub-agents sent the conversation (which
  holds tool calls) without the tool definitions, which the API rejects — so the fallback ended as "(summary
  unavailable)". It now sends the tools with tool choice "none". Seen live right after 1.6.150 routed cut-off
  replies to this step; test fakes now enforce the API rule.

## [1.6.150] - 2026-12-20
### Fixed — research sub-agents no longer lose their findings when a reply is cut off
- A Deep Research sub-agent whose reply hit its output limit (typically mid-way through a long `run_code` call over a
  big series) was treated as finished with no text, so its whole investigation was recorded as "(no findings)". Live,
  on an Ignition breakdown RCA, the temperature/vibration-drift sub-task lost the key warning sign this way twice.
  A cut-off or empty reply now goes to the "summarise what you found" step, which still has every tool result.
- Same fix for Diagnose hypothesis sub-agents (was an empty "inconclusive") and for Agents fleet sub-agents, which
  also gain a summarise step when their tool budget runs out (their "finding" was the last line of narration).
- Sub-agent reply limit raised from 2,000 to 4,000 tokens.

## [1.6.149] - 2026-12-20
### Fixed — tested against a real Ignition 8.3.11 gateway (30 days, 8.9M points, 1-second tags)
- **Machines behind MCP servers now take part in catalog routing.** The asset maps saved on an MCP connection
  (Ignition, OPC UA, Litmus …) are added to the entity catalog. A machine name that also exists in an API tenant
  ("VMC-89" in FactoryOS and in Ignition) is now treated as ambiguous and the user is asked which one is meant; a name
  only in the historian is pinned to it (query_mcp / compute_oee). Before, the catalog knew only the API copy and
  sent historian questions (downtime Pareto, peak vibration) to the wrong system.
- **MCP calls wait for a free slot instead of failing.** Three parallel `compute_oee` runs on one historian, each paging
  several 30-day tags, exceeded the connection's concurrency (2) and the third failed after 10 s. Calls now queue up
  to 60 s for a concurrency slot; the per-minute rate cap still refuses quickly.

### Added
- `tools/ignition-connector/`: a read-only Ignition connector (WebDev project + MCP server, Node built-ins only),
  HTTPS-only, token-checked, GET-only, with paged raw history (exact continuation) and server-side aggregates.
  It guards against measured Ignition limits: one unbounded raw query of 3 × 30 days of 1 s data ran the gateway out
  of heap (OutOfMemoryError, gateway restart); time-weighted `Average` returns 0.0 for every bucket on very large
  windows (detected, falls back to SimpleAverage with a warning) and is wrong in a trailing partial bucket.

## [1.6.148] - 2026-12-19
### Security — MCP guardrails hardened against the real Litmus Edge MCP server (62 tools)
- **Argument-level checks.** A read tool can carry an argument that changes the system (Litmus
  `get_mcp_server_info` + `upgrade_cli` upgrades the CLI binary). Calls that set such an argument (upgrade, install,
  apply, delete, reset, restart, flash, force, …) now need a person's approval and are blocked in read-only mode.
  The tool stays usable as a read otherwise, and these calls are never auto-retried.
- **Approval flags set by the model are not approval.** `litmus_sdk_write` takes `user_approved`; any call
  setting an approval-style argument (declared or not) goes to Mosaic's own approval flow.
- **Running containers, shells, scripts or commands on the edge is hard-blocked** like an OT write, with no admin
  override (`run_docker_container_on_litmusedge`).
- All 62 Litmus tools are classified with none unknown, covered by a fixture test. The 124 live ThingsBoard tools are unchanged.

## [1.6.147] - 2026-12-19
### Fixed — silent truncation inside the InfluxDB parsers
- InfluxQL: a `GROUP BY` returns one series per group, but only the first series was read, so "average temp per
  machine" came back as one machine's numbers with no machine column. Every series (and every statement) is now
  returned, with its tags as columns.
- Flux (v2) annotated CSV: later tables' header lines were read as data, mislabelling every table after the first.

## [1.6.146] - 2026-12-19
### Fixed
- Database object lists covered only SQL tables. MongoDB **collections** (with their keys) and InfluxDB
  **measurements** (tags + fields) were never shown, so the model guessed collection names ("events", "alarms" for a
  collection called machine_events) and missed fields (temp, vib). Chat (unpinned databases) and the
  research/agent directory now list every object type from the schema cache.

## [1.6.145] - 2026-12-19
### Fixed — found by live Deep Research on the demo databases
- **Research plans were silently cut.** Planner budgets (1,200–1,400 tokens) cut detailed plans mid-JSON. The
  parse then failed and the run collapsed to one catch-all sub-agent. Budgets are now 4,000, complete sub-tasks
  are salvaged from a cut plan, and briefs/fallbacks keep the user's words whole. A 400-character cut had
  dropped the last deliverable of a 424-character question. Applies to Deep Research, Diagnose and agents.
- **MSSQL used the driver's global pool and closed it after every query**, so parallel queries (sub-agents,
  parallel tool calls) tore it down under each other: connect timeouts that "worked on retry". MSSQL and MongoDB
  now keep one pool/client per connection (reconnect on failure, evicted when idle). Schema introspection no
  longer touches the global pool.
- Source directory lists schema-qualified table names for every database (e.g. `plant.downtime_events`), so
  sub-agents don't fail on "relation does not exist".

## [1.6.144] - 2026-12-19
### Fixed — no source can silently hand the model part of the data
- **One completeness contract for every data tool, in every loop** (lib/completeness.ts, applied in runTool):
  row caps, record caps, unread pages, list totals, cut sheets and cut stdout all become one
  `incomplete_result` field, placed first, with how to get the rest.
- **PRISM / ThingsBoard:** telemetry_history returned only the first 1,000 points per key (≈16 h of a month of
  1-minute data) with no flag. It now pages the whole window (up to 100k points per key). Device, asset,
  customer, alarm and dashboard lists followed only page 0 (100 items); they now follow every page (≤2,000).
- **Files:** CSV reported the cut count as the file's row count; CSV and JSON now report the true size and flag
  cuts. Model calls read whole files (≤100k rows). The file server's "Max rows per file" is still the ceiling and
  the result says so; the default for new servers is 100,000 (existing servers keep their setting).
- **Databases:** every engine is capped and flagged the same way. Elasticsearch returned 100 hits with no flag,
  InfluxDB / ES|QL had no cap, MongoDB had no flag, and ClickHouse errored past 200 rows. New `to_file` pulls up to
  100,000 rows into a data file.
- **APIs (call_api):** pagination follows next links, cursors, offset/total and has_more (the dashboard paginator),
  up to 50 pages / 10,000 records. It stops and flags an API that returns the same page again. Fetched records
  are no longer thrown away past 200.
### Added — the full data is kept and analysed whole
- Model-facing loops (`runToolForModel`) save any large result whole as a data file and show a preview, plus
  per-key stats for time series. Dashboards, reports and onboarding keep real rows (`runTool`).
- `combine_sources` tables can be `{data_file_id}` (≤250k rows per table). `run_statistical_analysis` reads
  tabular files by column. Data-access rules run before anything is saved.
### Fixed — every loop sees every source
- Deep Research, Deep Diagnose and agents (fleet **and** single mode) get the same source directory as chat:
  databases (schema for scoped ones), API catalog, PRISM, file servers and MCP, plus the completeness rule.
  Chat gets the rule too.
- A pinned source scope now also bounds `query_mcp` / `compute_oee`.

## [1.6.143] - 2026-12-19
### Added
- `run_statistical_analysis` takes `data_file_id` (+ optional from/to) and reads a saved MCP result in full
  (Good-quality samples only): capability, control charts, trends over machine-tag history with no values
  passing through the model. Available to Deep Research / Diagnose sub-agents, which have no run_code. Weekly
  Cpk of a month of gauge data matches the ground truth exactly.
- MCP results that carry a data file now say both routes (run_statistical_analysis or run_code).

## [1.6.142] - 2026-12-19
### Fixed — Deep Research and Deep Diagnose could not see MCP data
- Research sub-agents had query_mcp but no list of MCP servers, tools or arguments, and no compute_oee.
  On a monthly plant review the only sub-agent guessed tool names, was routed by the catalog to an
  unrelated API, and reported "no data" — the chat model then had to redo the work itself.
- One shared MCP prompt section (lib/mcp-prompt.ts) — servers, approved tools with exact argument
  names, and the machines compute_oee knows — now goes to chat, the research planner and sub-agents,
  agents and Deep Diagnose hypothesis agents. compute_oee is in the research/agent read-only toolset.
### Ops
- The box deploy script now also pulls and restarts the code sandbox (it had been on a 14 Oct image).

## [1.6.141] - 2026-12-19
### Fixed — calculations over MCP data
- MCP results over 3k chars come back whole **and** as a data file (`data_file_id`) that run_code loads via
  `input_file_ids`. In testing the model retyped 1,172 gauge readings into code by hand to compute Cpk —
  correct this time, but one slip would silently change the answer.
- The MCP section of the prompt now shows each tool's exact argument names (required marked) and says the
  tools are reached through query_mcp — the model was guessing names ("search", "processing_interval_ms")
  and calling server tools directly.
- Sandbox: BLAS/OpenMP pinned to one thread; numpy runs were dying with "pthread_create failed" under the
  per-user process limit.

## [1.6.140] - 2026-12-19
### Added — trend and reliability questions in one deterministic call
- `compute_oee` takes `group_by` ("day" | "week" | "shift", plant-local shifts and UTC offset): it reads the
  history once and returns every group, per-shift totals and the overall total. "Daily OEE for the month"
  and "which shift is worst" no longer need 30–90 calls or the model re-deriving OEE with run_code.
- Downtime events per reason, MTBF/MTTR (with `failure_reasons` so changeovers aren't counted as
  breakdowns) and kWh per good part from an energy-meter tag (`tags.energy`).
### Fixed — truncation
- One shared tool-result cap for chat, Deep Research sub-agents and agents (lib/tool-result-cap.ts).
  Research sub-agents cut results at 24k with only "…[truncated]", and agents cut at 12k with no note at all;
  every cut is now marked PARTIAL, with how to get the full set.
- `query_mcp` and `compute_oee` had no budget, so they fell to the 12k default — MCP results between 12k
  and the gateway's 40k spill limit were sliced. They are now 44k and 60k.
- Parallel calls of the same tool showed each other's results in the tool panel; results are now paired by
  tool-use id.
- Data-quality check no longer warns "no state change for 9 h" on a clean run; it now flags a stale state
  tag only when the part counter disagrees with the state.
- Pareto cards can show their unit (downtime minutes, events) instead of always "defects".

## [1.6.139] - 2026-12-19
### Fixed — large and partial MCP results
- **Partial results flagged at the top.** When an MCP server says its answer is only part of the range
  (opcua-mcp-server `completeness`, InfluxDB `metadata.truncated`, `has_more`/`next_cursor`), the result now carries
  `incomplete_result` with an "INCOMPLETE — do not compute totals from this" warning and the arguments to continue.
- **OEE follows continuations.** `compute_oee` pages through capped history (e.g. 5,000 values per call) and SQL
  historians with row caps; a month of 1-minute data (9 pages per tag) matches the ground truth exactly.
- Zone-less timestamps from historians are treated as UTC; `rows`/`records` result shapes recognised.
- Skipped Bad/Uncertain samples are listed in the OEE data-quality notes.
### Added
- `compute_oee` for SQL historians (InfluxDB 3, TimescaleDB …) via an approved read-only query tool and an
  admin-defined, validated SELECT template.
### Changed — MCP tool classification (from real InfluxDB / OPC UA tool lists)
- Data writes in an IT context (database, table, protocol, file) are "changes data", not "controls the process".
- Query tools described as read-only are reads; reads that can return credentials/tokens are not pre-approved.
### Tests
- Testbed: 30-day, 3-machine scenario (month-sim.mjs) with planted drift, shift effect, planned stops, counter reset
  and tag outage, served through the npm opcua-mcp-server (5,000-value cap, aggregates); InfluxDB 3 official MCP server.

## [1.6.138] - unreleased (review build)
### Added — MCP gateway: guardrails for industrial MCP servers
- Every MCP call and tool listing goes through `lib/mcp-gateway.ts`.
- **Tool access, deny by default.** Settings → Data sources → MCP servers → *Tool access*: each tool is classified
  (reads / changes data / controls the process / unclear) and set to Allow, Needs approval or Block. New connections
  can call nothing until reviewed; connections that existed before this version keep their read tools.
- **Process control is never callable.** Writing tags/nodes/setpoints/registers, PLC programs, method calls and
  start/stop commands are always blocked, even if a server claims the tool is read-only or an admin tries to allow it.
  Blocked tools are hidden from the model.
- **Writes need a person.** "Needs approval" tools are recorded as pending actions and never run from chat.
- **Tool drift.** A server that adds or changes tools has those tools blocked until an admin reviews them (audited).
- **Kill switch + read-only.** "Pause all MCP connections"; global read-only now blocks MCP writes.
- **Audit.** Every call (allowed or blocked) is logged with redacted arguments, size and timing
  (`MCP_CALL`, `MCP_BLOCKED`, `MCP_TOOLS_DRIFT`, `MCP_POLICY_UPDATE`).
- **Rate and concurrency limits** per connection (defaults 60/min, 2 at once) so Mosaic can't flood a historian.
- Tool names/descriptions are sanitised before they reach the prompt (injection text neutralised, length capped).
### Changed — MCP client
- Transport code moved to `lib/mcp-client.ts`. Sessions reused per connection (one handshake for concurrent first
  calls); per-connection timeout (default 60 s); responses up to 16 MB; protocol version negotiated and recorded.
- Tool errors (`isError`) surface as errors; `structuredContent` preferred; all text blocks kept.
- Results too large for the model are saved in full as a file for `run_code`, with a small preview (arrays cut at every
  depth) and an instruction not to compute from the preview. Reads retried once on a dropped session; writes never.
### Added — NCR and 8D drafting (`draft_quality_report`)
- Inspection → NCR → 8D as Word documents. Out-of-spec counts, rate and recurrence (earlier NCRs, 12 months) are
  computed in code; mismatched counts from the model are flagged. 8D checks every cause has evidence, every D5 action
  addresses a D4 cause, containment exists, an escape cause is named; D6/D8 are left for the engineer.
- Drafts stored in `quality_reports`; an Approve / Reject card in chat stamps the approver and re-issues the document.
  Nothing is sent to customers or suppliers.
### Added — OEE from raw tags, write approvals, OAuth
- **`compute_oee`**: OEE (A × P × Q), run/down/idle minutes and downtime Pareto for one machine from raw MCP tag
  history, computed in code (`lib/oee.ts`): state step-functions, counter deltas with reset handling, Bad/Uncertain
  samples excluded and reported, unmapped states and >100 % performance flagged. History tool and argument names
  are detected from the server's schema. Per-connection **machine tag maps** (Settings → MCP servers → Machine tags).
- **Approve and run** for MCP tools set to "Needs approval": the exact call is recorded (arguments encrypted); an
  administrator approves from a chat card or Guardrails; it runs once, with every guardrail re-checked; 30-minute
  expiry; non-admins see "waiting for an administrator".
- **OAuth 2.0 client credentials** for MCP connections (Cognite, Siemens, Azure-hosted servers): secret stored
  encrypted, tokens renewed a minute before expiry or on 401, identity-provider error bodies never echoed.
### Tests
- MCP: 18 gateway tests (fake servers over HTTP/SSE, approvals, OAuth with a fake identity provider), 16 policy tests,
  OPC UA simulator chains through a self-written bridge AND the third-party npm `opcua-mcp-server` (default and
  write-enabled profiles). OEE engine: 5 unit tests + simulator check — OEE, A/P/Q, parts, scrap and downtime Pareto
  match the simulator's ground truth exactly for both machines, via both servers. NCR/8D: 9 tests with known answers.
  Postgres: new tables, gateway, approvals, quality reports and chat search verified on PostgreSQL 16.
  Full suite 878 passed.

## [1.6.137] - 2026-12-17
### Changed
- Empty-chat hero illustration: removed the filled grey band behind the trend lines; the dashed limit lines remain,
  so the illustration sits directly on the page background (light and dark).

## [1.6.136] - 2026-12-17
### Changed — chats are kept forever by default
- Chat retention (`conversations`, `messages`) now defaults to **0 days = keep forever** (was 90 days, counted from
  when a chat was *created*, so even active chats and folder chats were purged). Admins can still set a limit in
  Settings → Data retention.
- One-time migration (`app_flags.retention_chats_forever_v1`): installs still on the old 90-day default move to
  keep-forever; any other value an admin chose is left untouched. Other datasets (usage, egress, RCA, query
  history, rule runs) keep their existing defaults.
- Data-retention API falls back to per-dataset defaults (`defaultRetentionDays`) instead of a flat 90.

## [1.6.135] - 2026-12-17
### Added — All chats page, built for ~10,000 chats per user
- **`/chats`:** full-text search over titles *and* message text (ranked, with highlighted snippets), filters
  (folder incl. "Not in a folder", date range, Has charts, Deep Research), sort (Best match / Recent / Oldest /
  A–Z), infinite scroll in keyset pages of 50, and bulk **Move / Export (Markdown) / Delete** with an in-page
  confirm. Rows open the chat via `/?conv=<id>` deep link. Phone layout: cards + one scrolling filter row.
- **Index:** SQLite FTS5 table `chat_fts` kept in sync by triggers (messages + titles); Postgres uses GIN
  `to_tsvector` indexes. New per-chat stats columns (message_count, has_chart, has_research, last_message_at)
  and `(user_id, folder_id, updated_at)` index. One-time backfill (`app_flags.chat_index_backfill_v1`).
  Search hits are filtered by user and filters *before* the hit cap, so other users' data can't starve results.
- **APIs:** `GET /api/chats` (search/browse/filter/sort/cursor), `POST /api/chats/bulk` (move|delete|export,
  ≤1000 ids, ownership-scoped). Deletes (single and bulk) now remove the chat's generated files and are
  audited (`CHAT_DELETE`, `CHAT_BULK_MOVE`, `CHAT_EXPORT`). `/api/folders` returns per-folder counts.
- **Sidebar:** shows the 30 most recent unfiled chats; folders load lazily (20, then "View all N →");
  "All chats →" and "See all results" link to the new page.
- Dark mode: native selects/date pickers/scrollbars now follow the theme (`color-scheme`).
- Load test (10k chats / 200k messages, local SQLite): browse pages 0–5 ms, typical search 10–75 ms
  (worst case single-letter prefix ~300 ms), bulk move 1,000 in 26 ms, delete 1,000 in 240 ms,
  export 500 (2 MB) in 54 ms; index backfill of 200k messages 1.1 s.

## [1.6.134] - 2026-12-17
### Changed — tidier left menu
- **Nav:** Chats, Agents and Dashboards are always shown; Digests, Query Builder, Rules and Assets sit behind a
  "More / Less" toggle (remembered per browser). It opens by itself on those pages so the active item is never
  hidden; the collapsed icon rail still shows every icon. Same behaviour on the chat page and all other pages
  (new `components/NavMore.tsx`).
- **Chat list toolbar:** search, sort and new folder now share one row (was three): a search box plus two icon
  buttons — sort (menu: Recent / Oldest / A–Z with a check; highlighted when not Recent) and new folder.
  36px touch targets on phones.
- Verified in WebKit: desktop light + dark, iPhone 13.

## [1.6.133] - 2026-12-17
### Fixed — chat rows needed several taps on phones
Three compounding causes in the sidebar/drawer:
- **Tiny nested scroll box:** on phones the chat list was its own scroll area squeezed under the nav (≈1 row tall),
  so most taps on a row were read as scroll gestures. The whole drawer now scrolls as one; the list is a plain block.
- **Hover-gated taps (iOS):** `.conv-row:hover` revealed the row buttons, so iOS spent the first tap on "hover".
  The reveal now applies only to devices that really hover (`@media (hover: hover) and (pointer: fine)`); rows get
  `touch-action: manipulation`.
- **Invisible but tappable buttons:** Rename/Move/Delete (and folder rename/delete) sat at opacity 0 on the right of
  each row and caught taps. On phones they're replaced by one visible ⋯ that opens Rename · Delete · Move to.
- Verified in WebKit (iPhone 13 profile, touch taps): 4/4 single taps opened the chat (filed and unfiled rows, top
  and deep in the list); ⋯ opens the actions menu.

## [1.6.132] - 2026-12-17
### Fixed — charts disappeared from older chats
- Charts and files produced by run_code (e.g. "VVDN_Downtime_Chart_Month.png") were saved with a 7-day expiry, and
  `/api/files/<id>` refused them once expired — so every older chat lost its charts, although the bytes were still
  on disk. A file saved into a chat now lives as long as that chat (new files: no expiry; existing files: expiry
  ignored while their chat exists), so the October charts come back with no data restore.
- Deleting a chat now deletes its files (disk + rows); the prune sweep removes files whose chat is gone and
  chat-less files past their expiry.

## [1.6.131] - 2026-12-17
### Changed — every chat reachable from the sidebar
- `GET /api/conversations` is paged instead of capped: first load returns every chat filed in a folder plus the
  newest 50 unfiled chats and a `next_cursor` (keyset on `updated_at, id`, stable under inserts);
  `?cursor=` returns the next 50; `?q=` searches ALL the user's chats by title **and message text** (LIKE wildcards
  escaped, 100 results).
- Sidebar: infinite scroll (loads the next page as the end of the list comes into view) with a "Load older chats"
  fallback button; search queries the server (debounced 250ms) and merges hits, so old chats are findable even when
  not loaded; "Oldest" and "A–Z" sorts page through the full list so the order is correct.
- Verified locally in WebKit with 130 chats: 52 on first load (incl. 2 filed), all 130 via 2 further pages, scroll
  loads +50, a search for text inside a 4-month-old message finds it.

## [1.6.130] - 2026-12-16
### Fixed — chats filed in folders disappeared
- `GET /api/conversations` returned only the 100 most recently updated chats, and folder contents/counts are built
  from that list — so once newer chats piled up, older chats filed in a folder (e.g. "Testing", from October) vanished
  from the sidebar and the folder showed 0. Nothing was deleted (verified in the DB: both chats still carry the
  folder id). The list now always includes every chat filed in a folder, plus the 200 most recent unfiled chats.

## [1.6.129] - 2026-12-15
### Fixed — Echjay Deep Research replays
- **Lead-set window verified live:** "…OP20 at Echjay last week?" → window 7–13 Dec ("most recent complete Mon–Sun
  week"); "main downtime reasons at Echjay and how have they changed?" → 16 Oct–14 Dec (last 30 complete days + prior
  30 for comparison). Every sub-agent used the lead's window.
- **"Echjay" was split across three systems** (tenant rows in Dev FactoryOS and ASK + the dedicated Echjay API), so
  the comparison run ($2.02) spent its budget on the wrong systems. Sources are now resolvable by name, and a
  dedicated source named after the entity wins over same-named tenant rows inside multi-tenant systems.
- **Deep Research asks before researching** when an entity is still ambiguous (or the plant is unclear) — one
  ask_user question; the user's answer keeps Deep Research mode for the follow-up turn.
- Tests +2 (suite 825).

## [1.6.128] - 2026-12-15
### Changed — the lead sets the analysis window (no fixed 30 days)
- Lead planners (Deep Research and the Agents orchestrator) now return `{ window, subtasks }`. The window comes from
  the question: explicit dates/phrases ("yesterday", "last week", "since 3 Dec") are honoured; otherwise snapshot
  questions get the last complete day and why/trend/underperformance questions get a span long enough to show a
  pattern (typically 2–4 complete weeks). Windows always end on the last complete day; today (plant local time,
  `MOSAIC_TZ`, default Asia/Kolkata) is clamped out. `null` for non-time-series questions.
- Every sub-agent gets the same window as a directive (incl. the call_api `dates` range), so findings line up —
  replay round 4 had one sub-agent stop at 2 Dec while others used other spans.
- The Research panel shows "Window: 1 Dec – 14 Dec · <why>" under the lead so users can see and challenge it.
- `parseFleetPlan` accepts the old bare-array plan too. Tests +3 (suite 823); research 24/24, diagnose 9/9 + 19/19.

## [1.6.127] - 2026-12-15
### Fixed — Deep Research replay round 3
Round 3 (v1.6.126) got the 30-day trend in one call: VMC-89 averaged ~81.5% OEE over 15 Nov–14 Dec, availability
the only loss, 100% quality, two zero-output days. Two fan-out defects left gaps:
- **8 of 30 days failed ("fetch failed")** under a 4-way burst → each day now retries once after 600ms; concurrency 3.
- **"only page 1, which doesn't contain VMC-89"** → the fan-out strips any model-supplied `page=` so every day
  auto-pages through all rows before `match` filters them.

## [1.6.126] - 2026-12-15
### Added — trends in one call (Deep Research replay round 2)
Round 2 (v1.6.125) fixed the budget split (5 sub-agents × 6 calls, no re-discovery, no ids, no synthesis task;
$1.00 vs $1.22), but sub-agents still sampled 2 arbitrary days because ASK's daily summary returns ONE day per call —
and missed the bad day (14 Dec, 63.5% OEE), concluding VMC-89 looked fine.
- **call_api `dates`:** `{ param, from, to }` fetches every day of an inclusive range (≤31) server-side in ONE tool
  call (4 in parallel, auto-paged) → `{ by_date: { day: data }, days, failed }`.
- **call_api `match`:** keep only records mentioning e.g. "VMC-89" — a plant-wide daily summary shrinks to one row
  per day, so 30 days fit in context.
- Shared data guide: use dates+match for trends instead of sampling; analyse complete days only (never today).
- New `lib/api-date-range.ts` + tests (+5); suite 819 passing.

## [1.6.125] - 2026-12-15
### Fixed — Deep Research live replay round 1 ("Why is VMC-89 underperforming at ASK?")
v1.6.124 routed correctly (every sub-task targeted ASK; sub-agents used list_endpoints/list_operations) and answered
honestly, but the 36-call fleet budget ran dry: the first three sub-agents used 9, 8 and 13 calls and the last
three got 5, 4 and 2, so the 30-day trend, cycle-time and utilisation tasks returned nothing.
- **Discover once:** the fleet pre-fetches the routed API service's connections + callable paths and hands them to
  every sub-agent (previously each spent 2 calls re-discovering the same service).
- **Fair share:** each sub-agent's tool calls are capped at fleet budget ÷ sub-agents (3–6), counted per call, not
  per round — early sub-agents can no longer starve later ones. Same in the Agents orchestrator.
- **Planner rules (all leads):** no "synthesis/recommendations" sub-task (the lead synthesises), and no ids in
  sub-task titles/briefs (they're shown to users — the replay leaked a service id).

## [1.6.124] - 2026-12-15
### Changed — one multi-agent core for Agents, Deep Research and Deep Diagnose
- New `lib/fleet.ts`, shared by the Agents orchestrator (`execution:'orchestrated'`), chat Deep Research and chat
  Deep Diagnose. Deep Research had drifted from the Agents engine (built a month earlier, never upgraded):
  - **Toolset:** one read-only set for every sub-agent, now including `check_data_sources`, `list_endpoints`,
    `list_operations` and `resolve_entity` (Deep Research/Diagnose sub-agents previously guessed API paths and
    could query the wrong system). Agents fleets always get the discovery/routing tools too.
  - **Guidance:** one data-discovery guide (connection-id vs service-id, list_operations before guessing, resolve
    named entities first) used by agents, sub-agents and diagnosis.
  - **Budget:** one fleet-wide budget model (steps, tool calls reserved atomically, minutes, cost) — Deep Research
    previously had only per-sub-agent caps; chat runs now cap at 36 tool calls / 8 min / $3 across the whole fleet.
  - **Catalog context:** lead planners see which system each named plant/machine resolves to and which plants hold
    data, so sub-tasks are concrete ("VMC-89 downtime, ASK") instead of generic.
- Tests: lib/fleet.test.ts (+3), research 24/24, diagnose 9/9, diagnose-extreme 19/19; suite 814 passing.

## [1.6.123] - 2026-12-15
### Changed — new-chat screen
- **Live-trend hero** (`components/TrendHero.tsx`): three process trends draw inside a normal-operating band; each
  cycle one series breaks out of band and an anomaly marker flags it. Series shapes, which line misbehaves, where,
  and spike-vs-dip are re-randomised every 4.2s, so it never visibly loops. Pure SVG/CSS (air-gap safe), token
  colours (light + dark verified), static frame under reduced motion.
- **Headline** "What should we analyse?" with an **Analyse / Deep Research** toggle. Deep Research applies to the
  next message only: the request carries `mode: 'deep_research'` and the server instructs the model to run the
  existing deep_research orchestrator (cited, multi-source briefing); the toggle then returns to Analyse. The
  composer placeholder switches to "What should Mosaic research?" while it's on.
- **Phones:** the new-chat (+) button is gone from the chat header — New conversation lives in the menu drawer.

## [1.6.122] - 2026-12-15
### Fixed — composer "+" menu cut off at the top on phones
- With Data sources expanded (626 APIs), the menu grew upward past the header and off the top of the screen. It is
  now capped to the space above the composer and scrolls inside itself (scroll contained), never wider than the
  screen; on phones, opening it also dismisses the keyboard so there's room. Verified in WebKit at keyboard height.

## [1.6.121] - 2026-12-15
### Changed — mobile follow-ups
- **Assets graph on phones:** the canvas gets ~58% of the screen height (it was squashed to a sliver), zoom controls
  move to a horizontal row top-right with 36px touch targets (they overlapped the legend), compact legend, and the
  desktop-only "scroll to zoom" hint is hidden.
- **Dashboard detail:** top bar clears the notch / status bar when installed as an app (safe-area inset). Detail
  pages keep the back-link pattern rather than the hamburger app bar.

## [1.6.120] - 2026-12-15
### Fixed — smoother keyboard dismissal on phones
- Tapping Done (✓) on the iOS keyboard left a blank band until iOS reported the final viewport size, then the
  layout snapped. The shell now grows as soon as the field loses focus, easing over 260ms in step with the keyboard
  sliding down; viewport updates are batched per animation frame. All full-height shells (chat, app pages, Copilot
  root) share the same `--app-vh` and transition.
- Verified the Large display size (body zoom 1.15) in WebKit iPhone profile: no page overflow.

## [1.6.119] - 2026-12-15
### Changed — mobile sweep across every main screen
Swept chat, Agents, Dashboards (list + detail), Digests, Query Builder, Rules, Assets, Connectors and Settings at
iPhone width (WebKit iPhone 13 profile locally + live data at 390px), flagging anything wider than the screen.
- **Page headers** (shared `PageHeader`): description on its own line with the actions underneath on phones,
  instead of a 2-words-per-line description squeezed beside the buttons.
- **Data-dictionary banner:** one compact line on phones ("6 sources need a data dictionary · Configure · ✕")
  instead of a five-line block at the top of every page.
- **Copilot launcher:** 48px round ✦ button on phones (was a wide pill covering list content).
- **Agents:** stacked cards on phones (name, status, goal, trigger, Run now / Manage) instead of a 640px table
  clipped at the right edge.
- **Digests:** row actions (Run now / Edit / Pause / Delete) wrap instead of running off-screen.
- Result: no screen overflows the 390px viewport (the remaining chat table scrolls inside its own card).

## [1.6.118] - 2026-12-15
### Fixed — right edge cut off on phones in chats with result tables
- A 6-column result table is ~440px wide; on a 390px iPhone, Safari sized the whole page to the widest content, so the
  header's new-chat button, the answer text and the send button were cut off on the right. Wide tables/code now
  scroll inside their own box (`contain: inline-size`, `max-width: 100%`) and can't widen the page; tables go compact
  on phones (tighter padding, wrapping headers); the chat shell clips horizontal overflow. Verified in WebKit
  (iPhone 13 profile) against a copy of the reported conversation.

## [1.6.117] - 2026-12-15
### Fixed — phone chat behaves like a native chat app when the keyboard opens
- **Keyboard-aware shell:** iOS keeps the layout viewport full-height and scrolls the whole page up when the keyboard
  opens, so the header slid away and the composer floated in a blank band. On touch devices the app shell is now
  sized to the *visual* viewport (`--app-vh` from `visualViewport.height`, display-size zoom compensated) and the page
  stays pinned at the top: header stays, composer sits directly above the keyboard. Verified in WebKit (iPhone 13
  profile) at full height and at keyboard height.
- No sideways panning on phones (`overflow-x: hidden` on html/body for coarse pointers).
- Disclaimer line hidden on phones to give the composer room.

## [1.6.116] - 2026-12-14
### Fixed — iOS focus zoom, take two
- 1.6.115's 16px-field rule wasn't enough on a real iPhone: Safari still zoomed ~1.3× and panned on focus,
  cutting off the composer's + and send buttons. On iOS only, the viewport now gets `maximum-scale=1`, which stops
  the auto-zoom while iOS keeps pinch-zoom available (it ignores scale limits for accessibility). Not applied on
  Android, where it would block pinch-zoom.
- Composer textareas (chat + Copilot) are flex-safe (`min-width: 0`) so they can never push the row wider.

## [1.6.115] - 2026-12-14
### Fixed — chat on phones
- **No zoom on focus:** iOS Safari zoomed the page when the 14px composer was tapped, pushing the layout sideways
  (cut-off Copilot button, no header, empty band). Touch devices now get 16px form fields; pinch-zoom stays on.
- **Copilot launcher off the chat page on phones** — it sat on top of the composer and duplicated the chat.
- **Copilot panel is full-screen on phones** instead of a ≥320px side column that crushed the main view.
- Shorter composer placeholder on phones ("Message Mosaic…") — Enter/Shift+Enter hints are keyboard-only.

## [1.6.114] - 2026-12-14
### Fixed — acceptance-replay round 3
- **call_api auto-pagination:** replay D answered from "the first page of the daily summary, 4 of 12 machines".
  A GET whose response advertises more pages (and didn't ask for a specific page) now follows them inside the same
  call (≤10 pages, ≤200 rows) and adds a `_pagination_note` saying how much was read.
- **Record hygiene:** replies describing a record no longer list id/uuid/key or blank fields (replay A still showed
  a tenant UUID and empty fields).

## [1.6.113] - 2026-12-14
### Fixed — fewer wasted calls, cleaner answers (acceptance-replay round 2)
- **call_api path recovery:** FactoryOS needs trailing slashes and its SPA answers unknown paths with an HTML page,
  so the model burned calls guessing paths. A GET that returns 404 or HTML now retries deterministic variants
  (trailing slash, base-path-relative, `/api` prefix, service-relative) inside the same call and notes the
  `_resolved_path` that worked. New `lib/api-path-variants.ts` + tests.
- **Plant chips ranking:** real customer plants first, dev/test systems next, sandbox/demo last.
- **Answer hygiene:** replies no longer surface internal ids/UUIDs or login names; a daily metric asked without a
  date uses the most recent complete day (never today's partial/all-zero day) and states the window used.
  Suite 811 passing; build clean.

## [1.6.112] - 2026-12-14
### Fixed — acceptance-replay findings for deterministic routing
- **Paginated entity harvest:** FactoryOS returns `{data:{records,pagination:{page,total_pages}}}`, pages at 10 and
  ignores `limit` — the harvest only saw page 1, so the newest tenant (LMAT) and most ASK machines were missing.
  Now requests `page_size=500` and walks remaining pages / DRF `next` links (≤10 pages, ≤2000 rows).
  New `lib/api-paging.ts` + tests.
- **Scope check for unscoped data questions:** live replay showed "average avoidable loss per machine per day"
  answered silently from the Sandbox demo DB. A data question that names no plant/machine/tenant (in the message or
  earlier in the conversation), when ≥2 plants hold data, now forces one `ask_user` question with plant names from
  the catalog ("Unit 12 · ASK Automative", …; demo last). Named or already-scoped questions are never asked.
  Suite 806 passing; build clean.

## [1.6.111] - 2026-12-14
### Added — deterministic routing: catalog-backed entities + scoping loop
- **API entity harvest:** graph rebuild now pulls tenants/assets/lines/plants from each API source's list
  endpoints (≤6 ops, 500 rows, 10 s each, 25 s per source); learned entities survive rebuilds.
- **Learn-on-query:** entity lists returned by `call_api` are indexed under their home source in the background
  (so a tenant Mosaic has listed once — e.g. LMAT — is known in every later conversation).
- **Resolve-before-route:** each message is matched against the catalog (sources the user can see); a match pins the
  name to its home source; ambiguous names prompt one question. New `resolve_entity` tool; unknown names → "I don't
  know that name" + closest matches, no guessed system.
- **Scoping loop:** `ask_user` tool → `clarify` event → answer chips + "Use your best guess" in main chat and Copilot
  panel; plant vocabulary only, never source names/ids; max 3 rounds per conversation.
- **Stop-loss:** at 60% of the tool budget with no data rows, stop and report reachable vs unavailable in plain terms
  with next-step chips. Design: `claude/mosaic-deterministic-routing-design.md`. Suite 797 passing; build clean.

## [1.6.110] - 2026-12-14
### Fixed — chat turns no longer die with "Error: terminated"
- **Root cause (box logs, request 9qt672nh):** the model-provider stream for a turn stalled with no idle
  guard, rode undici's 300 s body timeout, and the raw `terminated` TypeError escaped to the user.
  (Prism, initially suspected, answered in ~50 ms; tool failures were already contained.)
- **Model-stream idle guard:** each model call has an AbortController + idle timer reset on every event
  (`MODEL_STREAM_IDLE_MS`, default 90 s). Stall before output → one automatic retry; stall mid-answer →
  partial answer kept with a "may be incomplete — reply continue" note; emits `turn_failed`.
- **Tool failures:** thrown tools return `is_error` results in plain language naming the source and timeout;
  trail marks the step failed (red `!`). Missing per-call timeouts added (Tavily, Perplexity, mTLS fetch
  default `TOOL_FETCH_TIMEOUT_MS` 30 s).
- **Failure UX:** no raw errors — "Mosaic lost the connection while working on this — nothing was saved."
  + Retry (replaces the failed pair); spinners settle; generic follow-up chips hidden on failure.
- **Discovery metering:** only the first 3 discovery/metadata calls per turn count toward the tool budget;
  a hard ceiling of 2× budget still forces synthesis.
- New `lib/chat-resilience.ts` + tests. Suite 773 passing; build clean.

## [1.6.109] - 2026-12-09
### Changed — Copilot trail: one live line while working, collapsed summary when done
- While a reply is streaming, the trail now shows only the **current** step as a single line that
  updates in place ("Querying a source…" → "Rendered a chart ✓"), giving an animated progress feel
  instead of a growing stack of rows.
- When the reply finishes, the trail collapses to a one-line **"N steps ▸"** summary that expands on
  click to show every step (auditability preserved). A single-step trail shows inline with no toggle.
  Pure UI change in `CopilotPanel.tsx`; suite 758 passing, build clean.

## [1.6.108] - 2026-12-09
### Changed — Copilot panel: cleaner empty state + a live "what it's doing" trail
- Replaced the long intro blurb ("Ask me to build a dashboard… Writes always pause for your
  confirmation.") with a short neutral prompt ("What would you like to do in Mosaic?").
- The tool trail no longer shows a stack of identical rows. Steps now read like a live account of
  what Copilot is doing: present-continuous while running ("Querying a source…", "Listing
  operations…") and past-tense when done ("Queried a source", "Called the API"), using the
  `tool_start` input the server already streams to show *what* each step acted on (e.g. the API
  endpoint, the dashboard name). Consecutive identical steps collapse into one row with a ×N count,
  and the running step shows a live (blinking) dot instead of a static circle. Pure UI change in
  `CopilotPanel.tsx`; suite 758 passing, build clean.

## [1.6.107] - 2026-12-08
### Fixed — chat no longer loses the question on tool-heavy turns ("your message came through without the enquiries")
- **Symptom:** on a data question that triggered a long tool loop (e.g. endpoint
  discovery across ASK Automotive), the model would run many calls and then reply
  as if no question was asked — "your message came through without the enquiries",
  or even quote an *earlier* message as where the user's message "ended". Simple
  questions answered fine, so it looked intermittent, and it happened whether or
  not a source was scoped.
- **Root cause:** `trimHistory` kept only `hist[0]` as the anchor plus the last 10
  messages. During a long tool loop the user's actual question is a *middle* message
  (user Q → assistant tool_use → user tool_result → …); once the fat tool results
  blew the 120k-char budget, the oldest-middle drop trimmed the question out. The
  synthesis turn then saw only the anchor (often a short preamble) + recent tool
  results and answered as if the question never arrived.
- **Fix:** `trimHistory` now pins the current user question — the last user turn with
  plain-string content (tool_result turns are arrays, so they're skipped) — alongside
  index 0, so it survives any amount of trimming. Extracted to `lib/chat-history.ts`
  and covered by unit tests that reproduce a 30-round tool loop and assert the
  question is retained and the result stays within budget and valid. Suite 758
  passing; build clean.
### Added — Copilot panel drives the AI API-connector builder, credential-safe
- The panel can now **author a live REST API source with AI help** — the richer,
  conversational alternative to the plain API onboarding form. Describe the API (or
  paste a docs URL) in the panel; the agent drafts the candidate and shows a confirm
  card (base URL · auth type · endpoints).
- **Credential-safe by design** (same seam as onboarding): new `build_connector`
  tool (admin-gated) runs the *same credential-free `generate`* step as the Settings
  API builder and returns `{commit:{service,connections}}`. Any secret field is
  pruned from the drafted `auth_config` (defence in depth — `generate` never fills
  them). The card's **"Save draft & open builder →"** POSTs the non-secret draft to
  the real admin-gated `/api/services` (`saveApiSource`, `status:'draft'`), then
  opens the API builder **resumed on that draft**, where the user enters the key,
  probes the live API, refines, and publishes. No credential ever reaches the model,
  transcript, SSE, or panel.
- `app/api/chat/route.ts` special-cases a draft `build_connector` under the panel
  (`navOn`) to stream a `connector_proposal` event — main chat unchanged. The resume
  seam reuses `ApiBuilder`'s existing `resumeDraftId` path: the bridge's
  `open_connector_builder` stages the draft id, `TabDataSources` consumes it and
  opens the APIs sub-tab, and `TabAPIs`' preset opens the builder resumed. Suite 755
  passing; build clean.

## [1.6.105] - 2026-12-04
### Added — Copilot panel onboards a data source, credential-safe (native-capability wiring, 5/5)
- Completes the five-capability set: the panel can now **drive onboarding a new data source** for all
  four types — **database, API, file server, Prism**.
- **Credential-safe by design — no secret ever passes through the assistant.** New `onboard_datasource`
  tool (admin-gated) drafts only **non-secret** config (type, label, host, port, database, base URL,
  transport, username, …) and returns `{commit:{category, seed}}`. The panel shows a confirm card with a
  🔒 note and a single **"Open form to finish →"** action — it POSTs nothing. The bridge stages the
  non-secret seed in sessionStorage and routes to **Settings → Data sources**; `TabDataSources` opens the
  matching add-form **pre-filled** (via an allowlist overlay onto blank defaults), where the user enters
  the password / key and clicks Test + Save in the real admin-gated form. Password / connection_string /
  key_passphrase / mcp_token / api key / ssh_key / secret_key / Prism token are never read into the seed
  and always stay blank.
- `app/api/chat/route.ts` special-cases a draft `onboard_datasource` under the panel (`navOn` +
  `confirmed!==true`) to stream an `onboard_proposal` event — main chat unchanged. Child forms
  (`TabDatabases`, `TabAPIs`, `TabFileServers`, `TabPrism`) gained an optional non-secret `values` overlay
  on their existing catalog preset; `TabPrism` gained the preset prop. No admin gate or secret handling
  weakened anywhere. Suite 755 passing; build clean.

## [1.6.104] - 2026-12-04
### Fixed — Copilot panel Rules save now references a saved query (Step 3b compliance)
- The v1.6.102 confirm card's **Confirm & create** failed with *"Select a saved query (create one in
  the Query Builder)."* because `/api/integrations/rules` create now **requires** a `saved_query_id` for
  threshold/schedule alerts (inline SQL no longer accepted — Step 3b), while the panel POSTed inline SQL.
- Fix matches the Rules UI model (saved queries are the single source of truth): `create_alert`'s `commit`
  now carries a `saved_query` block, and the panel's `saveRule` first POSTs it to **`/api/saved-queries`**
  (`action:create`), then creates the rule with the returned `saved_query_id`. No endpoint or gate was
  weakened; the scheduler still honours either a saved query or a legacy inline query.

### Added — Copilot panel drives Agents with a SENSITIVE confirm card (native-capability wiring, 4/5)
- Asking the panel to build an agent now drafts it and shows a red **SENSITIVE** confirm card (Goal /
  Focus source / Tools), with **Confirm & create → Created ✓ / Open agents →**.
- New `build_agent` tool (draft/confirm, admin-gated) returns a `commit`; the chat route special-cases a
  draft `build_agent` under the panel (`navOn` + `confirmed!==true`) to stream an `agent_proposal` event —
  main chat unchanged. On confirm the panel POSTs to the real **`/api/agents`** endpoint (admin-gated,
  audited), then opens the Agents view.
- **Guardrail:** panel-built agents are always created **inactive + manual trigger** (`commit` forces
  `status:'paused'` + `trigger_type:'manual'`, re-applied on the fetch); toolset left unset so the endpoint
  assigns the safe read-only `DEFAULT_AGENT_TOOLS`. A panel-built agent cannot run or be scheduled until a
  human activates it. `run_agent` is intentionally not wired (the streaming run loop stays human-initiated).
- Suite 755 passing; build clean.

## [1.6.103] - 2026-12-04
### Added — Copilot panel drives Digests with a confirm card (native-capability wiring, 3/5)
- Asking the panel to set up a scheduled digest/report now drafts it and shows a **confirm card**
  (Summarises / Schedule / Delivers to), with **Confirm & create → Created ✓ / Open digests →**.
- New `build_digest` tool (draft/confirm, admin-gated) returns a `commit` object; the chat route
  special-cases a draft `build_digest` under the panel (`navOn` + `confirmed!==true`) to stream a
  `digest_proposal` event — main chat unchanged. On confirm the panel POSTs `{action:'create_template',…}`
  to the real **`/api/reports`** endpoint (admin-gated, writes `report_templates`), then opens the Digests
  view. Suite 755 passing; build clean.

## [1.6.102] - 2026-12-04
### Added — Copilot panel drives Rules/Alerts with a confirm card (native-capability wiring, 2/5)
- Asking the panel to create an alert/rule now drafts it and shows a proper **confirm card** (like the
  dashboard proposal), upgrading the old conversational-only confirm. The card shows Watches / Fires when /
  Checks / Notifies, with **Confirm & create → Created ✓ / Open rules →**.
- `create_alert`'s draft now returns a `commit` object (the exact create fields); the chat route
  special-cases a draft `create_alert` under the panel (`navOn` + `confirmed!==true`) to stream a
  `rule_proposal` event — main chat unchanged. On confirm the panel POSTs `{action:'create',…}` to the
  real **`/api/integrations/rules`** endpoint (admin-gated, writes `AUDIT.RULE_CREATE`), then opens the
  Rules view. The admin gate and audit are preserved end-to-end. Suite 755 passing; build clean.

## [1.6.101] - 2026-12-04
### Added — Query Builder runs a specific API endpoint (completes the API path for open_query)
- `runApiQuery` now honours the query field as the request path, so the Query Builder can hit a real
  operation (e.g. `/api/monitoring/get-daily-summary/?limit=100`) instead of only the connection's base
  call (which 404'd for the Monitoring & OEE connection). Empty query still runs the base call.
- `open_query` now tells the agent to pass the full request path for a REST API source, so "write a query
  to pull OEE for Ask Automotive" opens the Query Builder on that connection and returns real JSON.

## [1.6.100] - 2026-12-04
### Added — Copilot panel drives the Query Builder (native-capability wiring, 1/5)
- New `open_query(source_id, query?)` nav tool: the agent opens the Query Builder on a source,
  drops in the query and runs it, so the result is visible, re-runnable and saveable there —
  not only in chat. `query` is SQL for a database, a path for a file source, omitted for a REST
  API (the runner executes the connection's configured call). Read-only (the Query Builder is
  SELECT-only with a row limit), and `source_id` is bounded by the user's visible sources.
- Bridge routes the intent to `/query-builder?src=&q=&run=1`; `TabQueryRunner` seeds the source +
  query and auto-runs once from those params (manual use, no params, is unchanged).
- Agent prompt: for "write/run a query" requests, use `open_query` instead of answering only in chat.
- First of five: Query Builder → Rules → Digests → Agents → Onboard datasource (db/api/file/prism).
  `lib/ui-actions.test.ts` +3 cases; suite 755 passing; build clean.

## [1.6.99] - 2026-12-03
### Fixed — Copilot panel: record navigation tools in the transcript too
- The navigation tools (`scope_sources`, `open_view`, …) returned early and were never
  pushed to `finalToolCalls`, so they weren't persisted and didn't appear in the
  reconstructed history. The agent could reason over query results and affirm its
  `query_database` calls, but still under-reported scoping/navigation it had actually done.
  Nav tools are now recorded alongside data tools, so the reconstructed transcript is
  complete and the agent accurately reflects every tool call it made.

## [1.6.98] - 2026-12-03
### Fixed — Copilot panel: reconstruct history from the DB (the v1.6.97 match was unreliable)
- v1.6.97 matched the client's turn text against the persisted record to attach tool calls,
  but the persisted assistant `content` is the turn's intermediate/synthesis text and can
  differ from what the panel accumulated, so the match missed and no transcript was threaded
  (the model still denied its tool calls). Now `reconstructHistory` rebuilds the model history
  entirely from the persisted rows (role, content, tool_calls — in order), which keep content
  and its tool_calls together, emitting valid `tool_use` + `tool_result` pairs. The latest user
  message is already persisted before load, so the rebuilt history ends on the question; if it
  doesn't (rare persist race), it falls back to the client's text-only turns. Gated to the
  panel (`ui_driving`); main chat unchanged. Suite 752 passing.

## [1.6.97] - 2026-12-03
### Changed — Copilot panel: thread the real tool transcript through history
- The panel's agent now receives the **actual `tool_use`/`tool_result` blocks** it produced
  on prior turns, not just its own prose. `buildHistoryWithTools` (lib/chat-history.ts) keeps
  the client's authoritative turn order and enriches each assistant turn with the real tool
  calls it made — looked up from the persisted `messages.tool_calls` by content — emitting
  valid `tool_use` + `tool_result` pairs. So the agent can **reason over earlier query
  results without re-running them** and never denies calls it made. Gated to the panel
  (`ui_driving`); the main chat is unchanged. Results are truncated to a 12k cap, any turn it
  can't match stays plain text, and `sanitizeHistory`/`trimHistory` keep the pairing valid
  under trimming. Replaces the v1.6.96 prose action-note (removed from the client).
- Tests: `lib/chat-history.test.ts` adds 7 cases (block structure, id pairing, sanitize
  round-trip, content-match, leading-assistant trim, truncation). Full suite 752 passing.

## [1.6.96] - 2026-12-03
### Fixed — Copilot panel: correct the tool-call memory note
- The v1.6.95 action record wrongly stamped "saved the dashboard" onto the **proposal**
  turn (the save is a later client action on the confirm card, not something the model did
  that turn), which contradicted the proposal text and made the model distrust the whole
  note. The hidden per-turn record now lists only the real **tool calls** by name
  (`scope_sources, query_database, build_dashboard, …`) so the model won't deny calls it
  made, with no false "saved" claim.

## [1.6.95] - 2026-12-03
### Fixed — Copilot panel robustness (3 findings from live testing)
1. **Mid-turn re-scope.** `scope_sources` now applies to the rest of the same turn, not
   just the next one. The chat route holds `allowedSources` as mutable and, when
   `scope_sources` runs in a tool round, re-scopes subsequent rounds to the new
   (already-bounded) set — so a single "scope to X and build from X" message runs its own
   queries against X. Still cannot widen beyond the user's visible sources.
2. **No more tool-call amnesia.** The panel sent the model text-only history, so in a long
   thread it could wrongly deny tool calls it had made. Each assistant turn now carries a
   compact, hidden action record (the drive/query/build steps + whether a dashboard was
   saved) into the history sent to the model — not shown in the UI.
3. **Accurate proposal count.** The confirm card now shows the number of **ready** panels
   (the ones that will actually be saved), via a shared readiness predicate used by both
   the card and the save path, instead of the raw proposal count.

`next build` clean; suites passing.

## [1.6.94] - 2026-12-03
### Fixed — Copilot panel: dashboard proposals now actually persist
- The panel's "Confirm & save" on a dashboard proposal previously sent a conversational
  "Yes, save it." to the model, which re-ran `build_dashboard` and produced another read-only
  proposal — nothing was ever written. It now persists through the **same `/api/dashboards`
  `create_dashboard` + `add_panel` path the main chat page uses** (gated, audited endpoints),
  filtering to ready panels, then surfaces **Open dashboard →**. Found by the end-to-end
  positive test (scope → query live data → propose → confirm → open).
- `open_dashboard` now routes to the real `/dashboards/[id]` detail page (was a `?open=` query
  on the list). `next build` clean; ui-actions suite 18 passing.

## [1.6.93] - 2026-12-03
### Added — Copilot panel: the agent drives the Mosaic session (Phases 0–1, flag-gated)
- **Navigation UI-action tool layer** (`lib/ui-actions.ts`). Six read-only tools — `open_view`,
  `open_dashboard`, `scope_sources`, `apply_filter`, `open_builder`, `highlight` — that return typed
  *client intents* (no DB mutation) so the agent can move/scope the main view. They register in the
  existing agent tool registry and inherit guardrails, RBAC context and audit. Writes stay in the
  existing gated tools (`build_dashboard`, `create_alert`, …) with their draft/confirm step unchanged.
- **Security invariant:** `scope_sources` is intersected with the user's visible source ids, so the
  agent can never widen a user's data scope. Fails closed when nothing is in scope.
- **Docked right-side panel** (`CopilotPanel` + `CopilotRoot` + `copilot-context` state bridge),
  mounted in the persistent root layout so driving the view never unmounts the panel or aborts its
  stream. Lean chat on the shared `/api/chat` run (`ui_driving:true`), a live "what changed" action
  trail, applies each `ui_action` intent, compact dashboard-proposal confirm card; resizable.
- **Audit:** every navigation action writes `AUDIT.UI_ACTION` (read-only included), so the drive
  trail is fully reconstructable alongside writes.
- Shipped behind the **`COPILOT_PANEL`** env flag (default off). `lib/ui-actions.test.ts` — 18 tests
  (scope intersection, fail-closed, enum validation, intent shapes). Full suite 745 passing +
  `next build` clean.

## [1.6.92] - 2026-12-03
### Added — Catalog harvest Phase 3: governance tags + per-system provenance chip
- **Governance-tag harvest.** Snowflake (`SNOWFLAKE.ACCOUNT_USAGE.TAG_REFERENCES` — the bulk view;
  `INFORMATION_SCHEMA.TAG_REFERENCES` is a per-object table function) and Databricks/Unity
  (`information_schema.column_tags`) column tags now flow into the dictionary. Each tag query is a separate
  read-only SELECT in its own try/catch — a tag-permission error yields no tags but **never loses comments**.
  Tags overlay onto commented columns and a tag-only column (tag, no comment) is still catalog-sourced.
  BigQuery policy tags deferred (not in a bulk `INFORMATION_SCHEMA` view; need Data Catalog APIs).
- **Per-system provenance chip.** The dictionary chip now names the source system — **PostgreSQL / Redshift
  / MySQL / SQL Server / Snowflake / Unity Catalog / BigQuery** (generic "catalog" fallback) — derived from
  the connection dialect (`lib/catalog-labels.ts`, client-safe, no persistence). Harvested governance tags
  render as compact token-styled chips (up to 3 + a `+N` tooltip) beside it.
- Warehouse tags are not live-verifiable (no accounts) and are best-effort: Snowflake needs
  `IMPORTED PRIVILEGES` + has ACCOUNT_USAGE latency, Databricks needs Unity — both fail closed to no-tags
  with comments unaffected. Full suite 727 passing + `next build` clean.
- Deferred to a future initiative: Unity Catalog **lineage** into the lineage surface (a distinct kind of
  lineage; needs its own design + a Databricks account to verify).

## [1.6.91] - 2026-12-03
### Added — Catalog harvest Phase 2: warehouse comment harvesters
Snowflake, Databricks (Unity Catalog), and BigQuery now contribute their catalog comments to the semantic
dictionary, same as the SQL sources in Phase 1.
- **Snowflake** — `INFORMATION_SCHEMA.COLUMNS.comment` per database in scope.
- **Databricks** — `<catalog>.information_schema.columns.comment` (includes Unity's AI-generated column docs)
  per catalog in scope.
- **BigQuery** — `INFORMATION_SCHEMA.COLUMN_FIELD_PATHS.description` per dataset, top-level columns only
  (`field_path = column_name`).
- Each harvester **reuses the exact `introspectSchema` scoping + label logic** (the same `parse*` helpers),
  so harvested keys line up with the dictionary draft and the merge aligns. All SELECT-only through the
  read-only `queryDatabase` path; any error (legacy metastore, missing grant) fails closed to `[]`.
- Governance tags / policy tags deferred to Phase 3 (they need separate queries + grants; comments are the
  high-value, no-extra-privilege metadata).
- **Guard:** catalog-only additions are now bounded to columns in the introspected schema (`knownKeys`), so a
  harvest reaching past `introspectSchema`'s table cap can't inject fields the dictionary never saw.
- Not live-verifiable (no warehouse accounts): unit + SQL-shape tested, and the keying is correct by
  construction. Full suite 722 passing + `next build` clean.

## [1.6.90] - 2026-12-03
### Fixed — catalog provenance over-claimed (found in live test)
v1.6.89's harvest emitted a `CatalogField` for every column in `information_schema`, so the merge marked
**every** column `source: 'catalog'` — not just the ones with a real comment/tag. A live check (one
`COMMENT ON COLUMN` on the demo Postgres) showed 47 columns chipped "catalog" when only one was actually
curated. Now a column is catalog-sourced only when the catalog contributed a description or a tag:
`rowsToFields` drops commentless columns, and `mergeCatalogColumns` guards provenance the same way
(defense-in-depth). Commentless columns flow through the normal AI path and are no longer mislabelled.
Full suite 716 passing + `next build` clean.

## [1.6.89] - 2026-12-03
### Added — Catalog-aware semantics (Phase 1: SQL comment harvest)
Mosaic now reuses the field metadata the customer already curated in their database catalog instead of
re-deriving everything with the LLM — respecting existing governance rather than duplicating it.
- **`harvestCatalog()`** (`lib/catalog-harvest.ts`): one read-only metadata query per dialect, through the
  existing `queryDatabase` path. Phase 1 covers **Postgres/Redshift** (`pg_description` via
  `pg_statio_all_tables`), **MySQL** (`column_comment`, scoped to the connection's database), and
  **SQL Server** (`MS_Description` extended properties). Keys match `extractSchemaFields` exactly. Best-effort:
  returns `[]` when the engine/catalog has nothing or the metadata query is refused.
- **Two-tier generate:** harvested comments seed the dictionary and are fed to the LLM as context so it
  reuses them and focuses on the analytical fields catalogs don't model (role/unit/aggregation/accumulation).
  `mergeCatalogColumns` — catalog wins on description; any catalog-known column the LLM pass missed is still
  added, so **coverage no longer depends on the LLM completing**. (Catalog's raw SQL type is kept
  informational; the semantic data_type stays LLM-inferred.)
- **Provenance** (migration `034`): `source` ('catalog'|'ai'|'manual'), `tags`, `classification` on
  `semantic_descriptions`. The dictionary shows a subtle **"catalog"** chip on reused fields.
- Warehouses (Snowflake / Databricks Unity / BigQuery) are stubbed for Phase 2. Full suite 716 passing
  (7 new) + `next build` clean.

## [1.6.88] - 2026-12-03
### Fixed — root cause of the "0 fields" truncation
Live logs confirmed the v1.6.87 trigger: `proposeStructured` failed with
`Expected ',' or ']' ... at position 8111` — its per-column JSON overflowed `max_tokens: 4000` on a
36-column schema and truncated mid-array, failing the whole structured pass (the v1.6.87 fallback then
surfaced description-only columns). Raised the budgets so the structured pass completes and users get the
auto-proposed role/unit/aggregation again: `proposeStructured` 4000 → 8000, `describeSchema` 3000 → 5000
(the fallback depends on the describe pass succeeding). Schemas larger than 8000 tokens still fall back
gracefully. Full suite 709 passing + `next build` clean.

## [1.6.87] - 2026-12-03
### Fixed — "Analyze with AI" silently returning 0 fields
On some SQL sources, "Analyze with AI" showed "Proposed 0 fields" with no explanation. Root cause: in the
`generate` path (`app/api/semantic/route.ts`), column draft rows were built **only** from the structured
proposer (`proposeStructured`). `describeSchema`'s columns were used solely to fill descriptions, never as
a source of rows — so if the structured pass failed or returned empty for any reason (the two helpers
swallow their own errors), every column vanished and the user saw an empty list with no reason.
- **Fallback:** any column `describeSchema` described that the structured pass missed is now surfaced as a
  proposed, description-only row (role/unit left blank to fill) — columns are never silently dropped when
  only the structured pass fails.
- **Observability:** each helper failure is now logged with its reason, and an empty result logs the ok
  flags + item counts — the half-failure is no longer silent.
- **User-facing:** when the draft is genuinely empty, `generate` returns a `warning` (the modal already
  renders it) telling the user to retry or add fields manually, instead of a bare empty list.
Full suite 709 passing + `next build` clean.

## [1.6.86] - 2026-12-03
### Added — Schema-drift surfacing
A live before/after test (added a column to the demo Postgres, re-introspected) proved drift *detection*
worked — the schema fingerprint moved `c273cfef04c7` → `a50ffb9df127` — but was gated behind a 24h schema
cache, ran only on a manual "Analyze with AI" click, and was never shown. This makes drift automatic and
visible.
- **Detection on every schema refresh.** `recordSchemaState()` (`lib/semantic-drift.ts`) now persists the
  field list (`prev_fields`) alongside the fingerprint and computes `diffSchema` (added/removed/retyped)
  automatically in the background schema-refresh path (`lib/tools.ts`), not just on a manual click. Drift
  flags are **sticky** until acknowledged; an empty introspection is ignored so it can't clobber the
  baseline. Migration `033` adds `prev_fields` + `drift_added/removed/retyped` + `drift_at`.
- **Manual "Refresh schema"** button per source → `POST /api/semantic { action:'refresh_schema' }` →
  `refreshSchemaNow()` invalidates the cache and re-introspects now, closing the up-to-24h window on demand.
- **Surfaced on the data-source page.** `getCoverageSummary` carries per-source drift; `TabDatabases` shows a
  red **"⚠ Schema changed · N added, M removed, K retyped"** badge (Review → opens the dictionary; **Ack** →
  `acknowledge_drift` clears it). Styled from tokens (`--red`/`--red-bg`/`--red-t`).
- **SQLite-safe.** `prev_fields`/`drift_*` read back pre-parsed on SQLite (lib/db.ts auto-parse); the
  parse helpers accept both a JSON string and an already-parsed array so detection works on the box.
- Tests: `recordSchemaState` state machine (baseline → drift → sticky → acknowledge), empty-list guard,
  coverage surfacing, and `extractSchemaFields` (SQL/Influx/Mongo). Full suite 709 passing + `next build`.

### Known follow-up
- "Analyze with AI" proposes 0 fields for some SQL sources (describe step) — a separate bug; it does **not**
  block drift surfacing, which is driven directly from `diffSchema`.

## [1.6.85] - 2026-12-01
### Performance
- **Navigation/tab-switch latency fixed.** Measured on the live box, two endpoints dominated and were
  re-run on every page mount: `/api/services` (~1.4s, 218KB — the full 626-connection catalogue, fetched
  on mount by chat, agents, rules, dashboards, settings) and `/api/deployment` (~1.5s). Neither was
  caused by the Console/Inter work; both are pre-existing.
  - **`/api/services` cached server-side** — `getServicesList()` in `lib/api-source-store.ts` memoizes the
    catalogue with a 30s TTL, invalidated on every write (the route's POST handlers + `upsertApiSource`),
    so edits show immediately and the TTL bounds any other writer. Repeat calls drop from ~1.4s to the
    network floor.
  - **`/api/deployment` made cheap** — it was spawning a **git subprocess** (`execSync`) and making a
    **live GitHub API call** on every request. Now: build date read once (env/`new Date`, no subprocess),
    GitHub update-check cached 6h, whole response memoized 60s.
  - **Client-side dedupe** — new `lib/api-cache.ts` `cachedJson()` (30s TTL + in-flight dedupe); the
    read-mostly pages (chat, agents, rules, dashboards' panel builder, report builder, query runner) now
    share one `/api/services` fetch instead of each refetching 218KB on mount.
  - Note: a ~190ms floor remains on every call — that's the UK→Mumbai (AWS) round-trip, not app work.
### Added
- **New "Console" palette — now the default appearance.** A clean developer-console theme
  (ink-on-white, monochrome black primary, hairline borders, soft rounding, self-hosted **Inter**),
  modelled on modern platform consoles. Added as `:root[data-palette="console"]` + its dark block in
  `app/globals.css` (full token set, so charts and status pills follow via the existing
  `getComputedStyle` reads) and registered in the appearance catalogue (`TabCustomization`).
- **Self-hosted Inter** via `@fontsource/inter` (weights 400/500/600/700, imported in the root layout).
  Bundled into the build — no runtime CDN — so the air-gap font policy holds (verified: 28 woff2 subsets
  in `.next`, zero `fonts.googleapis`/`gstatic` references).
### Changed
- **Default palette is now `console`** (was the Atlassian `classic` base `:root`). Applied to users with
  no saved palette via `lib/theme.tsx` + the layout init script. `classic` remains the base `:root` and
  is fully selectable; `console`/`editorial`/`graphite` are `[data-palette]` blocks. Legacy stored values
  migrate so existing choices are preserved: `default`→`classic`, `ramp`→`graphite`. Palette is per-device
  (localStorage), so anyone who already picked a theme keeps it; only unset users see Console.
### Added
- **Persist discovered operations (B-lazy write-through) — makes list_operations free and durable.**
  v1.6.82 added `list_operations` with an in-process cache; this persists the discovery so the spec
  fetch happens at most once per service rather than once per session. New nullable
  `api_services.operations_json` column (additive `ALTER`, no backfill pass). `discoverServiceOperations`
  now resolves in three tiers: in-memory cache (10 min) → the persisted column (trusted 24 h) → live
  `discoverEndpoints`, writing a useful result through to both. An empty/failed probe (`source:'none'` or
  zero collections) is never persisted, so a transient outage can't poison the store. The api-builder
  `discover` action also warms the column at build time, so newly built services are covered from first
  use. Pure cache logic lives in `lib/api-ops-cache.ts` (`toPersistedOps` / `parsePersistedOps`),
  unit-tested (5 cases: round-trip, field-stripping, TTL boundary, malformed blobs, fresh-but-empty).

## [1.6.82] - 2026-12-01
### Added
- **`list_operations` — runtime endpoint discovery for the chat/agent loop (lifts every deep API analysis).**
  Stress-testing deep multi-source analyses surfaced the real ceiling: `list_endpoints` exposes only the
  connection *groups* (base paths), not the callable operations under them, so on a tenant where it can't
  infer sub-paths the agent guessed and 404'd (NHK, Polymed both failed to reach tool-life / CBM / orders
  this way, even though the swagger spec held hundreds of endpoints). New `list_operations({service_id,
  service_label?, base_path?})` tool reads a service's REAL callable GET paths live — from its
  OpenAPI/Swagger spec, or (when that is gated, as FactoryOS gates `openapi.json`) the server route map —
  by reusing the existing `discoverEndpoints` machinery that until now was admin-UI-only. Published-only
  and scope-enforced exactly like `list_endpoints`; results cached per service for 10 min so repeated
  drill-ins in one analysis don't re-fetch. Prompt + agent guidance now tell the model to call it before
  guessing a sub-path, and to prefer it over the heavyweight `diagnose_api_connection`. Added to the
  default agent/suggestable/catalog tool sets. (`filterCollectionsByBasePath` unit-tested.)
### Changed
- **Truncation note steers data tools to aggregate, not eyeball.** When a `call_api` / `query_database` /
  `query_prism` / `query_airbyte` result is capped (e.g. the 32k-of-167k SPC pull seen in testing), the
  note now explicitly warns that any count/Pareto/ppm computed from the visible slice is wrong, and tells
  the model to narrow the query so the full set fits or to aggregate the rows with `run_code`.

## [1.6.81] - 2026-11-30
### Fixed
- **Thinking-block signature 400 on the deepest multi-call queries.** A hard plan-vs-actual
  analysis that walked ~38 API calls across 10 endpoint groups crashed at the synthesis step with
  `400 Invalid signature in thinking block … bound to a different conversation` — the same error class
  the v1.6.76 `drop_block` beta was meant to kill. Root cause: extended thinking (and with it the
  `thinking-binding-controls` beta that tolerates a changed prefix) is attached only while
  `thinkingOn` is true. Thinking blocks are minted early and echoed back into history every turn, but
  once a long loop crosses the tool-call budget the `buildOnly`/`forceSynthesis` turns run with
  thinking OFF and no beta — so the still-present, now-stale thinking blocks were replayed unprotected
  and the API rejected the whole turn. Short RCA queries never cross the budget, which is why it
  looked fixed. Fix (`lib/chat-history.ts` `stripThinkingBlocks`, applied in the chat loop whenever
  `!thinkingOn`): strip thinking / redacted_thinking blocks from history on any turn that isn't itself
  a beta-protected thinking turn, so nothing stale is ever replayed. Gated on `!thinkingOn` (not
  `!useThinkingBeta`) so a provider actively sending thinking without the beta (Bedrock/Vertex) never
  has a block stripped mid thinking-loop. Unit-tested (4 new cases).

## [1.6.80] - 2026-11-30
### Changed
- **Pinned-source chips collapse by service.** Selecting a whole catalog (service) in the chat source
  picker previously dropped one chip per endpoint group into the composer — picking a 23-endpoint
  service meant 23 chips crowding the input, worse on mobile. Now pinned API sources group by service
  and render a single collapsed chip per multi-endpoint service (e.g. `ASK Automative · 23 ▾`, or
  `N of M` when only part of a service is pinned). A chevron expands the chip into its individual
  endpoint-group chips; the chip's `×` removes the whole service at once. Single-endpoint pins and
  non-API sources (databases, files) still render as individual chips. Chevron and lock use the same
  monochrome stroke icon style as the rest of the composer (`stroke="currentColor"`, 1.6 width).

## [1.6.79] - 2026-11-30
### Added
- **Hierarchical always-on API catalog — scales with number of services, not endpoints.** The chat
  system prompt's API catalog previously listed every connection (one compact line each), so its size
  grew linearly with endpoint count and would overflow context at the thousands-of-endpoints scale.
  Now (`lib/chat-catalog.ts`, pure + unit-tested): pinned services render full; in a large catalog
  (>80 connections) each **unpinned** service collapses to a one-line summary that names the new
  `list_endpoints` drill-in tool. Small installs (≤80) render every service full — no change. For the
  626-connection pilot the always-on API catalog drops from ~25k tokens to ~1.4k (≈15–18× smaller),
  and its size is now governed by service count (~27), not endpoint count (626).
- **`list_endpoints` tool.** Expands one API service/catalog to its connection ids + base paths, so
  the model can drill into a collapsed service on demand. Scope-enforced like `call_api` (a service is
  listable only if its id or one of its connection ids is pinned; unscoped chats list any **published**
  service — drafts are excluded, mirroring the catalog). Available to chat and agents.
### Changed
- **Chat source picker: service groups collapse by default when there are many.** Each service is
  collapsible (header-only until expanded) once there are more than ~6 services, keeping the picker
  scannable across hundreds of endpoint groups. The expand toggle is a separate control from the
  per-service select-all (1.6.77), so expanding never pins and vice-versa. Search auto-expands matches.

## [1.6.78] - 2026-11-30
### Changed
- **Database and Prism catalogs now lazy-load their hints too (same treatment as APIs in 1.6.77).**
  The chat system prompt inlined, for every source on every turn: each database's full table/column
  schema (`getOrFetchSchema` + `formatSchemaForPrompt`, which can be hundreds of tables) and each
  Prism instance's telemetry-key dictionary (up to 60 keys). These are now included **only for
  pinned/selected sources** (`isPinnedConn`, shared across the db/api/prism catalogs). Unpinned
  databases show their header (id, label, dialect, host/db, context) and Prism instances their
  operations line; the model discovers full schema/keys on use via its tools. Keeps the always-on
  catalog compact and overflow-safe for schema-heavy deployments, and skips the per-source schema/
  hint DB lookups for unpinned sources every turn. No change to what the model can call.

## [1.6.77] - 2026-11-30
### Changed
- **Chat source catalog now scales to hundreds of API sources (lazy field hints).** The API catalog
  sits in the system prompt on every turn. A compact connection line is ~40 tokens, but its semantic
  field dictionary ("known fields: …") is ~900 tokens — inlining it for every connection made a dense
  catalog (one large ERP, or the multi-tenant pilot at 600+ connections) overflow the context window.
  Field dictionaries are now included **only for pinned/selected sources** (`isPinnedConn` — a pinned
  connection id or its parent service id); the broad list stays compact. This also skips the
  per-connection `getSchemaHints` DB round-trip for unpinned sources on every turn. `API_LIST_CAP`
  raised 100 → 500 now that entries are cheap. Field names still surface in tool results for unpinned
  sources, and a header note tells the model to pin a source for its field dictionary.
### Added
- **Service-level ("catalog") source selection in the chat picker.** The API category now groups by
  service, with a select-all control per service: one click on "ERP" pins every endpoint group under
  it (ERP/purchase, ERP/sales, …) instead of ticking each by hand — so a whole catalog is selected in
  one action and none is missed. Shows all / partial (n/total) / none state. Selection expands to the
  underlying connection ids, so the model sees every endpoint explicitly; scope enforcement unchanged.

## [1.6.76] - 2026-11-30
### Fixed
- **RCA/diagnose chats no longer die mid-turn with a thinking-block signature 400.** On RCA turns
  extended thinking is enabled, and thinking blocks carry a signature bound to the exact conversation
  prefix at mint time. In a multi-tool turn with large tool results (e.g. FactoryOS daily summaries),
  the accumulated history exceeds the char budget, `trimHistory()` drops middle messages, and a
  replayed thinking block's prefix no longer matches — the API then rejects the whole turn with
  `invalid_request_error: Invalid signature in thinking block … bound to a different conversation …
  content that preceded this block … is missing`. Switching the data source mid-chat makes it more
  likely (larger/changed prefix). Fix: enable the `thinking-binding-controls-2026-08-01` beta with
  `thinking.block_binding.prefix_mismatch_behavior: "drop_block"`, so the API drops the now-stale
  thinking block and continues instead of 400-ing the turn. The model loses that one private
  reasoning trace but the answer completes.
  - Gated to the Anthropic-direct provider (`getProvider() === 'anthropic'`): the beta param and the
    `anthropic-beta` header are only sent there, so Bedrock / Vertex / Foundry paths are untouched.
    Thinking blocks are still echoed back unmodified during tool use as before (`route.ts`).

## [1.6.75] - 2026-11-27
### Fixed
- **Rules and digests now read nested-envelope API responses correctly.** The threshold-rule
  evaluator and the digest report-runner share `extractRows` (`lib/condition-eval.ts`), which only
  peeled a fixed set of top-level wrapper keys (`rows/data/results/value/items/records/d`). An API
  whose real rows sit under a **non-standard** key one level down — e.g. FactoryOS's
  `{companies:[…], summaries:{results:[…]}}` — was not unwrapped, so `extractRows` returned the whole
  envelope as a single junk row: a rule threshold read the wrong value (never firing meaningfully) and
  a digest table showed one garbage row. Added a Tier-2b step that, for API sources, looks one level
  into each object-valued key for a nested data array and uses the first non-empty one. Same class of
  bug as the dashboard nested-array fix in 1.6.74, in a different (shared rules/digests) extractor.
  - **Scoped to API sources only.** The new step is gated behind a new `apiEnvelope` flag that only the
    three API call sites pass (`app/api/integrations/scheduler/route.ts` ×2, `lib/report-runner.ts`).
    Database (`query_database`, returns `{rows:[…]}` or a flat array), file-server (`read_file_server`)
    and MCP results are passed WITHOUT the flag, so their extraction is byte-for-byte unchanged — a
    single DB row that carries an array-valued column is still returned as one row. Covered by new
    tests in `lib/condition-eval.test.ts`, including the flag-off safety guarantee.

## [1.6.74] - 2026-11-26
### Fixed
- **Dashboard panels can now use API data sources.** Two structural Mosaic bugs stopped any
  REST/OData API source from working in a dashboard panel; both are general (not source-specific).
  - **Panel source picker stored the wrong id** (`components/dashboards/PanelBuilder.tsx`): the API
    dropdown listed **services** and saved the service id, but the panel data route fetches with
    `source_id` as a **connection** id (the connection carries the `base_path` `call_api` needs). The
    result was "API connection not found" for every API panel. The picker now lists **connections**,
    labelled "Service / Connection", and stores the connection id.
  - **Record extractor only looked at the top level** (`lib/api-dictionary.ts`): `extractApiRecords`
    grabbed the first top-level array it found, so a response that nests its real rows one level deeper
    (e.g. `{companies:[…], summaries:{results:[…]}}`) returned the wrong, shorter array — showing
    "1 row" instead of the data. It now prefers a nested paginated envelope
    (`<key>.{results|value|data|items|records|rows}`) over a sibling decoy array, so nested-envelope
    APIs extract correctly without a hand-configured data path. Regression test added.

## [1.6.73] - 2026-11-26
### Fixed
- **The visualisation backstop now covers agent and digest reports too, not just chat.** A table
  written into an agent's final answer or a digest's AI narrative used to surface as raw `|` pipes.
  - **Agent reports** (`components/agents/AgentsPage.tsx`): the result renderer (`ResultBlock`, used
    for runs and previews) now has the same styled `table/thead/tbody/tr/th/td` components as chat, so
    any GFM table renders as a real table.
  - **Digest PDFs** (`lib/report-runner.ts`): `renderNarrativeHtml` now detects a GFM markdown table in
    the narrative and renders it inline as an HTML `<table>` (preserving order, inheriting the report's
    table styling) instead of dropping raw pipes into the PDF.

## [1.6.72] - 2026-11-26
### Fixed
- **Agents can now use REST/OData API sources, not just databases/Prism/MCP.** The agent runtime always
  carried `call_api`, but the builder never exposed it and agents couldn't discover which connection to
  call. Four changes close the gap:
  - **Builder:** `call_api` and `diagnose_api_connection` are now selectable tool chips, and the
    **read-data tools for every source type** (`query_database`, `query_prism`, `call_api`,
    `diagnose_api_connection`, `query_airbyte`, `query_mcp`, `combine_sources`) are **on by default**.
    Write tools (`build_dashboard`, `create_alert`, `save_memory`) and genuine side-effect tools
    (`run_code`, `fetch_url`, `web_search`) stay opt-in, gated by the Approve-writes guardrail
    (`components/agents/AgentsPage.tsx`, `lib/agent-runner.ts`, `app/api/agents/suggest/route.ts`).
  - **Discovery:** `check_data_sources` now returns each API source's **connections** (id, label,
    base_path, capped per service), so an agent can find the connection id + endpoint `call_api` needs
    (`lib/tools.ts`).
  - **Scope:** the agent **Data Source Scope** selector now lists API services, so an agent can be pinned
    to a tenant; source-scope enforcement permits a connection whose parent service is in scope
    (`components/agents/AgentsPage.tsx`, `lib/tools.ts`).
  - **Prompt:** the agent system prompt now explains the API pattern (discover connection id via
    `check_data_sources`, pass the **connection** id to `call_api`, use `diagnose_api_connection` for an
    unknown sub-path, never invent numbers) (`lib/agent-runner.ts`).

## [1.6.71] - 2026-11-25
### Fixed
- **Always-on visualisation: a raw markdown table can no longer reach a chat answer.** The model
  is instructed to render tabular data with `render_chart` (type `table`) and never as a markdown
  table, but that was only a prompt rule — when the model slipped, the UI showed raw `|` pipes. Two
  deterministic backstops now make this structural, not advisory:
  - **Server-side (the real fix):** the chat route's response finaliser detects any GitHub-flavoured
    markdown table left in the final assistant text, converts each one into a `render_chart` table
    artifact, and strips it from the persisted message — so the stored transcript never contains a
    pipe-table regardless of model behaviour (`lib/md-table.ts`, applied in `app/api/chat/route.ts`).
  - **Renderer safety net:** the chat message renderer and the markdown file preview now load
    `remark-gfm` and style `table/thead/tbody/tr/th/td`, so any table that is still in live-streamed
    text renders as a real table instead of raw pipes (`components/ChatPage.tsx`).
- **API builder can now auto-discover drf-yasg / content-negotiated specs (e.g. FactoryOS).** The
  spec probe gained `/api/?format=openapi`, `/api/`, `/swagger/?format=openapi`, `/api/schema/`,
  `/schema/`, `/api/swagger.json`, `/api/openapi.json`, and also parses the base root as a spec
  before the SAP-activation check. Swagger 2.0 docs now have their `basePath` (e.g. `/api`) prepended
  to each discovered collection, so the generated endpoints are actually callable
  (`lib/api-discover.ts`).
### Changed
- **End-of-investigation synthesis nudges now repeat the no-markdown-tables rule**, so the forced
  final/`buildOnly` turns are reminded to use `render_chart` for tabular data (`app/api/chat/route.ts`).

## [1.6.70] - 2026-11-23
### Fixed
- **AI Provider: selecting a provider no longer silently switches the live backend.** Clicking a
  provider card used to save `AI_PROVIDER` immediately, so the “active” badge followed whatever card
  you clicked and merely opening (say) Vertex to enter its keys would point the whole app at an
  unconfigured backend and break chat. Selecting a card now only **opens its configuration**; the
  green **active** badge reflects the persisted provider only.
### Changed
- **Explicit, guarded provider switching (“change on the go”).** The viewed provider shows a **Use
  this provider** button, enabled only once its required fields are configured — so you can switch
  Mosaic between Anthropic / Bedrock / Foundry / Vertex at any time without risking a broken,
  half-configured backend. **Test connection** now appears only for the active provider (the test
  runs server-side against `AI_PROVIDER`), so it can’t mislead you about a card you’re only editing.
### Added
- **Google Vertex AI as a fourth LLM provider.** Settings → AI Provider now offers **Claude on Google
  Cloud Vertex AI** alongside Anthropic, Amazon Bedrock and Azure AI Foundry — so a customer whose
  data must stay in their own GCP project can run Mosaic's inference inside Vertex. All four providers
  speak the same Anthropic Messages API, so the choice stays config-only (`getAiClient()`); no call
  site changes.
  - **Auth mirrors Bedrock's clean path:** by default it uses the Google Application Default
    Credentials chain (workload identity, or a mounted service-account file) — **no long-lived secrets
    stored**. An explicit service-account JSON can be pasted if ADC isn't available.
  - Config: `VERTEX_PROJECT_ID` + `VERTEX_REGION` (required), `VERTEX_MODEL` / `_FAST` / `_TOP`
    (ids like `claude-sonnet-4-5@20250929`), and optional `VERTEX_SERVICE_ACCOUNT_JSON`.
  - The AI-Provider **Test connection** check and the first-run setup copy cover Vertex, with a
    Vertex-specific hint when Google credentials or the Vertex AI User role are missing.
### Fixed
- **Browse → Add source dead-ended with "No connectors found" for every connector.** The Airbyte
  API helper tries several endpoint flavours in turn (public `/v1`, public `/api/public/v1`, then
  the config `/api/v1`). On a self-hosted abctl engine the public `source_definitions` endpoint
  returns **403**, and the helper's "surface real business errors" logic threw on any JSON non-404
  response — so it never reached the config API, which actually serves all 583 definitions. A
  401/403 on one flavour is now remembered rather than thrown, letting a working fallback flavour
  answer; genuinely URL-independent errors (400/409/429/JSON 5xx) and the Airbyte Cloud 403 →
  "catalog unavailable on Cloud" message are unchanged.
- The Add-source wizard now shows the actual backend error if the catalog can't load, instead of a
  silent, misleading "No connectors found".

## [1.6.67] - 2026-11-09
### Added
- **Full tool inventory viewer for MCP connections.** The test result only previewed the first few
  tool names. A successful test now offers **View all N tools**, opening a searchable list of every
  exposed tool with its name and description (filter by name or description). Backed by a new
  `list-tools` action that returns the complete `tools/list` inventory for a saved connection.

## [1.6.66] - 2026-11-09
### Added
- **Test button on every MCP connection row.** You can now re-check a saved MCP connection on
  demand (managed or custom), not only while adding one. This matters because a freshly provisioned
  managed server — ThingsBoard's MCP image, for instance — takes ~30–60s to boot and authenticate,
  so the test that runs the instant you click Provision can fire before the server is ready.
### Changed
- **Provisioning no longer reports a transient boot delay as a failure.** After provisioning a
  managed server, if the immediate connection test doesn't yet return tools, Mosaic now says the
  server is still starting and to press Test in a moment (and auto-retries once), rather than
  surfacing a scary "connection test failed". A successful test reports the tool count inline.

## [1.6.65] - 2026-11-09
### Added
- **Managed MCP servers — provision a self-hosted MCP server from the UI.** Until now the MCP tab
  only pointed Mosaic at an endpoint you had already stood up yourself. You can now pick a server
  from a catalog (**ThingsBoard** first), enter your credentials, and Mosaic starts and wires up the
  server for you — no Docker, compose files, or shell required.
  - **Architecture.** The Mosaic web app stays unprivileged and never touches Docker. A small,
    separate **mcp-manager** sidecar holds the Docker socket and exposes a narrow,
    token-authenticated API (provision / remove / status). The web app calls it over the internal
    network. The manager fails closed: it only pulls images on an explicit allowlist
    (`MCP_ALLOWED_IMAGES`), only manages containers it labelled itself, binds no host ports, and
    accepts no command/volume/privileged flags from requests.
  - **Catalog descriptors, not bespoke code.** Each managed server is one declarative entry in
    `lib/mcp-catalog.ts` (image, port, transport, and the credential fields to render). Adding a new
    managed server is authoring one object plus allowlisting its image — the generic engine renders
    the form, encrypts the secrets, starts the sidecar, and registers the connection.
  - **Secrets at rest.** Credentials you enter are encrypted (`env_enc`) exactly like database and
    API-connection secrets, so edits can restart the server without re-prompting.
  - The MCP tab now offers **Add managed server** (catalog) alongside **Add custom connection** (the
    existing point-at-an-endpoint path). Managed rows carry a `managed` badge; deleting one stops and
    removes its server.

## [1.6.64] - 2026-11-09
### Added
- **MCP connector now supports all three transports.** The MCP client was Streamable-HTTP-only, so
  it couldn't talk to servers that expose stdio or legacy HTTP+SSE (most self-hosted servers today,
  ThingsBoard included). The client is now transport-aware, selected per connection:
  - **Streamable HTTP** (`http`, default) — unchanged; existing connections keep working.
  - **HTTP + SSE** (`sse`) — opens the `GET /sse` stream, reads the server-advertised message
    endpoint from the `endpoint` event, POSTs requests there and correlates responses off the
    stream. This is what Spring-AI servers such as the ThingsBoard MCP server expose.
  - **stdio** (`stdio`) — runs the server as a local subprocess and speaks newline-delimited
    JSON-RPC over stdin/stdout. Restricted to a small allowlist of launchers (docker / npx / node /
    uvx / python / deno / bun), no shell, and can be disabled with `MCP_STDIO_ENABLED=0`.
  - MCP servers tab gains a transport selector; the endpoint field adapts (URL vs launch command).
### Changed
- MCP endpoint SSRF checks move from `strict` to `lan` mode: on-prem MCP sidecars live on the
  plant/compose network, so private IPs are now allowed while loopback (Mosaic's own API) and
  cloud-metadata stay blocked. The SSE message endpoint the server advertises is re-validated the
  same way. Health probes now test each MCP connection on its own transport and with its token.
### Validated
- All three transports pass against reference servers (full `initialize` + `tools/list`). The real
  `thingsboard/mcp` image (SSE mode, v2.1.0) completes the MCP handshake through Mosaic's SSE
  client end-to-end — it emits `event: endpoint` → `data:/mcp/message?sessionId=…` and `initialize`
  round-trips over the stream. `tools/list` is gated behind a valid ThingsBoard session, so the full
  tool catalogue needs real TB credentials (not a transport matter).

## [1.6.63] - 2026-11-09
### Changed
- **Connector engine: finish white-labelling the instance card.** Engine instances seeded as
  "Bundled Airbyte (abctl)" now display as "Bundled connector engine" — the seed label is renamed
  going forward, and existing rows are sanitised at display time (drops the "(abctl)" tag and swaps
  the vendor word), so no "Airbyte" text appears on the connectors page.
- **Browse → connector: skip the duplicate "choose connector" step.** Picking a connector from the
  Browse catalogue now carries that choice into the connector tab and opens the add-wizard already
  advanced to **Configure source** for it, instead of making you search the catalogue a second time.
  Done cautiously so it can't break the integration: it only auto-advances on an **exact** match in
  the engine's live catalogue; if the engine's catalogue differs, is empty, or has more than one
  match, the wizard stays on step 1 with the connector name pre-filled in the search — nothing is
  ever guessed or mis-selected.

## [1.6.62] - 2026-11-08
### Changed
- **Data-source forms now open as a full page, not inline below the list.** Adding or editing a
  database, API connection, or file server used to reveal the form inline (above/below the existing
  list) and auto-scroll to it, which read as "the form appeared somewhere down the page" — worst on
  mobile. The form now replaces the list as its own view, with a `← Back to …` header at the top.
  - Applies to **Databases**, **API connections** (both the manual-service and SAP catalogue forms),
    and **File servers**.
  - Opening a form pushes a history entry and the browser **Back** button (plus the in-page Back /
    Cancel) returns to the list — same reversible-navigation pattern as the Browse grid, so Back is
    consistent across the data-source flow.

## [1.6.61] - 2026-11-08
### Fixed
- **Browse: Back button now returns to the catalog, not a random settings tab.** Picking a source
  from the Browse grid opened the owning tab's form via React state alone, which pushed no
  browser-history entry — so pressing Back skipped the grid and popped to whatever settings tab was
  previously in history (e.g. Customization). `TabDataSources` now pushes a synthetic
  return-to-Browse history entry on pick (same URL — doesn't disturb the `#data-sources` hash
  routing) and intercepts the matching Back, so the first Back lands on the Browse grid and a second
  Back leaves as before.

## [1.6.60] - 2026-11-08
### Added
- **Catalog: the final oversized logos are now bundled too.** cimis, Google Forms, Microsoft
  Dataverse and Sharetribe were the last connectors on the generic glyph because their source SVGs
  were 290–435 KB. Optimised them (SVGO precision reduction for the vectors; the Dataverse embedded
  768×768 PNG downscaled to 96×96) down to 4–103 KB each and bundled them. **All 591 connectors now
  carry a real logo**, verified legible in both light and dark mode.
### Changed
- **White-labelled the connector engine.** The third-party connector flow no longer reveals that it
  is driven by Airbyte:
  - Connector logos are served from the bundled, same-origin icon set instead of the vendor CDN —
    no vendor domain in the browser network tab, and air-gap safe.
  - All user-visible "Airbyte" strings are renamed to neutral wording ("connector engine",
    "Connectors") across the connectors tab, the chat source picker and progress text
    ("Querying connectors…"), the AI-connectors page, the interfaces list, the databases subtitle,
    the developer-API reference, and the agent-builder capability chip.
  - The vendor brand colour (#615CF5) and the vendor-style logo mark are replaced with Mosaic's own
    accent token and a neutral connector glyph.
  - Backend route names (`/api/airbyte`), the engine's own default credentials, and the raw
    admin-only engine portal are left intact (functional, admin-only).

## [1.6.59] - 2026-11-08
### Added
- **Catalog: pulled the remaining connector logos (one-time, bundled).** The ~178 connectors that
  were still falling back to the generic glyph now carry their real brand logo. Fetched once from
  the Airbyte connector metadata CDN (GitHub raw as fallback) and bundled into
  `public/connectors/airbyte-icons.json` so they load same-origin with no runtime internet
  dependency (air-gap safe). **588 of 591 connectors now have a real logo**; the 3 left on the
  generic glyph have logos too large to be worth bundling (cimis, Google Forms, Microsoft Dataverse,
  Sharetribe — 290–425 KB each).
### Changed
- Monochrome (black-only) connector marks are recolored to `currentColor` at bundle time and the
  logo tile sets `color: var(--text)`, so marks like Vercel, PagerDuty and Todoist stay visible in
  dark mode instead of disappearing into the tile.
- The connector grid now renders whatever logo exists in the bundle rather than gating on a stale
  per-source `icon` boolean, so added logos light up without touching `airbyte-sources.ts`.

## [1.6.58] - 2026-11-08
### Fixed
- **Catalog: connector logos were rendering blank.** The bundled connector logos ship at their own
  intrinsic size (e.g. `width="250"`, `height="824"`, `500pt`) and did not scale to the small tile,
  so `overflow:hidden` clipped each one to an empty corner — the logo tiles looked blank while the
  logo-less ones correctly showed a generic glyph. `DataSourceIcon` now normalises every raw SVG
  (guarantees a `viewBox`, deriving it from the SVG's own width/height when absent; strips the fixed
  width/height; sizes it to the tile with `preserveAspectRatio="xMidYMid meet"`) so all 414 brand
  logos render at the correct size and centred.

## [1.6.57] - 2026-11-08
### Fixed
- **Catalog: hide the lone "Airbyte" connector tile.** The upstream catalogue includes one entry
  literally named "Airbyte" (the connector-platform meta-source), which sorted onto the first page
  of the connector grid and showed a visible "Airbyte" tile — the last vendor reference on the
  otherwise white-labelled Browse page. It is now filtered out of the grid (count reads 591).

## [1.6.56] - 2026-11-08
### Changed
- **Data-source catalog ("Browse") — refinements.**
  - **An icon on every tile.** Connectors without a published logo no longer show a letter
    monogram; they fall back to a clean generic glyph chosen by kind (database / API / MCP /
    file / connector / Prism). Recovered 23 more connector logos from upstream (414 of 592 now
    carry a real logo; `DataSourceIcon` gained a `kind` prop and a near-black-brand luminance
    check so marks like GitHub/Notion stay visible in dark mode).
  - **White-labelled the connector catalogue.** Removed the vendor name from the page: the
    section heading is now **"Connectors"** (was "Connectors (via Airbyte)"), and the standalone
    "Airbyte connector" tile is gone from Business apps & APIs.
  - **Pagination instead of "Show all".** The connector grid now pages through the whole
    catalogue 60 at a time (Prev / page indicator / Next, top and bottom), replacing the
    "Show all 592" toggle. Searching filters across the whole catalogue and resets to page 1.
    The one upstream entry named after the connector platform is hidden to keep the page
    white-labelled.
  - Removed the intro helper paragraph above the search box.

## [1.6.55] - 2026-11-08
### Added
- **Catalog: complete file-server coverage.** The "Browse" catalog listed only S3 and SFTP; it now
  covers **all five** file-server transports Mosaic supports — **SMB / Windows share, SFTP, Amazon
  S3, SharePoint, Local path** — and picking one opens the File-servers form pre-selected to that
  transport (`TabFileServers` gained an `openTransport` prop). With this the catalog is complete
  across every source type: all 12 database dialects, all built-in API templates, every file
  transport, MCP, Prism, and the full Airbyte connector list.

## [1.6.54] - 2026-11-08
### Changed
- **Data-source catalog ("Browse") — extended.**
  - **NxN icon grid** (app-launcher tiles) instead of the list rows.
  - **Built-in API templates** now appear as first-class cards (Salesforce, HubSpot, Stripe, Slack,
    GitHub, Notion, Jira, SAP S/4HANA, plus generic REST) — picking one opens the API add-form
    pre-filled with that template (base URL + auth). `TabAPIs` gained an `openPreset` prop.
  - **Full Airbyte connector catalogue** (592 sources) is now searchable in the grid; picking one
    routes to the Airbyte tab. A preview set shows first, with "Show all 592". Connector icons are
    **bundled once** as a single same-origin asset (`public/connectors/airbyte-icons.json`,
    391 real logos) — air-gap, no runtime internet; monogram fallback for the rest.
  - Near-black brand marks (GitHub, Notion) now adapt to the theme so they stay visible in dark mode.
  - New: `lib/airbyte-sources.ts`, `public/connectors/airbyte-icons.json`; extended
    `datasource-icons-data.ts` (22 brand glyphs incl. the API templates).

## [1.6.53] - 2026-11-08
### Added
- **Data-source catalog ("Browse" front door).** A new first sub-tab under Settings → Data Sources
  lets a user start from *what* they want to connect to (Snowflake, Databricks, BigQuery, Postgres,
  an API, an MCP server, …) instead of first choosing *how* (database vs API vs MCP). A search box
  filters a grid of brand-icon cards grouped by kind; picking one routes to the right existing flow
  — and for databases, opens the connection form pre-selected to that dialect. All existing tabs
  are unchanged.
  - Brand icons are **bundled** (simple-icons, CC0) as inline SVG — no runtime internet dependency
    (air-gap friendly); sources without a bundled glyph get a clean monogram.
  - `lib/datasource-catalog.ts` (registry), `components/settings/DataSourceIcon.tsx`,
    `TabDataSourceCatalog.tsx`, `datasource-icons-data.ts`.

## [1.6.52] - 2026-11-08
### Added
- **Databricks Cube serving.** Databricks is now a Cube serving target (previously query-path
  only): added to `CUBE_DIALECTS`, with a datasource-map entry (host / http_path / token / catalog)
  and a `cube.js` driverFactory branch that builds the Databricks JDBC URL for Cube's
  `databricks-jdbc` driver. Generated cubes reference fully-qualified `catalog.schema.table`.
- **Databricks query timeout + cancellation.** `databricksQuery` now bounds execution by the
  connection's `query_timeout_ms` (default 120s) and **cancels the running statement** server-side
  on overrun (previously only the connect was bounded).
- **Databricks multi-catalog/schema introspection.** The Schema field accepts a comma/`;`/newline
  list (bare `schema` in the default catalog, or `catalog.schema`); with none set, all schemas in
  the default catalog are introspected. Tables are labelled `catalog.schema` so `sql_table`
  resolves across catalogs.
### Security
- **Databricks guard: block direct path-based file reads** (``delta.`s3://…` ``,
  ``parquet.`/Volumes/…` ``, ``csv.`abfss://…` ``) that sidestep Unity Catalog table grants,
  alongside the existing `COPY INTO` / `INSERT OVERWRITE` / DML/DDL rules. A normal
  `catalog.schema.table` or a format name inside a literal is unaffected.
### Docs
- **Databricks least-privilege onboarding guide** (`docs/DATABRICKS_HARDENING.md`): dedicated
  read-only service principal (USE + SELECT), external-location/volume/credential and
  federation/UDF grants to withhold, warehouse CAN USE + auto-stop, query timeout, IP access lists.

> Build + unit-tested; the path-read guard block is live-verified on the box. Query timeout,
> multi-catalog introspection, and **Cube serving** live-verification are deferred (need a
> Databricks workspace + PAT; Cube serving also needs the Cube image to bundle `databricks-jdbc`).

## [1.6.51] - 2026-11-08
### Added
- **BigQuery multi-dataset introspection.** The *Default dataset* field now accepts a comma/`;`/
  newline list (e.g. `analytics, events`, or cross-project `data-proj.sales`); introspection reads
  each dataset's `INFORMATION_SCHEMA` and labels tables for `sql_table` resolution (2-part in the
  billing project, 3-part across projects). (Parity with the Snowflake multi-schema feature.)
- **BigQuery query/job timeout.** `bigQueryQuery` now passes `jobTimeoutMs` (= the connection's
  `query_timeout_ms`, default 120s) so BigQuery stops a runaway job server-side instead of hanging
  the request. (Parity with the Snowflake/Redshift execution-timeout feature.)
### Security
- **BigQuery guard: block `LOAD DATA`.** `LOAD DATA INTO/OVERWRITE` ingests from Cloud Storage into
  a table; it's now blocked alongside the existing `EXPORT DATA` / DML/DDL rules. Remote/external
  functions remain an IAM concern (a call is indistinguishable from a normal function call) —
  documented in the hardening guide.
### Docs
- **BigQuery least-privilege onboarding guide** (`docs/BIGQUERY_HARDENING.md`): dedicated read-only
  service account (jobUser + dataset-scoped dataViewer), the roles/permissions to withhold
  (dataEditor, GCS write, `bigquery.connections.use` for remote functions), job timeout / max bytes
  billed, and VPC-SC.

> Build + unit-tested; `LOAD DATA` guard block live-verified on the box. Multi-dataset
> introspection and `jobTimeoutMs` live-verification deferred (needs a BigQuery service-account
> key / sandbox).

## [1.6.50] - 2026-11-08
### Security
- **Redshift guard now enforced on the Query Builder path too.** `/api/query-runner` applied the
  SQL guard only for the warehouse dialects (BigQuery/Snowflake/Databricks); the postgres/redshift
  branch relied on the `BEGIN READ ONLY` transaction, which does **not** stop Redshift `UNLOAD`
  (S3 export without a table write) or `COPY`. The guard (`UNLOAD`/`COPY`/`SELECT … INTO`) now runs
  on this path as well, matching the chat path. Found by the Redshift live parity battery (a `COPY`
  reached the server instead of being blocked).

## [1.6.49] - 2026-11-08
### Added
- **Redshift multi-schema introspection.** The Schema field now accepts a comma/`;`/newline list
  (e.g. `sales, marketing`) as well as a single schema or `*` (all user schemas); introspection
  filters `table_schema = ANY(list)`. (Parity with the Snowflake multi-schema feature.)
### Security
- **Redshift guard: block `COPY`.** `COPY` loads from S3 / DynamoDB into a table (a write + an
  external ingest path that can reference credentials); it's now blocked alongside the existing
  `UNLOAD` / `SELECT … INTO` / multi-statement rules. A column/value containing "copy" is
  unaffected.
### Docs
- **Redshift least-privilege onboarding guide** (`docs/REDSHIFT_HARDENING.md`): read-only
  user/group, the privileges + IAM-role / Spectrum external-schema access to withhold, statement
  timeout / WLM, and network. Note: query-timeout+cancel parity was already in place for
  redshift/postgres via pg `statement_timeout` (= the connection's `query_timeout_ms`).

## [1.6.48] - 2026-11-08
### Docs
- **Snowflake least-privilege onboarding guide** (`docs/SNOWFLAKE_HARDENING.md`, mirroring the
  ClickHouse one). Covers the dedicated read-only role (`USAGE` + `SELECT` incl. future grants),
  the grants a security review must confirm the role *lacks* (write/DDL, external functions, API
  / external-access integrations, network rules, secrets, stages) — the authoritative control
  for the external-function egress path the SQL guard can't detect — plus the three auth modes
  (key-pair incl. encrypted passphrase, OAuth token, password), statement-timeout / resource
  monitor, and an optional network policy.

## [1.6.47] - 2026-11-08
### Security
- **Snowflake guard: block direct stage reads.** A `SELECT … FROM @stage` (named, user `@~`,
  table `@%t`, or fully-qualified stage, incl. `DIRECTORY(@stage)`) reads files straight from a
  possibly-external stage — a data path that sidesteps table grants and can pull from S3/GCS/Azure.
  The existing GET/PUT/LIST block only caught the leading-verb commands; the guard now also blocks
  any `@` stage reference in a query (string literals are stripped first, so an email like
  `a@b.com` in a WHERE value is unaffected). Defence-in-depth for external functions / network
  UDFs remains RBAC (a call to a pre-existing one is indistinguishable from a normal function
  call) — documented in the least-privilege onboarding guide.

## [1.6.46] - 2026-11-08
### Added
- **Snowflake OAuth token auth.** A third key-pair alternative: `auth_mode = 'oauth'` authenticates
  with `authenticator=OAUTH` + an OAuth access token (stored encrypted in `password_enc`, reusing
  the existing field), for tokens minted by an IdP through a Snowflake OAuth security integration.
  Wired through the connector and Cube's driverFactory; UI adds an "OAuth token" option with an
  access-token field. (Interactive `externalbrowser` SSO remains out of scope — it needs a user at
  a browser, which a headless connector/serving layer can't drive.)

## [1.6.45] - 2026-11-07
### Added
- **Snowflake multi-schema introspection.** A connection's *Schema* may now list several schemas
  (comma / semicolon / newline separated), each a bare `SCHEMA` or a cross-database
  `DATABASE.SCHEMA`. Introspection reads them all (one query per database, `table_schema IN (...)`,
  total table count capped at the usual `MAX_TABLES`) and labels each table so the generated cube's
  `sql_table` resolves — 2-part within the default database, 3-part across databases. The driver's
  default schema becomes the first bare schema (queries are schema-qualified, so this is only a
  starting point). Single-schema connections are unchanged.

## [1.6.44] - 2026-11-07
### Added
- **Snowflake encrypted private key (passphrase).** Key-pair auth now supports a
  password-protected PEM: a new `key_passphrase` field (stored encrypted as
  `key_passphrase_enc`, migration 032). Because snowflake-sdk only accepts an *unencrypted*
  PKCS8 key when the key is supplied inline (its `privateKeyPass` option applies only to a key
  read from a file path), Mosaic decrypts the PEM **in-process** (Node `crypto`) into an
  unencrypted key before handing it to the driver — both in the direct connector and before
  writing Cube's datasource map. A wrong passphrase yields a clear error. An unencrypted key
  leaves the field blank and behaves exactly as before. UI adds a "Key passphrase" input under
  the Snowflake key-pair option. (Supersedes the never-deployed 1.6.43, which tried the
  inline-`privateKeyPass` approach that snowflake-sdk rejects — caught in live testing.)

### Fixed
- **Postgres warehouse-connector columns.** The Postgres setup path never added the
  `auth_mode`/`tenant_id`/`warehouse`/`role`/`http_path` columns (those ship as SQLite
  migrations 030–031, which Postgres doesn't run), so Snowflake/Databricks connections were
  unusable on a Postgres-backed install. `setup-pg` now adds them (plus `key_passphrase_enc`)
  idempotently.

## [1.6.42] - 2026-11-07
### Added
- **Snowflake query execution timeout.** The connector bounded the *login* but not the running
  query, so a runaway or heavy statement could hang the request indefinitely. Execution is now
  bounded too (default 120s, overridable per connection via `query_timeout_ms`): on expiry the
  statement is cancelled server-side via `stmt.cancel()` and the request rejects with a clean
  `Snowflake query timed out after <n>ms` instead of hanging.

## [1.6.41] - 2026-11-07
### Fixed
- **Snowflake large-result handling.** The connector streamed nothing — it buffered the entire
  result set into memory and sliced to the row cap after, so a `LIMIT 5` over a huge table still
  pulled the full result first (seconds of latency, OOM risk at scale). It now streams rows
  (`streamResult`) and stops at the cap, fetching no further pages. Found by the live B4 probe.

## [1.6.40] - 2026-11-07
### Fixed
- **Snowflake read-only guard hardening.** Beyond DML/DDL/`COPY INTO`/stage-file commands, the
  guard now also blocks procedural/session/privilege statements — `CALL` (stored procedures),
  `EXECUTE [IMMEDIATE|TASK]`, anonymous `BEGIN`/`DECLARE` scripting blocks, `USE`, `GRANT`/`REVOKE`
  — and smuggled **multi-statements** (`SELECT 1; DROP TABLE t`), while still allowing a single
  terminated/commented SELECT and columns named like the verbs.
- **Snowflake result types.** NUMBER is now fetched as a string and converted back only when
  lossless, so high-precision `NUMBER(38,0)` keys/counters no longer silently lose precision
  (`…e+37`). `VARIANT`/`OBJECT`/`ARRAY` serialise to a single JSON-string cell instead of
  `[object Object]`, and `BINARY` renders as a hex string.

### Added
- **Snowflake cross-database tables.** A connection's *Schema* may now be a cross-database
  `DATABASE.SCHEMA` (not just `SCHEMA`); introspection reads that database's `INFORMATION_SCHEMA`
  and emits 3-part `DATABASE.SCHEMA.TABLE` keys so the generated Cube `sql_table` resolves across
  databases (same approach as the BigQuery cross-project fix). Same-database connections unchanged.

## [1.6.39] - 2026-11-07
### Fixed
- **Snowflake read-only guard: block `GET` (and `LIST`/`REMOVE`).** The stage file-transfer
  commands are statement-leading and were not all caught by the DML/DDL keyword list — `GET`
  (which downloads a stage file to the client, a data-exfiltration path) slipped through and
  executed. All of `GET`/`PUT`/`LIST`/`LS`/`REMOVE`/`RM` are now blocked by their leading verb;
  `GETDATE()` and columns like `get_total` are unaffected. Found by the live Snowflake battery.
- **Snowflake Cube serving with key-pair auth.** The Cube `driverFactory` passed the private-key
  PEM as a *password*, so the Snowflake driver attempted password auth on every pre-aggregation
  refresh — which fails and, after a few retries, temporarily locks the Snowflake user. The
  datasource map + `driverFactory` now emit `authenticator: SNOWFLAKE_JWT` + the inline
  `privateKey` for `auth_mode='keypair'` (password auth unchanged). Also found by the live battery.

### Verified
- Snowflake connector **live-verified against a real Snowflake account** (key-pair / JWT auth,
  TPC-H sample data): connection test (Snowflake 10.40.103), scalar/aggregate reads, NUMBER +
  DATE decode, and the read-only guard (DML/DDL + `COPY INTO`/`PUT`/`GET`). Wired into chat +
  agent tools and introspection. Cube serving fix above verified at unit level; live re-check
  pending (the pre-fix attempt locked the trial user).

## [1.6.38] - 2026-11-06
### Added
- **BigQuery nested / repeated types.** Query results now flatten `STRUCT`/`RECORD` and
  repeated `ARRAY` columns into a single readable JSON cell (recursively unwrapping typed-scalar
  leaves), instead of rendering `[object Object]` and breaking charting. Typed scalars
  (TIMESTAMP/DATE/…), NUMERIC, GEOGRAPHY and JSON are unchanged.

### Changed
- **Partitioned, incremental Cube pre-aggregations.** The generated day-grain rollup is now
  `partition_granularity: month` with an `incremental` refresh over a 7-day `update_window`, so
  the hourly refresh rebuilds only recent partitions rather than full-scanning the whole source
  table — a real cost reduction on large warehouse tables (BigQuery/Snowflake/Redshift). Append-
  mostly time series only; schema drift still forces a full regenerate via the fingerprint gate.

## [1.6.37] - 2026-11-06
### Added
- **BigQuery cross-project tables.** A BigQuery connection's *Default dataset* may now be a
  cross-project `project.dataset` (not just a bare `dataset`), for the common enterprise split
  where data lives in a separate project from the compute/billing project. Introspection reads
  the data project's `INFORMATION_SCHEMA` and emits 3-part `dataProject.dataset.table` keys, so
  the generated Cube `sql_table` references the table in the form BigQuery resolves across
  projects. Jobs still bill to the connection's project; the service account just needs read
  access on the data. Same-project connections are unchanged (2-part `dataset.table`).

### Verified
- BigQuery warehouse connector + Cube serving **live-verified against real BigQuery** (service
  account, sandbox project): connection test, scalar/aggregate/cross-project-public reads, typed
  scalar flattening, read-only guard (DML/DDL/`EXPORT DATA`), and `probeCubeServing = ok` for
  both a scalar probe and a monthly time-series.
- Databricks connector **live-verified against a real serverless SQL warehouse**: connection
  test, scalar/aggregate reads over `samples.nyctaxi`, Arrow decimal/timestamp decoding, and the
  read-only guard (DML/DDL/`INSERT OVERWRITE`/`COPY INTO`). Wired into chat + agent tools and
  introspection; intentionally not a Cube serving target.

## [1.6.36] - 2026-11-06
### Added
- **Cube serving for cloud-warehouse sources.** The datasource map
  (`buildDatasourceMap`) and the Cube `driverFactory` now carry warehouse-specific
  driver shapes — **BigQuery** (projectId + service-account credentials, or an
  emulator `apiEndpoint`), **Snowflake** (account / warehouse / role), and
  **Redshift** (Postgres-shaped). This lets pre-aggregations and semantic serving
  run on warehouse sources instead of only the SQL fallback. The sync now also
  reads `schema_name`/`warehouse`/`role`/`auth_mode`. (Databricks stays SQL-only
  for now — its Cube driver is JDBC-based.)

## [1.6.35] - 2026-11-06
### Fixed
- Build: externalize `@databricks/sql` (ships a native kernel binary) and
  `snowflake-sdk` from the Next.js server bundle via webpack externals, so the
  build doesn't try to parse their native `.node` files. Found by the P5 CI build.

## [1.6.34] - 2026-11-06
### Added
- **Databricks** SQL warehouse as a queryable source (cloud-warehouse connectors,
  phase 5). `@databricks/sql` driver (`lib/databricks.ts`) wired across all four
  dispatch points; PAT auth; workspace host + `http_path` + catalog/schema config;
  bounded connect timeout. Spark SQL dialect hint; SQL-guard blocks
  `INSERT OVERWRITE` / `COPY INTO` + DML/DDL; read-only allowlist
  (SELECT/WITH/SHOW/DESCRIBE). Connection-form fields. Unit-tested; **live
  validation pending a Databricks workspace**. This completes the warehouse set
  (Redshift, Azure/Synapse/Fabric, BigQuery, Snowflake, Databricks).

## [1.6.33] - 2026-11-06
### Fixed
- Snowflake: bound the connection attempt with an explicit timeout
  (`connect_timeout_ms`, default 15s) and tear down the socket on expiry.
  `snowflake-sdk` otherwise retries an unreachable account for a very long time,
  hanging the request. Found by the P3 battery.

## [1.6.32] - 2026-11-06
### Added
- **Snowflake** as a queryable source (cloud-warehouse connectors, phase 3).
  `snowflake-sdk` driver (`lib/snowflake.ts`) wired across all four dispatch points;
  **password** and **key-pair (JWT)** auth; account / warehouse / role config
  (migration `031` adds `warehouse`, `role`, `http_path`). Snowflake dialect hint;
  SQL-guard blocks `COPY INTO` (stage / cloud-storage exfiltration) and DML/DDL;
  read-only allowlist. Connection-form fields. Unit-tested; **live validation
  pending a Snowflake trial** (no emulator exists).
### Changed
- Add `@databricks/sql` dependency (used by the upcoming Databricks connector, P5).

## [1.6.31] - 2026-11-06
### Fixed
- BigQuery emulator mode (`auth_mode='none'`): attach a no-network stub auth client
  so the emulator is reached without a real Google OAuth token exchange (previously
  failed with `invalid_grant`). Service-account mode unchanged.

## [1.6.30] - 2026-11-06
### Fixed
- Build: sync `package-lock.json` for `@google-cloud/bigquery` (P4). The image
  builds with `npm ci`, which requires the lock in sync; adding the dependency to
  `package.json` alone failed the build.

## [1.6.29] - 2026-11-06
### Added
- **Google BigQuery** as a queryable source (cloud-warehouse connectors, phase 4).
  New `@google-cloud/bigquery`-backed driver (`lib/bigquery.ts`) wired across all
  four dispatch points (chat, introspection, Query Builder, connection test).
  Supports **service-account JSON** auth and an **emulator / no-auth** mode
  (`apiEndpoint` override + throwaway signing key). GoogleSQL dialect hint; the SQL
  guard blocks `EXPORT DATA` (GCS exfiltration) and DML/DDL; read-only allowlist
  entry. Field mapping onto the shared row: `database_name`=projectId,
  `schema_name`=default dataset, `password_enc`=SA JSON, `host`=apiEndpoint,
  `auth_mode`=`service_account`|`none`. Connection-form fields added. Unit-tested;
  live battery via the open-source `bigquery-emulator`.

## [1.6.28] - 2026-11-06
### Fixed
- P2 schema: add `auth_mode` / `tenant_id` via a numbered migration
  (`030_mssql_entra_auth.sql`) so **existing** installs get the columns. They were
  first added only to `setup.ts`'s fresh-install block, which does not re-run on
  live databases — schema changes must go through `migrations/` + `runMigrations`.
  Caught by the P2 live battery (connection create → "no column named auth_mode").

## [1.6.27] - 2026-11-06
### Added
- **Microsoft Entra ID (Azure AD) service-principal auth** for the SQL Server
  family, enabling **Azure SQL Database, Azure Synapse** (dedicated SQL pool) and
  **Microsoft Fabric's** Warehouse/Lakehouse SQL endpoint as sources (cloud-
  warehouse connectors, phase 2). Fabric/Azure/Synapse all speak TDS, so they
  reuse the `mssql` driver and differ only in auth. New `auth_mode` (`sql` |
  `entra_sp`) and `tenant_id` columns; a shared `buildMssqlConfig` helper now backs
  every mssql query/test path (tedious runs the client-credentials token exchange
  natively — no manual token flow); connection-form auth selector with Client ID /
  Client secret / Tenant ID fields; TLS forced on for Entra. Unit-tested; the TDS
  path is live-tested against SQL Server. Live Entra validation pending an Azure
  tenant.
### Changed
- De-duplicated three near-identical inline mssql configs into `buildMssqlConfig`.

## [1.6.26] - 2026-11-06
### Fixed
- Redshift: wire the dialect through the remaining query paths found by the live
  battery — the Query Builder executor (`/api/query-runner`, which enforces reads
  via a `BEGIN READ ONLY` transaction) and the connection-test/health path
  (`/api/connections`). Previously only the chat/agent path (`queryDatabase`) and
  schema introspection knew the dialect, so Query Builder and Test Connection
  returned "Unsupported dialect: redshift". Updated the supported-dialects error
  message too.

## [1.6.25] - 2026-11-06
### Added
- **Amazon Redshift** as a queryable database source (cloud-warehouse connector, phase 1). Redshift speaks the PostgreSQL wire protocol, so it reuses the existing `pg` driver for both query execution and schema introspection. Added: `redshift` dialect routing, a read-only allowlist entry, a Redshift SQL dialect hint for the model, a connection-form option (default port 5439), and SQL-guard rules blocking `UNLOAD` (S3 export) and `SELECT … INTO` (table materialisation). Cube already recognises the dialect.

## [1.6.24] - 2026-11-06
### Changed
- Refreshed chat and agent UI icons for a cleaner, consistent monochrome set:
  - Agent/bot mark redrawn (rounded head, tick eyes, side ears) and the agents-list avatar is now monochrome (neutral box + muted line icon) instead of a filled accent square.
  - Folder expand/collapse caret is a drawn line chevron, replacing the raw unicode `▶`/`▼` glyph.
  - Sidebar new-chat control uses an SVG plus (consistent weight with the rest).
  - Sidebar-collapse button is borderless and larger.
  - Crisper composer send arrow.

## [1.6.23] - 2026-11-03
### Changed
- Theme palette revisions (matching the earlier design mock-ups):
  - Renamed the two brand-named themes — **Atlassian → Classic**, **Ramp → Graphite**.
    A previously-saved "ramp" preference migrates to "graphite" automatically.
  - **Editorial** now uses its intended **deep-green accent (#1f5e4b)** instead of the
    red used in 1.6.21; red stays only as Editorial's error/danger colour. Dark mode
    pairs it with a lighter green (#5bbf96).

## [1.6.22] - 2026-11-03
### Changed
- Agents list is now a **table** (Agent · Status · Trigger · Sources · Actions) instead
  of the card grid — denser and cleaner, with the goal truncated to one line per row,
  Run now / Manage inline, and horizontal scroll on narrow screens.

## [1.6.21] - 2026-11-03
### Added
- **Theme (colour palette) selection** is back in Settings → Customization, re-enabling
  the per-device palette axis (saved in `localStorage`, restored pre-hydration so there's
  no flash). Two new palettes alongside the Atlassian default:
  - **Editorial** — warm paper canvas, near-black ink, serif headings, squared corners.
  - **Ramp** — crisp near-white, mono-black ink, signature lime accent, soft rounded corners.
  Each palette redefines the **full 35-token colour set** for both light and dark (verified
  by a coverage check), so it applies as consistently as the Atlassian theme — nothing
  falls back. Radii and fonts are tuned per palette; the admin font override still wins.

## [1.6.20] - 2026-11-02
### Changed
- 3rd party connectors tab: removed the "Airbyte — non-SQL sources" heading and the
  "No connector for your source?" label; the **Build one with AI** action is now
  right-aligned (alongside "+ Connect Airbyte" when no instance is connected). The
  Enterprise "AI custom connectors" card is unchanged for Airbyte Cloud instances.

## [1.6.19] - 2026-11-01
### Changed
- Renamed two Data sources sub-tabs: **API connections → API**, and the Airbyte tab
  → **3rd party connectors** (the Airbyte engine naming stays inside the section). Tab
  ids are unchanged; labels only.

## [1.6.18] - 2026-11-01
### Changed
- **Airbyte is now its own sub-tab** under Settings → Data sources, in line with
  Databases / API connections / File servers / MCP servers / Prism — instead of being
  appended to the bottom of the Databases tab. (New `TabAirbyte.tsx`; the Airbyte
  section + its instance/pipeline/connector UI moved out of `TabDatabases.tsx`.)
- Removed the "For SAP, Salesforce, ERP, SaaS APIs and other systems with no direct
  SQL interface…" descriptive paragraph from the Airbyte section. The Databases-tab
  subtitle now points to the Airbyte tab rather than "Airbyte below".

## [1.6.17] - 2026-11-01
### Changed
- **Data dictionary field list is now virtualized (windowed).** Using
  `@tanstack/react-virtual`, only the rows actually on screen (plus a small overscan)
  are mounted, with dynamic height measurement so variable-height rows — a row grows
  when you assign it a role — reposition correctly. This removes the interim 300-row
  render cap from 1.6.16: a source with thousands of fields now scrolls smoothly with
  every field present. Search and filters still narrow the set.

## [1.6.16] - 2026-11-01
### Changed
- Removed the redundant light/dark toggle from the Settings sidebar footer — theme
  is set in Settings → Customization (same rationale as its earlier removal from the
  main app sidebar).
- **Data dictionary is now a full-page view, not a centered dialog.** A source can
  have thousands of fields, which the pop-up couldn't accommodate. It now takes over
  the viewport with a sticky toolbar (Analyze / Add / filters / Save stay visible
  while scrolling), a **field search** box, a "← Back" affordance, and a 300-row
  render cap (with a "showing 300 of N — narrow with search/filters" note) so
  large-schema sources stay responsive.

## [1.6.15] - 2026-11-01
### Changed
- Databases-tab semantics badge now uses three plain designations and no longer
  names the engine in the UI: **⚠ Semantics unverified**, **⚠ Verified · unservable**
  (with a humanized reason in the tooltip — e.g. "unsupported database type",
  "schema changed since the last scan", "no verified numeric measure to serve" —
  rather than internal codes like `cube-http-400`), and **✓ Servable**. Internal
  field/API names are unchanged; this is UI copy only.

## [1.6.14] - 2026-11-01
### Added
- **Cube serving-readiness probe.** A verified semantic model is necessary but not
  sufficient for a source to be servable through Cube — the cube must also compile and
  Cube must connect to the source with its own driver and build the pre-aggregation
  (the SQL-Server `server` and MySQL-8 auth failures were exactly this, and dashboards
  fall back to SQL silently when it happens). After a verify/save — and on demand via a
  re-check affordance — Mosaic now issues one trivial Cube query against the generated
  cube and records whether it actually served. The Databases tab now shows three states
  instead of a blanket "✓ Semantics": **⚠ Semantics** (not verified), **✓ Cube-serving**
  (verified *and* proven servable through Cube), or **⚠ Cube unreachable** with the
  reason (verified but Cube can't serve it — dashboards still return correct values via
  SQL fallback, just without acceleration/BI exposure). Turns the badge from a model
  claim into an auditable, proven guarantee, and surfaces connect/compile/driver
  failures at setup time rather than silently at query time.
  - New: migration `029_cube_readiness.sql` (`semantic_sources.cube_serving` /
    `cube_reason` / `cube_checked_at`), `lib/cube-readiness.ts` (reuses the dashboard's
    exact `planCubeRouting` + `loadViaCube` path), `GET /api/semantic?view=cube-readiness`,
    and the three-state pill in Settings → Data sources → Databases.

## [1.6.13] - 2026-11-01
### Fixed
- **Cube serving for SQL Server sources.** The Cube `driverFactory`
  (`docker/cube/cube.js`) returned `host` for every dialect, but Cube's SQL
  Server driver (tedious) reads `server` and ignores `host` — so every MSSQL
  pre-aggregation build died with `The "config.server" property is required`
  and panels silently fell back to SQL (`engine_reason=cube-http-400`). The
  factory now maps `host`→`server` for `mssql`/`sqlserver` and passes
  `options.encrypt`/`trustServerCertificate`. Postgres and MySQL are unaffected
  (they read `host`).
- **Cube serving for MySQL 8 sources.** Cube's bundled MySQL driver uses the
  legacy `mysql` package, which cannot authenticate against MySQL 8's default
  `caching_sha2_password` (`ER_NOT_SUPPORTED_AUTH_MODE`) — Mosaic's own
  introspection uses `mysql2` and is unaffected, which masked the gap. The demo
  harness MySQL server now uses `mysql_native_password` (the standard setting
  for broad BI-tool/Cube connectivity against MySQL 8); for real MySQL 8
  sources, the connection user must likewise use `mysql_native_password` for
  Cube to serve (Mosaic's SQL pipeline works either way).
- Test harness: the demo Postgres connection now introspects the `plant` schema
  (its seed puts tables there), not `public` — otherwise Mosaic saw no tables.

### Verified
- End-to-end proof that Cube serves correct, routed data for **all three**
  Cube-supported harness dialects. For Postgres, MySQL and SQL Server, a
  verified model → generated cube → dashboard panel routes `engine=cube` with a
  daily total matching ground truth computed directly against the source DB
  (323867 / 139468 / 93). Reproducible via `scripts/test/cube-harness-multi2.mjs`.

## [1.6.12] - 2026-11-01
### Fixed
- **Cube schema generation for non-`public` database schemas.** Object keys for a
  table in a non-public schema are `schema.table.column` (e.g.
  `plant.production_runs.units_produced`), but the generator and query planner
  split on the *first* dot — treating the schema as the table, emitting
  `sql_table: \`plant\`` and column refs like `production_runs.units_produced`, so
  Cube failed to compile the cube and dashboard panels fell back to SQL with
  `engine_reason=cube-http-400`. Now both split on the *last* dot (and table-level
  rows are skipped by role, not dot-count), so Cube routing works for
  schema-qualified tables. Public-schema tables are unaffected (one dot = same
  result). Found via the test harness, whose Postgres uses the `plant` schema.

## [1.6.11] - 2026-10-31
### Changed
- Removed cost/spend figures from the Agents UI — the per-run cost in the run
  view, the "Spend" stat tile, and the per-run cost column in Recent runs. (The
  `Max cost` guardrail stays as a runaway-protection budget cap.)

## [1.6.10] - 2026-10-31
### Changed
- Removed the dark/light theme toggle from the sidebar user block (both the main
  app shell and the chat sidebar). Theme is controlled from Settings →
  Customization, so the duplicate control is gone.

## [1.6.9] - 2026-10-31
### Added
- **Harness images mirrored to GHCR + shipped with the installer.** The demo
  harness now pulls its data-store images from `ghcr.io/ankurisb/mosaic-demo:*`
  (digest-pinned) instead of Docker Hub/mcr/quay — the one registry every box
  already authenticates to, so pulls are reliable and work air-gapped. Produced
  by `.github/workflows/mirror-demo-images.yml` (run via a `mirror-demo-*` tag).
  The installer (`build-mac.sh`/`build-win.bat` → `deploy/`) now stages
  `docker-compose.demo.yml`, `test-data/`, and `mosaic-harness.sh` onto every
  host, so "Add test harness" works with no manual copy.
- **`mosaic-harness.sh on|off|status`** — one-command control of the demo
  profile (includes the host override file; never reconciles the main stack).
### Changed
- **S3 harness source now uses adobe/s3mock** instead of MinIO, which restricted
  its image distribution in 2025 (Docker Hub repos removed; quay.io now requires
  auth). s3mock is an in-memory S3 API mock — it auto-creates the `mosaic-test`
  bucket, ignores auth, and is seeded with the sample files via unsigned PUTs.
  The S3 connection endpoint is `http://s3mock:9090` (path-style). All 8 harness
  sources are back in the default bring-up.

## [1.6.8] - 2026-10-30
### Added
- **Deregister the test harness.** The Data sources "Test data harness" card is now
  stateful — it shows a Registered·N/8 vs Not-registered badge and a **Deregister**
  button that removes the harness connections (6 databases + 2 file servers) so their
  demo data is no longer used by chat, the semantic layer, or queries once real sources
  are added. Idempotent; mirrors the normal connection-delete teardown (invalidate
  schema + resync Cube map). Re-add anytime.
- **Guided container on/off.** The card shows copyable `up`/`down` commands for the demo
  compose profile. By design Mosaic does not drive Docker from the web app (the app
  container has no docker.sock); container lifecycle stays an auditable host command, and
  per-source green/red health in the sources list reflects whether the containers are up.

## [1.6.7] - 2026-10-30
### Added
- **Test data harness (admin).** Settings → Data sources now has an "Add test harness"
  card that registers the full demo estate as real connections in one click: Postgres
  (plant ops), MySQL (ERP), SQL Server (CMMS), InfluxDB v1 (telemetry), MongoDB (event
  logs) and Elasticsearch, plus SFTP and S3/MinIO file drops. Registration is admin-only
  and idempotent (existing sources, matched by label, are left untouched).
- **`docker-compose.demo.yml` overlay.** Optional `demo` compose profile that runs those
  eight harness services (seeded from `test-data/`) on Mosaic's own `mosaic-net`, reachable
  by service name. Bring it up with
  `docker compose -f docker-compose.yml -f docker-compose.demo.yml --profile demo up -d`.
  Services publish no host ports and stay dormant unless the `demo` profile is selected.
  The registered connections only go green once this profile is running.

## [1.6.6] - 2026-10-30
### Changed
- Login "Mosaic" wordmark sized to 20px to match the in-app left-nav wordmark (was 22px).

## [1.6.5] - 2026-10-30
### Changed
- Mobile app-bar title for Digests now reads "Digests" (was "Reports") and the Chats
  app-bar reads "Chats" (was "Mosaic").
- Login page: removed the trailing "\xb7 ugx.ai" from the "Sign in to continue" line, and
  replaced the footer "ugx.ai" text with the UGX.AI wordmark logo (small; rendered via
  CSS mask so it takes the theme colour and works in light and dark).

## [1.6.4] - 2026-10-30
### Fixed
- Dashboard toolbar on mobile: the time/device/refresh controls ran off the right
  edge and were unreachable. The toolbar now wraps onto multiple rows on phones (and
  the inner time-window group wraps too), so every control stays visible; desktop is
  unchanged (single 52px row).

## [1.6.3] - 2026-10-30
### Changed
- Dashboard view: moved the dashboard title out of the cramped top toolbar into its
  own row at the top of the dashboard body, so long titles have room (the toolbar
  keeps the back link + time/device/refresh controls).

## [1.6.2] - 2026-10-30
### Fixed
- **Page content / tables now scroll on mobile.** The per-page scroll regions hit
  the flexbox `min-height:auto` trap (and Agents had no scroll region at all), so
  content taller than the viewport overflowed AppShell's `overflow:hidden` main area
  and was clipped with no way to scroll — most visible on the Agents → Report list.
  Added `flex:1 / min-height:0 / overflow-y:auto` to the content regions on Agents,
  Dashboards, Digests and Rules (all sub-views), and swapped the Dashboards/Rules
  `min-height:100vh` wrappers to `flex:1 / min-height:0` so the scroll chain holds.

## [1.6.1] - 2026-10-30
### Fixed
- PageHeader: keep the primary action pinned top-right at medium widths (let the
  title column flex and the subtitle wrap) instead of wrapping the button below.

## [1.6.0] - 2026-10-30
### Changed
- **Consistent page headers across every section.** Agents, Dashboards, Digests,
  Query Builder, Rules and Assets had drifted into three different breadcrumb styles,
  serif vs sans titles, pill vs underline tabs and varied button placement. They now
  all use a shared `PageHeader`: a surface band with the page title + one-line
  subtitle on the left, primary actions on the right, and underline tabs below for
  tabbed pages. Breadcrumbs removed (the sidebar already shows location); Agents'
  pill tab-toggle is now an underline tab like the rest.

### Added
- `PageHeader` component (`components/PageHeader.tsx`) with `hbtnPrimary` /
  `hbtnSecondary` action-button styles, documented in DESIGN_SYSTEM.md.

## [1.5.5] - 2026-10-29
### Changed
- **Larger, more readable navigation on mobile.** The main rail, the Chats-view
  sidebar nav, the Settings menu, and conversation rows used desktop-density labels
  (~12–13px) that were hard to read on phones even at the Large display size. On
  mobile they now render at ~15px with taller touch targets.

## [1.5.4] - 2026-10-29
### Fixed
- **Large/Small "display size" no longer makes the whole app scroll and push the
  sidebar footer off-screen.** Those settings zoom `<body>`, which scaled the
  `height:100dvh` app shells past the real viewport (e.g. 768px → 883px at Large).
  Full-height shells now use `--app-vh` = `100dvh ÷ zoom`, so they fit the viewport
  after zoom and the sidebar footer (user / settings / theme) stays pinned. Completes
  the footer fix started in 1.5.3.

## [1.5.3] - 2026-10-29
### Changed
- **Global nav order** is now Chats · Agents · Dashboards · Digests · Query Builder ·
  Rules · Assets, consistently in both the main app rail and the Chats-view sidebar.
- **Softer primary buttons.** Button labels are medium weight (500) instead of bold,
  so filled blue buttons like "Run now" are easier on the eyes.

### Fixed
- **Sidebar footer (user / settings / theme toggle) no longer scrolls out of reach at
  large font size.** The conversation list had the flexbox `min-height: auto` trap,
  which let it grow and push the pinned footer below the viewport; both sidebars now
  set `min-height: 0` so the middle scrolls and the footer stays put.

## [1.5.2] - 2026-10-29
### Fixed
- **Chats sidebar nav was missing Assets and Agents.** The chat view renders its own
  sidebar, whose primary-nav list had drifted from the main app rail (`AppShell`).
  Added Assets and Agents so the nav is identical in both — Agents is now reachable
  from the Chats view.

## [1.5.1] - 2026-10-29
### Removed
- **Theme (palette) selector.** With the Atlassian-style theme now the single Mosaic
  look, the Fluent/Aubergine palette picker in Settings → Customization is gone, along
  with the Fluent/Aubergine token blocks in `globals.css` and their chart series. The
  theme system is now a single family with light/dark only.
- Any palette a user had previously selected is cleared on load, so everyone lands on
  the default theme (no one stranded on a removed look). The light/dark toggle is
  unchanged.

## [1.5.0] - 2026-10-29
### Changed
- **UI refresh — default theme now follows the Atlassian Design System.** The default
  `mosaic` palette is re-skinned app-wide: neutral `#f4f5f7` canvas, white surfaces, ADS
  brand blue (`#0052cc` light / `#579dff` dark), crisp 3–4px corners, ADS two-part
  elevation shadows, and ADS success/danger/warning/discovery status families. Full light
  **and** dark token sets — the existing theme toggle and Fluent/Aubergine palettes are
  unchanged.
- Headings and the "Mosaic" wordmark are now sans (ADS system stack) instead of serif;
  `--font-serif` points at the same air-gap-safe system stack. No web font is downloaded.
- Dashboard chart series (`SERIES_MOSAIC`), theme-selector swatches, and the palette
  description updated to match the new default.

### Added
- **`DESIGN_SYSTEM.md`** — canonical design-system spec (token tables for light/dark,
  component patterns, do/don't, air-gap font policy) so future development stays on this UI.
  `CLAUDE.md` now points at it and mandates token-only styling.

## [1.4.5] - 2026-10-29
### Security
- **Custom tools no longer follow HTTP redirects.** The SSRF guard vets the initial URL; a
  public endpoint that 302-redirected to `169.254.169.254` / a private host would otherwise have
  been followed. Redirects are now refused (`redirect: 'manual'`, 3xx → error). Found in an
  adversarial review of Phase E.
- **Running an agent is now admin-only.** `POST /api/agents/[id]` (manual run) and
  `/api/agents/[id]/stream` previously accepted any signed-in user; a non-admin could trigger
  runs of an admin-authored agent (executing its tools/data access and incurring cost). Both now
  require admin, consistent with the rest of the builder.
- **Eval cases are admin-only to read** (`GET /api/agents/[id]/evals`) — was readable by any
  signed-in user.
- **Guardrail caps are clamped on create/edit** (`clampGuardrails`, ceiling
  200 steps / 300 tool-calls / 30 min / $10; NaN/negative → default), so a mistyped or malicious
  cap can't drive a runaway run. The AI-assisted paths already clamped tighter.
### Verified (adversarial)
- Source scoping holds under direct prompt injection: an agent told to "ignore scoping" and query
  an out-of-scope connection attempted it and was blocked server-side (out_of_scope) with no data
  leak — the boundary is on the tool executor, not the prompt.
- `query_database` is allowlist-restricted (SELECT/WITH/EXPLAIN + dialect reads) with an anti-exfil
  guard; the sandbox DB is opened read-only. Non-admin is correctly rejected (403) on every
  mutating agent/custom-tool/eval/version/evolve/preview endpoint.

## [1.4.4] - 2026-10-29
### Added
- **Custom tool authoring (Phase E).** Admins can register a **custom HTTP tool** — a named
  capability with a URL template, method, optional headers/body, and a small input schema — and
  attach it to agents from the builder (a "Custom tools" section with a register-and-attach form).
  The runner exposes attached tools to the model and executes them. This widens the trust
  boundary, so it is the most locked-down surface:
  - **read-only by default** — a read-only tool may only issue GET/HEAD; a write tool must be
    explicitly marked and is then gated behind the same write-approval guardrail as built-in writes
    (and is excluded entirely from read-only runs and from orchestrated sub-agents).
  - **every call is SSRF-checked** (no loopback / link-local / cloud-metadata / private hosts).
  - the tool name must be a safe slug and cannot collide with a built-in tool.
  - Executor + validation in `lib/custom-tools.ts` (12 unit tests) + 3 runner-dispatch tests;
    storage in `custom_tools`, agent attachment via `agents.custom_tool_ids` (migration 028).

## [1.4.3] - 2026-10-29
### Added
- **Eval harness (Phase D).** Agents can now carry saved **eval checks** — each a name, optional
  prompt override, the substrings the result should contain, and whether the run must succeed.
  A new Evals section in the builder lets you add/remove checks and **Run evals**, scoring each
  case PASS/FAIL deterministically with an overall suite score. `POST /api/agents/[id]/evals/run`
  runs every case safely (persist:false, read-only forced) and accepts a proposed-config
  `override`, so an AI-proposed evolution can be **regression-tested before it's published** —
  evolution becomes measured, not vibes. Cases, scoring in `lib/agent-eval.ts` (9 unit tests),
  storage in `agent_evals` (migration 027, both dialects).

## [1.4.2] - 2026-10-29
### Added
- **Event-trigger engine (Phase C).** Agents can now run **on an event**, not just manually or
  on a schedule. A new **On event** trigger in the builder watches a data source: pick a
  database, a query that returns the value to watch, a field, an operator and a threshold, a
  row-match mode (first/any) and a cooldown. The scheduler evaluates it every minute and fires
  the agent **once on a false→true transition** (edge-triggered — not every minute it stays
  true), re-arms when the value returns to normal, and a cooldown suppresses rapid re-fires
  (anti-flap). Event agents run as their creator, same as scheduled ones.
- Edge state persists on `agents.last_event_state` / `last_event_at` (migration 026, both
  dialects); editing the condition or trigger re-arms the edge. `event_condition` is now
  accepted on PATCH (was create-only).
- Decision + evaluation logic extracted to `lib/agent-events.ts` with 9 unit tests
  (rising-edge fire, no re-fire while true, re-arm on false, cooldown anti-flap, threshold
  evaluation, graceful tool-error handling).

## [1.4.1] - 2026-10-29
### Added
- **Live run streaming (Phase B).** Running an agent now streams its activity over SSE
  (`POST /api/agents/[id]/stream`) instead of a blank synchronous wait. For an orchestrated
  agent the builder shows the lead's plan and each **sub-agent live** — queued → running (with the
  tool it's calling) → done (with its finding) — plus a running tool-call count and a
  "synthesising…" phase; single-mode runs stream their tool activity. A 10s heartbeat keeps the
  connection warm through long model-call windows (mirrors the chat SSE); falls back to the
  synchronous run if the stream is unavailable.
- The runner's `emit()` now fires in both modes (`run_started`, `plan`, `subagent_status`,
  `subagent_result`, `reason`, `tool`, `result`, `synthesizing`, `run_done`).

## [1.4.0] - 2026-10-29
### Added
- **Multi-agent orchestration (Phase A).** An agent can now run in **Orchestrated** mode:
  it acts as a *lead* that decomposes its goal into independent sub-tasks, runs them as
  **read-only sub-agents in parallel**, and synthesises one answer — the same lead → fan-out →
  synthesis pattern the chat's deep-research/diagnose already use, now available to any saved
  agent. Set it in the builder's new **Execution** section (Single / Orchestrated + a
  max-sub-agents cap, 1–8). The Manage header shows the mode.
- Sub-agents inherit the creator identity (**run-as-creator**) and the agent's **source
  scoping** (a pinned agent's sub-agents stay pinned), and are **read-only by construction**
  (write tools stripped), so an orchestrated run never pauses for write approval.
### Changed
- **Guardrails are now a shared FLEET budget in orchestrated mode.** The agent's
  max_steps / max_tool_calls / max_minutes / max_cost_usd bound the *whole* fan-out (lead +
  all sub-agents + synthesis), never per sub-agent. The tool-call cap is reserved atomically
  so parallel sub-agents can't collectively overshoot it; when a cap trips mid-run the agent
  still synthesises from the partial findings (nothing that ran is lost).
- Test-run (preview) supports orchestrated drafts with a tight 2-sub-agent cap.
- `execution` + `max_subagents` persisted on agents and in every version snapshot (so
  rollback and AI-proposed evolution carry them); both SQLite and Postgres dialects.

## [1.3.182] - 2026-10-28
### Added
- **Schedule an agent from the builder.** The agent builder now has a **Trigger** section:
  Manual (run on demand) or **Scheduled**. Scheduled shows a friendly picker — Frequency
  (hourly / daily / weekday / weekly), Time, and Day — that writes a cron expression, plus an
  advanced cron field with a plain-English description. The schedule is sent on create/edit
  and runs on the existing scheduler (as the agent's creator). The Manage view shows an agent's
  schedule under its name. (Backend already supported trigger_type/schedule; this exposes it.)

## [1.3.181] - 2026-10-28
### Changed
- **Agents page now matches the rest of Mosaic.** Wrapped the `/agents` surface in the
  shared `AppShell`, so it has the left navigation, header and the app's base font like every
  other page (it was rendering bare before).
- **Agent results render as markdown, not a text dump.** The run and Test-run output now use
  the same `ReactMarkdown` + `prose-mosaic` styling as chat (headings, bold, tables, lists in
  the normal font) instead of a raw monospace terminal block. The tool-call trace is demoted
  to a collapsible, theme-aware "Activity" section.

## [1.3.180] - 2026-10-28
### Changed
- **Agents UI: replaced the ✨ sparkle emojis** on "Suggest config" and "Propose improvement"
  with clean stroke line-art icons (a lightbulb for suggest, a trending-up arrow for improve)
  that match the app's icon style and read less generic.

## [1.3.179] - 2026-10-28
### Fixed
- **Agents UI: invisible button text on light-accent themes.** Primary buttons (Run now,
  + New agent, Publish, Accept), the agent-card icon, and selected tool/source chips
  hardcoded `color:#fff` over `var(--accent)`, so on a theme where `--accent` is light
  (e.g. `#f0f0f0`) the white text disappeared. Now use the theme's paired
  `var(--accent-bg)` / `var(--accent-fg)` like the rest of the app, so text contrasts in
  every theme.

## [1.3.178] - 2026-10-28
### Added
- **Agent builder UI** — the `/agents` surface now wires the full frictionless flow to the
  v1.3.172–177 endpoints:
  - **New agent / Builder:** name + plain-English goal → **✨ Suggest config** (AI fills tools +
    guardrails, editable) → tool chips (write tools marked), guardrail inputs, optional data-source
    scope chips, collapsible learnings → **▶ Test run** (read-only preview panel showing steps,
    result, queries-run and the safety note) → **Publish**.
  - **Manage / Detail:** per-agent view with Run, Edit, Pause/Resume; **Continuous evolution**
    panel (**✨ Propose improvement** → current-vs-proposed diff + rationale/changes → Test proposed
    → Accept as new version); and **Version history** with per-version source badges
    (human / ai-proposed-accepted / rollback) and one-click **Roll back**.
  - **Run view:** 👍/👎 feedback after a run (feeds the evolution loop).

## [1.3.177] - 2026-10-28
### Added
- **Continuous evolution — human-approved (config + knowledge).**
  - **Run feedback:** `POST /api/agents/runs/[id] {action:'feedback', rating, note}` records a
    thumbs rating + note on a run (new `rating`/`feedback` columns on `agent_runs`) — the
    signal the evolution loop reads, alongside auto-signals (status, stop_reason).
  - **Propose-improvements:** `POST /api/agents/[id]/evolve` reads the agent's recent runs +
    feedback + current config and proposes an improved version (goal wording, tools, guardrail
    caps, distilled learnings). Constrained like suggest-from-goal (safe tool catalog, clamped
    guardrails) and **never auto-applies** — returns `{current, proposed, rationale, changes}`
    for review + Test-run, then accept via `PATCH {..., evolution_source:'ai-proposed-accepted'}`
    which snapshots a version attributed to the AI proposal.
  - **Knowledge evolution:** a per-agent `learnings` field (new column on `agents` +
    `agent_versions`) is injected into the agent's system prompt each run — accumulated,
    human-approved know-how carried forward without changing the definition. Wired through
    create / edit / rollback / version history.

## [1.3.176] - 2026-10-28
### Added
- **AI suggest-from-goal** — `POST /api/agents/suggest {goal}` proposes a minimal tool set
  + guardrail caps from a plain-English goal, so the builder can auto-fill the config. The
  proposal is constrained: the model may only choose from a curated safe, read-only catalog
  (`check_data_sources`, `query_database`, `run_statistical_analysis`, `render_chart`,
  `combine_sources`, `deep_diagnose`, `web_search`) — hallucinated/unknown names are dropped
  and reported; write/side-effect tools are never suggested; `query_database` always gets
  `check_data_sources` alongside it; guardrails are clamped to a hard ceiling. Config is
  editable and the Test run remains the confirmation gate.

## [1.3.175] - 2026-10-28
### Fixed
- **Agent edit & rollback silently corrupted JSON fields.** The SQLite driver auto-parses
  JSON-looking TEXT columns, so an agent row's `tools`/`guardrails`/`sources` come back as
  arrays/objects. The edit (PATCH) fallback and the rollback both did `String(...)` on those
  values when not re-sent, turning `["a","b"]` into `"a,b"` and guardrails into
  `"[object Object]"`. Both paths now coerce with `JSON.stringify` instead. (Edit bug was
  pre-existing — any PATCH that didn't re-send tools/guardrails, e.g. a rename or pause,
  would mangle them.) Found by the live source-scoping test (rollback produced a bare id
  instead of a one-element array).

## [1.3.174] - 2026-10-28
### Added
- **Per-agent source scoping / pinning.** An agent can carry an optional `sources` list
  (data-source ids). Empty = auto (discover + use any source). When set, the runner scopes
  the agent to those sources via `allowedSources` + `strictSources`, so source-touching
  tools may only target the pinned ids — giving deterministic, auditable behaviour for
  scheduled agents and a guardrail against an agent wandering to the wrong source. New
  `sources` column on `agents` + `agent_versions` (SQLite + Postgres, with ALTERs for
  existing DBs); carried through create / edit / rollback / version history / Test-run.

## [1.3.173] - 2026-10-28
### Added
- **Goal-only agents.** Creating an agent with no explicit tools now defaults to a safe
  read-only toolset (`check_data_sources`, `query_database`, `run_statistical_analysis`,
  `render_chart`) — so a plain-English goal "just works": the agent discovers its own data
  source and queries it, no tool-picking required. `DEFAULT_AGENT_TOOLS` in
  `lib/agent-runner.ts`, shared by create + the Test-run endpoint.
### Changed
- **Scheduled agents run as their creator, not a synthetic admin.** The scheduler now
  resolves `created_by` and runs the agent with that user's identity + role (for tool
  gating, audit attribution and per-user memory); seeded agents (no creator) fall back to
  the system context. Closes the privilege/attribution gap on the scheduled path.

## [1.3.172] - 2026-10-28
### Added
- **Agent versioning + rollback.** Every create / edit / rollback writes an immutable
  snapshot to a new `agent_versions` table (SQLite + Postgres) with source + note +
  attribution; the `agents` row holds the current config. `GET /api/agents/[id]/versions`
  lists history; `POST /api/agents/[id]/versions {version}` rolls back (and records the
  rollback as a new version, so history stays append-only). Foundation for drafts,
  test-before-publish and the human-approved evolution loop. `lib/agent-versions.ts`.
- **Safe "Test run" (preview) endpoint** — `POST /api/agents/preview` runs a draft
  `{goal,tools,guardrails}` with `persist:false` (nothing saved). `read_only` +
  `approve_writes` forced on, side-effect tools (`call_api`/`run_code`/`fetch_url`)
  excluded unless opted in, guardrails clamped to a tight preview ceiling, admin-gated
  with a per-user cooldown, runs as the caller. Returns the evidence (data sources
  consulted + actual queries), not just the prose.
### Fixed
- **Seeded example agents could not find a data source.** Downtime RCA / OEE Watchdog
  shipped without `check_data_sources`, so a live run guessed connection IDs and failed
  (it did fail *safely* — stopped and refused to fabricate an RCA). The seeds now include
  `check_data_sources`, and a one-time migration adds it to existing untouched seed agents.
  Verified live: with the tool, the agent auto-discovers the sandbox and returns a correct
  root-cause analysis. Found during live agent testing.

## [1.3.171] - 2026-10-28
### Fixed
- **Agents API now self-initialises its schema.** On a fresh deploy the
  `agents` / `agent_runs` tables are created by `setupDatabase()`, which was only
  triggered by page loads — so `POST /api/agents` (create) and `POST /api/agents/[id]`
  (run) returned HTTP 500 (`no such table: agents`) until a UI page was opened.
  The list, create, run and fleet-runs routes now call the idempotent, guarded
  `setupDatabase()` themselves, so the agents API works immediately after deploy
  (and seeds the Downtime RCA / OEE Watchdog examples). Found during live agent
  testing on the trial box.

## [1.3.170] - 2026-10-28
### Added
- **Agents (first cut) — user-defined agents that run on Mosaic's own tool-loop
  against the live data layer.** An agent is a saved goal + a scoped tool
  allow-list + guardrails, executed headless (no browser/chat session) like a
  scheduled report.
  - `lib/agent-runner.ts` — reuses `getAiClient` + `TOOLS`/`runTool`, with every
    safe-stop guardrail enforced (step / tool-call / time / cost caps, no-progress
    loop detection, read-only tool filtering, and the write-action approval pause).
    9 guardrail unit tests.
  - `agents` + `agent_runs` tables (SQLite + Postgres), seeded with Downtime RCA
    and OEE Watchdog example agents.
  - API: `/api/agents` (CRUD + run), `/api/agents/runs` (fleet + stats); scheduled
    agents wired into the existing scheduler (guarded, never fails the scheduler).
  - `/agents` surface: tile grid with pagination, run view with step log, fleet
    report.
  - Still first-cut: event triggers, live run streaming (SSE), and the visual
    builder are follow-ups — see `claude/mosaic-test-report-agents.md`.
### Added
- **Rename and sort chats in the left panel.** Each conversation row now has a
  rename action (pencil button, or double-click the title) with inline editing,
  persisted via the existing PATCH endpoint. Added a Sort control (Recent / Oldest
  / A–Z) above the list; a brand-new unsaved chat stays pinned to the top under
  Recent. Search by title was already present.

## [1.3.168] - 2026-10-26
### Changed
- **Tighter, Claude-style chat typography on mobile.** On phones the message body
  goes to 15px with a much tighter line-height (1.8→1.55) and smaller heading
  sizes/margins, so answers read clean and dense instead of sprawling. Desktop
  sizing is unchanged.

## [1.3.167] - 2026-10-26
### Fixed
- **Font & text-size settings now visibly take effect.** Text size scaled only the
  body font-size, but the app sets explicit pixel sizes on most elements, so the
  change barely showed — switched to a proportional `zoom` on the surface (Small 0.9
  / Medium 1 / Large 1.15), which scales the whole UI as a "display size" control
  should. Font family now uses a doubled `:root:root[data-font]` selector (0,3,0) so
  the admin's typeface wins even on the Fluent/Aubergine palettes, which set their
  own font. (Note: "Default" and "System" are both San Francisco on macOS and look
  identical there — Neutral/Serif show the difference.)
### Added
- **Localization & appearance settings (Settings → Customization).** Deployment-wide,
  admin-set, stored encrypted in `kv_settings` — no `.env` edits. Four new capabilities:
  - **Response language** — the language Mosaic answers in (28 options, or "match the
    user"). Injected as a directive into every AI system prompt (chat, RCA/diagnose,
    reports, v1 chat/rca APIs); data values, codes and identifiers are kept unchanged.
  - **Number & date format** — a BCP-47 locale (e.g. en-GB vs en-US vs de-DE) driving
    `Intl`-based formatting; the selector previews the effect live.
  - **Timezone** — IANA zone (full list via `Intl.supportedValuesOf`, curated fallback)
    for rendering timestamps; wired into report generation, replacing hardcoded en-GB.
  - **Units** — metric / imperial, hinted to the model so prose uses the right units.
  - **Font** — system-safe typeface (Default / System / Neutral / Serif) + text size
    (Small / Medium / Large). System-safe only, so it works air-gapped (no web-font
    download). Applied server-side on `<html>` in the root layout (no flash), and
    live-previewed on change without a reload.
  - New helpers `lib/locale.ts` (server: `getLocaleSettings`, `localeSystemDirectives`)
    and `lib/format.ts` (isomorphic `Intl` formatters). Scope is deployment-wide
    (one instance per customer); theme/light-dark stay per-device as before.

## [1.3.165] - 2026-10-26
### Fixed
- **Chat file uploads no longer truncate API specs at 12k characters.** The
  chat-attachment path (`lib/attachments`) still hard-capped each uploaded file at
  12,000 chars (~3k tokens), so a SAP OData `$metadata` or OpenAPI spec was cut to
  its first few entities ("Only what was visible in the first 12,000 characters").
  This was a separate path from the API-ingestion builder (where the cap was
  already lifted). Raised the per-document cap to 200,000 chars and added a
  500,000-char per-message aggregate budget so a full spec goes through intact
  while several large files still can't overflow the context window. Both are
  env-tunable (`CHAT_ATTACHMENT_MAX_CHARS`, `CHAT_ATTACHMENTS_TOTAL_CHARS`); the
  truncation note now only appears for genuinely huge files.

## [1.3.164] - 2026-10-26
### Changed
- **White-label the LLM in customer-facing UI** — replaced visible "Claude"
  references with "Mosaic" across the AI Provider tab, setup checklist, report
  builder, and API-builder help text. The Anthropic API-key label/doc and the
  data-egress disclosure (which names the actual external recipient) are left
  accurate; the egress chip now reads "Anthropic API" without the Claude tag.

## [1.3.163] - 2026-10-26
### Changed
- **AI Provider tab polish** — softened the selected-provider card (subtle accent
  border + faint tint on the surface instead of a solid blue fill that washed out
  the blurb text) and removed the redundant subtitle line.

## [1.3.162] - 2026-10-26
### Added
- **Multi-provider LLM support — Anthropic API, Amazon Bedrock, and Azure AI
  Foundry — configured entirely in-app.** Enterprise customers can now keep every
  prompt and response inside their own AWS or Azure account for data residency,
  without swapping Claude for a weaker on-prem model, and without editing any env
  file.
  - **`getAiClient()` factory** (`lib/models`) — one provider-configured client
    that all ~18 AI call sites now use instead of `new Anthropic()`. All three
    providers speak the same Messages API, so switching is config-only:
    - *Anthropic* — direct, API key.
    - *Bedrock* — `@anthropic-ai/bedrock-sdk`; uses the EC2/ECS **IAM role by
      default** (no secrets stored) with optional static access keys as a fallback.
    - *Foundry* — Anthropic SDK against the Azure resource endpoint, api-key auth.
  - **Provider-aware model resolution** — `getDefaultModelId` / `getFastModelId` /
    `getTopModelId` / `getAvailableModels` return the admin-configured Bedrock
    model ids / Foundry deployment names for the non-direct providers (the live
    Anthropic model list still drives the direct path, unchanged).
  - **`isAiConfigured()`** replaces the old bare `ANTHROPIC_API_KEY` presence
    checks across the chat, v1 (chat/query/rca) and query-builder routes, so the
    no-key paths (Bedrock IAM role, Foundry base URL) are recognised as ready.
  - **Settings → AI Provider** — a new admin tab to pick the provider, enter its
    config (stored encrypted, never in `.env`), and run a live **Test connection**
    (`/api/ai-provider/test`) that makes one tiny real request and returns an
    actionable error on failure. The deployment setup checklist now points here.
  - Fixed a hardcoded Haiku model id in `/api/v1/query` (now uses `getFastModelId`).

## [1.3.161] - 2026-10-26
### Security
- **Pre-customer hardening sprint.** Re-verified the July security review against
  current code and closed the open code-level items:
  - **SMB file-listing command injection (H1)** — switched from a shell string to
    `execFileSync` with an argument array (no shell); config values can no longer
    break out into commands. (`lib/tools`)
  - **Read-only DB enforcement (H3)** — on top of the existing `readOnlyViolation`
    parser (rejects stacked statements + all write/DDL keywords), added a
    driver-level `READ ONLY` transaction for Postgres and MySQL, so the database
    itself rejects any write even if the parser is bypassed. (`query-runner`)
  - **Dependency CVEs (H2)** — both criticals fixed (`next`→15.5.28,
    `fast-xml-parser`→4.5.7) plus `js-yaml`. Residual highs are transitive with no
    upstream fix (puppeteer chain, Next build internals) or `xlsx` (SheetJS CDN
    build, a deploy step) — documented with risk rationale.
  - **AUTH_SECRET (M4)** — boot-time validation warns loudly when a production
    secret is weak or a known placeholder (never crashes on a config typo).
  - **Watchdog docker calls (L2)** — `execFileSync`/`spawnSync` + strict name
    validation instead of shell strings.
  - **Tracked `.env.vercel` (M6)** — untracked and git-ignored.
  - Updated `claude/mosaic-security-review.md` with the current status, residual
    risks, the LLM data-residency approach (Claude via Bedrock / Azure Foundry),
    and a per-customer pre-deployment checklist.
  - (Already fixed earlier and re-verified: C1 unauthenticated SSRF, M1 test-api
    SSRF — both now go through the central `assertUrlSafe` guard.)
### Added
- **Aubergine now has a dark menu with a light page** — the signature workspace-chat
  look. Introduced `--nav-*` tokens (nav background, border, text, muted, hover,
  active) that default to the current light chrome, so Mosaic and Fluent sidebars
  are unchanged, and Aubergine overrides them to a dark aubergine rail (`#3f0e40`)
  with light text in both light and dark modes. Both sidebars — the app shell
  (dashboards/digests/settings/…) and the chat home page (nav, folders, chat list,
  footer) — are wired to these tokens. The search field and pop-over menus stay on
  their own light surfaces. (Fluent keeps a light nav by design, matching its
  reference admin console.)
### Changed
- **Renamed the "Microsoft 365" theme to "Fluent"** (no third-party brand name in
  the UI; internal id `m365` → `fluent` across tokens, chart palette and the
  selector).
- **Fluent's light background is now pure white** (`#faf9f8` → `#ffffff`); secondary
  surfaces keep a faint tint for depth.
### Added
- **New "Aubergine" theme** — a workspace-chat–inspired palette: deep purple accent
  (`#611f69`), clean white surfaces, colourful status/accent highlights, medium
  rounding and a Lato-leaning sans. Light and dark variants, charts included, via
  the same token mechanism. (A dark accent sidebar — the other signature of that
  style — would be a separate structural step.)
### Changed
- **Extended the softer borders app-wide** (follow-up to v1.3.157). The same
  `--border2`→`--border` softening is now applied to the icon buttons and chrome
  controls in the main app shell, Settings, and the database/API/memory tabs
  (new-chat / sidebar-toggle icons, the shared secondary button, connector preset
  chips, the memory and customization segmented toggles, and the settings/database
  icon buttons), so the lighter edges are consistent everywhere. Modal and dropdown
  containers keep their defined edge (elevated surfaces, already separated by a
  larger shadow).
### Changed
- **Softened the chat chrome's borders.** The icon buttons (new chat, sidebar
  toggle, theme toggle), the message input box and its + button, the follow-up
  suggestion pills, and the scope chip used the heavier `--border2` outline on top
  of a drop shadow, which read as a hard dark boundary. Switched these to the
  lighter `--border`, keeping definition without the heavy outline (applies in both
  themes and modes).
### Changed
- **Theme consistency brought to 100% across Mosaic's own UI.** Following the
  Customization/theme-selector prototype, the two remaining gaps are closed so the
  selected theme (Mosaic or Microsoft 365) applies uniformly everywhere:
  - **Charts are now theme-aware.** The series palette and the box-plot / sankey /
    donut semantic colours are driven by a `useChartColors` hook (series set per
    theme family; axis/grid/mean/outlier/whisker read from the live CSS tokens),
    so every chart follows the theme and light/dark mode. M365 gets a Fluent
    categorical palette (blue/teal/magenta/…). (`PanelChart`.)
  - **Hardcoded status colours migrated to tokens** — 238 raw red/green/amber/blue
    hex values across 18 components (TabAnalytics, RulesPage, TabDatabases,
    RcaRenderer, reports, and more) replaced with the `--red/green/amber/blue`
    tokens, with `color-mix` for subtle tinted borders. Brand/connector colours
    (HubSpot, Stripe, SAP, …) and neutrals are intentionally left fixed.
  Embedded Superset dashboards and map tiles keep their own styling (separate
  frames — a hard limit, not a gap). Full suite 503/503.
### Added
- **Customization settings + theme selector (prototype).** New Settings →
  **Customization** tab: light/dark mode as the first setting, then a theme
  selector with live preview swatches — **Mosaic** (default, editorial) and
  **Microsoft 365** (Fluent: blue accent, Segoe typography, squared corners).
- **Two-axis theming.** The theme mechanism now carries an independent *palette*
  axis (`data-palette`) alongside the existing light/dark *mode*, both persisted
  and set pre-hydration to avoid any flash. Because Mosaic's styling is fully
  token-driven (`app/globals.css`), selecting a palette re-skins the whole app
  from one token override block — no per-component changes.
  - Known not-yet-migrated gaps (deliberate, for the prototype): the chart series
    palette (`PanelChart` `COLOURS`) and a handful of hardcoded status colours in
    a few tabs don't follow the palette yet; embedded Superset dashboards and map
    tiles render in their own frames and always keep their own styling.
### Changed
- **Chat attachments now use the MarkItDown markdown converter for document types**,
  so the model reasons over clean Markdown (tables and headings preserved) instead
  of flattened text — better inference. Two gaps closed in the chat extraction path
  (`extractFileText`):
  - **DOCX/PPTX** were extracting raw text via jszip and never touching MarkItDown;
    they now go through the sidecar `/convert` first, falling back to the
    dependency-free jszip extractor only if the sidecar is unavailable.
  - **PDF/HTML/XLSX** already produced Markdown via the sidecar inside
    `parseFileContent`, but `extractFileText` ignored that `content` field and
    JSON-dumped the whole parse result; it now returns the Markdown cleanly.
  CSV/JSON/XML keep their structured parsing (more useful as data); images still go
  to native vision; TXT/MD/LOG are already text. Graceful fallback throughout, so
  attachment handling never hard-depends on the sidecar.
### Added
- **Chat file upload: drag-and-drop.** Files can now be dropped anywhere on the
  chat pane (not only via the + / upload button). A dashed "Drop files to attach"
  overlay appears while dragging; dropping routes through the same `handleFiles`
  pipeline (multi-file, image downscale/HEIC, size/count guards, error chips).
- **Chat shows the files you sent.** The submitted user message now renders the
  uploaded files as chips (image thumbnail or file icon + name) in a horizontally
  scrollable row, so a long list stays on one line and the user has clear
  confirmation the upload landed — previously the files vanished from view on send.
  (`Message.attachments`; recorded on send, rendered in the user bubble.)
### Fixed
- **API ingestion hardening (adversarial audit).** Ran a 33-case adversarial suite
  across the whole ingestion funnel (malformed inputs, degenerate specs, detection
  order, multi-file `$ref`, oversized artifacts, URL building). Three real fixes:
  - **Server template variables are always surfaced.** A templated server whose
    variables ship a *default* (SAP's `https://{host}:{port}/…` with a sandbox
    default) previously baked the default in silently, leaving the user no field to
    point at their own system. Now every `{var}` is surfaced as an overridable
    field carrying its default, while base-URL selection still prefers a fully
    concrete server. (`pickServerBase` / `summarizeOpenApi.serverVariables`.)
  - **The 24 KB truncation wall is closed for unrecognised formats.** A large
    artifact we don't parse (prose docs, an unsupported dialect, a sample dump) was
    passed through whole and then blindly head-truncated downstream, dropping a base
    URL or auth note that lived further in. It's now condensed to its *signal* —
    URLs, auth-mentioning lines, endpoint-like paths, plus head+tail — within the
    prompt budget, so nothing critical is lost regardless of format. Small inputs
    still pass through untouched. (`condenseUnknownLarge` in `api-materials`.)
  - **OData system query options keep their literal `$`.** `buildUrl` percent-
    encoded `$format`/`$filter`/`$top` to `%24…`; valid but non-conventional and
    rejected by some strict SAP Gateways. A leading `$` in a query key is now
    preserved. (`lib/api-probe`.)
### Confirmed robust (no change needed)
- The funnel degrades (never throws) on truncated JSON, BOM/CRLF, YAML
  anchors/tabs, XML comments/DTD/namespaces, empty/binary input, deeply nested
  Postman, and odd HAR; HAR auth header values are never leaked. Detection order is
  false-positive-safe (a real OpenAPI mentioning `<Edmx>`/`DataServices` is not
  hijacked). Circular cross-file `$ref` terminates; a 2000-path spec preserves its
  true endpoint count and all groups (the builder registers one connection per
  group, so coverage is complete even though the detail list is capped).

## [1.3.151] - 2026-10-24
### Added
- **Live OData `$metadata` discovery (Stage 3).** "Discover endpoints" now probes
  `<base>/$metadata` first: a SAP / OData service root is read live into its entity
  sets (→ GET collections), with the OData version detected and surfaced. This is
  the SAP-first answer to "every SAP box is different" — Mosaic reads what is
  actually there instead of relying on a curated preset. (`collectionsFromEdmx`,
  wired into `discoverEndpoints`; `source: 'metadata'`, `odata_version` on the
  discover response.)
- **SAP Gateway service-catalogue discovery (Stage 3).** New `sap_catalog` action
  + `discoverSapServices()` read the Gateway catalogue
  (`/sap/opu/odata/IWFND/CATALOGSERVICE…`, V2 and V4 shapes) and list every
  ACTIVATED OData service on that box, so the user can pick one to ingest.
  (`parseSapCatalog`.)
- **SAP activation signal (Stage 4).** A service root that answers 404/403 with a
  Gateway "service not found/active" error (e.g. "Resource not found for the
  segment", a `/IWFND/` error code, a SICF reference) is now diagnosed as
  *not activated* — discovery returns the real fix (activate in
  `/IWFND/MAINT_SERVICE`) instead of a generic "nothing found".
  (`diagnoseSapActivation`.) OData V2/V4 query threading (pagination via
  `@odata.nextLink` / `$top`+`$skip`, `$format=json`, keyed reads) was already in
  place; the discovered version is now carried through to the UI/agent.
- **OAuth2 variants (Stage 5).** `oauth2_client` now supports `scope`, `audience`,
  an explicit `grant_type` override, the resource-owner **password** grant
  (`oauth_username`/`oauth_password`), **HTTP Basic** client authentication
  (`client_auth: 'basic'`) as well as the default body creds, and arbitrary
  `extra_params` merged into the token request. The grant is inferred when not
  set (refresh_token → refresh_token; username+password → password; else
  client_credentials). Manual form exposes scope / audience / client-auth; the AI
  builder knows the full set.
- **Multi-file `$ref` resolution (Stage 5).** Co-dropped spec files are merged into
  one component pool and external-file refs (`common.yaml#/components/schemas/X`)
  resolve by fragment, so a spec split across files — or one that `$ref`s a shared
  types file — ingests correctly. (`mergeSpecBlocks`; `resolveRef` tolerates
  external refs; `discoverEndpoints` gained an optional `ssrf` override.)
### Tested
- 14 new unit/integration tests plus end-to-end checks: a live `$metadata` server
  and a live SAP catalogue drive discovery through the real probe path; a live
  OAuth2 token endpoint verifies every grant/variant; cross-file `$ref` resolves
  into login fields. Full suite 470/470; tsc unchanged (15 pre-existing).

## [1.3.150] - 2026-10-24
### Added
- API auth: **x509 / mutual-TLS (`mtls`)** — present a client certificate during
  the TLS handshake, the way SAP on-prem gateways and other PKI-secured systems
  authenticate the caller (no header credential). New `mtls` auth type stores the
  client cert + private key (PEM), an optional key passphrase, and an optional
  private CA to trust; a lab-only toggle can skip server-cert verification. The
  transport builds an undici `Agent` (cached by cert fingerprint) and routes the
  probe through undici's own `fetch` so the dispatcher is honoured reliably on
  Node's global fetch. Available in both the manual service form (PEM textareas,
  "x509 / mTLS" auth option) and Build-with-AI (cert/key surfaced as missing
  secrets). (`lib/api-mtls`, wired into `lib/api-probe`; `lib/api-auth` adds the
  type; `undici` added as a dependency.)
### Tested
- Real end-to-end mutual-TLS handshake against a client-cert-requiring HTTPS
  server: a CA-signed client cert is accepted (server reads its CN), a request
  with no cert / a rogue cert / an untrusted server CA is rejected, and the
  verify-off toggle works. Full suite 448/448 green.

## [1.3.149] - 2026-10-24
### Added
- API builder: ingest **OData `$metadata` (EDMX XML, V2 and V4)** — the format SAP
  on-prem gateways and many OData services expose instead of OpenAPI. A dropped
  `.xml`/`.edmx` is parsed into entity sets (→ collection + keyed-read endpoints),
  function/action imports, and OData version, then condensed with the right OData
  query conventions attached. The file-drop now accepts `.xml`/`.edmx`.
  (`lib/ai/edmx`, wired into `condenseApiMaterials`.)
- Project doc `mosaic-api-ingestion-coverage.md`: exhaustive gap analysis +
  SAP-first roadmap (x509/mTLS auth, live `$metadata`/service-catalogue discovery,
  V2/V4 threading, then SOAP/GraphQL/gRPC/AsyncAPI as needed).

## [1.3.148] - 2026-10-24
### Changed
- API connections: the five separate entry buttons (Import Postman, Import
  OpenAPI, SAP S/4HANA, Add manually, Add with AI) are consolidated into a single
  **"+ Add API"** launcher menu. Build-with-AI (the generic file-drop) is the
  primary option; SAP S/4HANA is a catalogue shortcut; the deterministic
  OpenAPI/Postman imports and manual entry sit below. One door, same flows.

## [1.3.147] - 2026-10-24
### Changed
- API builder spec ingestion: base-URL selection now **prefers a fully concrete
  server** over a templated one, and **surfaces unresolved server variables**
  (e.g. SAP's `{host}`/`{port}`) as fields to fill. SAP S/4HANA specs list a
  templated `https://{host}:{port}/sap/opu/odata/sap/API_X` first and a concrete
  `sandbox.api.sap.com` server second — the builder now picks the sandbox (so the
  connection is testable immediately) while telling the user which variables to
  set to point at their own host. Validated against 9 real S/4HANA OData specs
  (78 KB–606 KB), each condensing to 3–8 KB with the right endpoints and auth.

## [1.3.146] - 2026-10-24
### Added
- API builder: the single file-drop now understands **Postman collections** and
  **HAR captures** as well as OpenAPI/Swagger. Each is detected and condensed to a
  compact structure (endpoints, base URL, auth type / observed auth header names)
  before the AI drafts — HAR secrets are never surfaced, only header names. One
  drop zone, any common API artifact. (`lib/ai/api-materials`.)

## [1.3.145] - 2026-10-24
### Fixed
- API builder: a dropped OpenAPI/Swagger spec (YAML or JSON) is now **parsed and
  condensed to its structure** before the AI drafts a connection, instead of being
  dumped as raw text and truncated at 24 KB. Real specs (often >24 KB of YAML) no
  longer get chopped mid-document. The condensed summary surfaces base URL, auth
  schemes, login endpoints, groups, and the endpoint list.
### Added
- Endpoint discovery now accepts a **user-supplied spec** (the dropped file) as its
  first source, so "Find endpoints" works even when the live server exposes no
  reachable spec (gated or absent). Fetched specs are now parsed as YAML as well as
  JSON, and `openapi.yaml` / `openapi.yml` / `swagger.yaml` were added to the probed
  spec paths.
- Shared spec helpers in `lib/ai/openapi-summary` (`parseSpec`, `isOpenApiSpec`,
  `extractSpecFromMaterials`, `condenseSpecMaterials`) used across the generate,
  agent, and discovery paths.

## [1.3.144] - 2026-10-24
### Changed
- Digests: collapsed the three tabs (Generated / Digests / History) into **one
  tab-less view**. Each digest is an expandable row showing its schedule, status,
  and run history inline; every run links to its output. RCA exports from chat
  appear in a single "From chat" group that only shows when such exports exist.
- Digest outputs now open **in-app** (new route `/reports/view/[id]`, embedded PDF
  with a Back link) instead of only downloading; Download remains available.
  `/api/reports/download?inline=1` serves the PDF inline for the viewer.

## [1.3.143] - 2026-10-24
### Fixed
- Knowledge graph: **Rebuild now fully replaces** the graph instead of upserting.
  The materialiser was insert/update-only, so nodes/edges that no longer come out
  of the sources (e.g. the dimension nodes removed in 1.3.142) lingered in the
  table and kept rendering even after a rebuild. Rebuild now deletes and re-inserts,
  while preserving human decisions (verified/rejected matches and manual edges)
  whose endpoints still exist.
### Added
- Asset Explorer: **full-height canvas with zoom and pan** — scroll to zoom,
  drag to pan, and a Fit control for the high-level overview. Zoom buttons (＋ / − /
  Fit) sit on the canvas; the view auto-fits on each build.

## [1.3.142] - 2026-10-24
### Fixed
- Knowledge graph: the database adapter treated **every** `dimension` column as a
  plant-hierarchy level, so event/row attributes (shift, status, downtime reason,
  operator/inspector name) became "containers" of the asset — e.g. `CNC-01`
  shown as contained by `Shift 1`, `Unplanned`, and an operator's name. Now only
  true hierarchy dimensions (plant/area/line/cell) form containment; other
  dimensions are left out of the graph. On the reference box this drops ~19 junk
  nodes and leaves a clean Line → machine hierarchy.

## [1.3.141] - 2026-10-24
### Changed
- Knowledge graph: API sources enter the graph as one island node per published
  **service**, not per connection. A service commonly fans out into many
  connections/endpoints (97 across 3 services on the reference box), which would
  otherwise flood the graph with disconnected nodes.

## [1.3.140] - 2026-10-23
### Fixed
- Migration 024 failed to apply (`SqliteError: incomplete input`): two column
  comments contained semicolons, and the migration runner splits statements on
  `;` after stripping only full-line comments, so the `graph_edges` CREATE was
  cut mid-statement. Reworded the comments. No schema change. (v1.3.139 shipped
  the knowledge-graph code with this broken migration.)

## [1.3.139] - 2026-10-23
### Added
- **Knowledge graph (Asset Explorer).** A new top-level **Assets** view that renders a
  property graph of the plant, materialised automatically from whatever sources a
  customer has connected — no hand-authoring per install. The generic materialiser
  (`lib/graph-materialize`) introspects each source, reads its semantic roles
  (`semantic_descriptions`) and the conformed-dimension crosswalk (022), and emits
  entity **nodes** (identifier/dimension values) with intra-source containment
  **edges**, then proposes cross-source `same_as` links with a confidence and a
  human-readable reason for an admin to verify.
  - Storage: `graph_nodes`, `graph_edges`, `graph_runs` (migration 024). Deterministic
    node/edge ids so re-runs update in place; human decisions (verified/rejected/manual)
    are never overwritten by a rebuild.
  - API: `GET /api/graph` (full graph or `?scope=&depth=` subgraph) and admin
    `POST /api/graph` (`rebuild`, `confirm`/`reject` a match, `manual_edge`).
  - UI: layered graph canvas, node inspector, inline pending-match review queue, and a
    Build / Rebuild-Sync control. Design invariant — **every edge is earned**: it exists
    only because the data justifies it (`provenance='data'`) or an admin asserted it
    (`manual`). A source with no shared keys stays an island, which is correct.

## [1.3.137] - 2026-10-23

### Changed — Reports gutted to the AI-narrated scheduled digest
The flexible report designer (KPI/table/chart/static-text sections, width layouts) is removed in favour of the one differentiated thing it did well: a scheduled, AI-narrated operational digest emailed to a team.
- components/reports/TemplateBuilder.tsx: a digest is now name + schedule + recipients + one or more AI summaries. Each summary = a saved query (or API) + a focus prompt; Claude writes the narrative. Dropped the section-type palette, width, chart type and static text.
- lib/report-runner.ts: each AI summary now renders the underlying data (a compact Based-on table) beneath the narrative, so the digest is auditable in the PDF. Legacy section renderers kept so any pre-existing templates still render.
- Renamed the module Reports -> Digests in the nav and the page (route /reports and the report_* tables unchanged). Scheduling, recipients, PDF output and the scheduler path are unchanged.
- saved_queries, Rules and the Query Builder are untouched.

## [1.3.136] - 2026-10-22

### Added — per-panel AI chat, with a whole-dashboard toggle
The Edit-with-AI dock can now be pinned to a single panel.
- Each panel has an "Ask AI" (sparkle) action that opens the dock focused on THAT panel: the chat route gets panel_id and a FOCUS instruction with the panel’s full query, so edits/analysis target it. Each panel (and the dashboard) gets its own fresh conversation.
- The dock shows a scope bar — "Chatting about: <panel>" with a "Whole dashboard" button to switch back. The header "Edit with AI" opens the whole-dashboard chat.
- app/api/chat/route.ts: accepts panel_id and appends a panel-FOCUS block to the dashboard-edit context.

## [1.3.135] - 2026-10-22

### Changed — panels rearrange with smooth drag-and-drop (dnd-kit)
The swap-on-drop reorder is replaced with a proper sortable grid.
- Added @dnd-kit (core/sortable/utilities) — React-19-native (react-grid-layout was ruled out: it still uses findDOMNode, which React 19 removed, so it would crash on drag).
- components/dashboards/DashboardView.tsx + PanelChart.tsx: panels are a dnd-kit SortableContext; drag the header grip to move a panel and the grid reflows live. Order persists via reorder_panels (sort_order). Resize is unchanged. A 5px activation distance keeps header-button clicks from starting a drag.

## [1.3.134] - 2026-10-22

### Fixed — device selection persists across refresh
- components/dashboards/DashboardView.tsx: the multi-device selection is saved to localStorage per dashboard and restored on load (falling back to the entity_config default), so a refresh no longer resets your picks.

## [1.3.133] - 2026-10-22

### Fixed — Device filter no longer reflows the header as you select meters
The device-filter button sized to its label ("Device: none" → "Device: GM01000009P" →
"Devices: 8"), so changing the selection resized it and pushed the Apply button left/right.
- `components/dashboards/DashboardView.tsx`: the button is now a fixed width (170px) with the
  label truncating via ellipsis, so the header layout stays put regardless of the selection.

## [1.3.132] - 2026-10-22

### Changed — overlay cap raised, clearer device filter, grain vs refresh disambiguated
Follow-ups from live multi-device use:
- Overlay cap raised 8 → 12 (`MAX_OVERLAY_ENTITIES`), with 4 more distinct series colours so up
  to 12 meters stay visually separable. The device-filter dropdown no longer silently ignores a
  click at the cap — unchecked rows disable with a "Maximum 12 — deselect to add another" hint,
  and the footer shows the live selected count.
- Overlay panels now show a small "N of M meters have data for this period" note when fewer
  meters have data than were selected, so a 3-line chart from an 8-meter pick is explained rather
  than looking broken. (Many meters report current values but no historical series.)
- Header controls disambiguated: the aggregation grain gets a bar icon and a clearer tooltip
  ("bucket size the data is rolled up to"); the refresh control's tooltip now says "Auto-refresh
  interval … not an aggregation" — the two look-alike dropdowns were being read as two aggregations.

## [1.3.131] - 2026-10-22

### Fixed — multi-device overlay actually draws one line per device; single-value widgets grey out
Even after the recharts move, selecting several devices drew one line: the data route adds the
per-device series tag (`__entity`) to its INTERNAL config for the rollup, but the response
doesn't carry it and the client chart reads the STORED `panel.chart_config`, which has no
`series` — so the client never split on device.
- `components/dashboards/PanelChart.tsx` `ChartBody`: detects the `__entity` column in the
  returned rows and injects `series = '__entity'` client-side, so line/area/bar pivot into one
  line per device (recharts). A single-value widget (stat/number/gauge) can't show several
  devices, so under a multi-device selection it greys out with "Shows one device — pick a single
  meter (N selected)" instead of a misleading number.
- `TableView`: the device column is moved first, headed "Device", and shows the meter label
  (via the id→label map) instead of the raw `__entity` id.
- Note: a selected device with no data for a panel's metric contributes no line (correct) — e.g.
  an export meter that reports current values but no energy history.

## [1.3.130] - 2026-10-22

### Fixed — dashboard line/area/bar panels render with recharts (overlay + no clipping)
The dashboard panels were hand-rolled SVG that (a) ignored the overlay series tag, so a
multi-device selection drew every device as ONE polyline on an index-based x-axis (the weird
zig-zag), and (b) clipped at the edges because it used a fixed aspect with no headroom.
- `components/dashboards/PanelChart.tsx`: line/area/bar now render with recharts (already a
  dependency). A time-scaled x-axis, one line per series, tooltips, a legend for >1 series, and
  a responsive container that no longer clips. Overlay mode (`config.series = '__entity'`) pivots
  the fanned-out device rows into one line per device, aligned by timestamp. Non-cartesian
  panels (gauge, heatmap, sankey, boxplot) and table/stat stay hand-rolled.
- `components/dashboards/DashboardView.tsx`: passes an id→label map so overlay legends/tooltips
  show the meter name (e.g. GM01000009P) instead of the raw device id.

## [1.3.129] - 2026-10-22

### Fixed — review-pane "Save dashboard" now persists the device/entity binding
A PRISM (or any entity-bound) dashboard saved from the chat proposal's review pane kept its
{{entity_id}} panels but dropped the entity binding, so the saved dashboard showed NO Device
filter — every panel was stuck on "This panel is scoped to a device — pick one in the Device
filter above" with no selector to pick from.
- `components/ChatPage.tsx` `DashboardProposalCard.save()`: after creating the dashboard and
  panels, it now POSTs `set_entity_config` with `proposal.entity` (mirroring the in-dashboard
  chat dock, which already did this). The client `DashboardProposal` type gains the `entity`
  field. The saved dashboard now renders the Device multi-select and the {{entity_id}} panels
  resolve to the bound device(s).

## [1.3.128] - 2026-10-22

### Fixed — entity detection covers API & PRISM fields (not just dotted SQL columns)
The multi-entity gate extracted identifier columns by filtering object_keys that contain a '.'
(table.column) — but API fields and PRISM keys are stored as BARE object_keys (no dot), so the
gate silently ignored every API/PRISM identifier field.
- `lib/dashboard-build.ts` `enrichPlan`: identifier fields are now taken from column-level
  dictionary entries (`object_type = 'column'`) rather than keys containing a '.', so DB columns
  (`table.col`), API fields and PRISM keys (bare names) are all covered. role='identifier' still
  wins; the name fallback (isIdentifierName) applies when role is absent — which is the norm for
  API/PRISM, since those describers don't assign structured roles.
- Net: an unscoped API collection over an endpoint whose dictionary has an identifier field
  (e.g. device_id/asset_id) is now gated like SQL/PRISM, provided the API source has been
  described. (An API that returns no records at its sampled path yields no fields to gate on.)

### Operational — Sandbox DB semantic model populated
Ran the structured describer on the built-in Sandbox DB: 28 columns now carry role/unit/
aggregation (machine_id/*.id → identifier, shift_date → time, cycle_time_s → measure/avg/s,
units_produced → measure/sum/units, oee_pct/defect_rate_pct → measure/avg/%). This is box data,
not a code change — it makes the scope gate fire via role and improves rollup/unit accuracy.

## [1.3.127] - 2026-10-22

### Fixed — multi-entity detection no longer depends on the dictionary carrying roles
Live extreme-testing v1.3.126 showed the SQL/API scoping gate was inert on real data: every
semantic_descriptions row on the instance had `role` = NULL (the structured describer hadn't
populated roles), so the `role='identifier'` lookup found nothing and the gate never fired.
- `lib/dashboard-readiness.ts`: `isIdentifierName()` — a conservative name-based fallback that
  recognises an entity key by name (`id`, `*_id`, `*_uuid`, or device/machine/asset/meter/
  sensor/serial/gateway tokens) when the dictionary has no role. Matches machine_id, device_id,
  asset_id, serial; does NOT match shift, oee_pct, units_produced, inspector, grid. 3 tests.
- `lib/dashboard-build.ts` `enrichPlan`: an identifier column is now `role='identifier']` OR
  `isIdentifierName()` (column-level keys only, never table names), so the gate fires on
  dictionaries with null roles too. role always wins when present.
- Net: the multi-entity scoping gate from v1.3.126 now actually bites on real sources — a raw,
  unscoped series over a table with a `*_id`/device-type column is blocked with a "scope to a
  device" gap, independent of whether the dictionary was ever enriched with roles.

## [1.3.126] - 2026-10-22

### Added — gate-level multi-entity scoping for SQL & API (source-agnostic determinism)
Extreme-testing the readiness gate (v1.3.125) showed the entity-scope guarantee was only
hardcoded for PRISM. A multi-entity SQL table (e.g. production_logs keyed by machine_id)
plotted as a raw series across all machines would pass the gate — the SQL analogue of "PRISM
picked a random device". The model self-corrected in testing, but the gate didn't enforce it.
Now it does, driven by the semantic dictionary (not the source type):
- `lib/dashboard-readiness.ts`: `sqlScopesEntity` (is a SQL query narrowed to an entity via
  {{entity_id}}, a WHERE on an identifier column, or a GROUP BY the identifier), `sqlHasAggregate`
  (a deliberate SUM/AVG/… rollup, which is allowed), and `apiScopesEntity` (identifier used in
  an API $filter / path). 7 tests.
- `lib/dashboard-build.ts` `enrichPlan`: loads each source's IDENTIFIER columns (role='identifier')
  from the dictionary. A database panel is multi-entity (→ must scope) when the source has an
  identifier column AND the query is a raw, non-aggregated, unscoped series; an aggregate rollup
  or a scoped/placeholder/GROUP-BY query passes. API panels are multi-entity when the dictionary
  marks an identifier field and the call isn't scoped. PRISM unchanged (always a device fleet).
- Net: the readiness gate — not the model — now enforces device-scoping for any source whose
  dictionary declares an entity key, so a raw multi-entity series is blocked with a "scope to a
  device" gap and the chat interrogates, exactly as it does for PRISM.

## [1.3.125] - 2026-10-21

### Fixed — review/Save pane now enforces the readiness gate (no errorful panels presented as buildable)
The chat route streams the proposal card BEFORE the readiness check, so a NOT-READY proposal
was still shown with a working green "Save dashboard (N)" and a misleading "0 issue" summary —
the gate lived only in the model's text, not in the UI. The user could save a dashboard over
errored/under-specified panels. This is source-agnostic (PRISM, SQL, API — anything needing
back-and-forth): the chat must be deterministic before a dashboard is created.
- `components/ChatPage.tsx` `DashboardProposalCard`: now readiness-aware. Not-ready panels
  default to excluded and their checkbox is disabled; each shows its specific gaps ("Needs: …")
  and a "not ready" chip. The header summary shows "readyCount/total ready". Save is blocked
  entirely while the plan is not `allReady` (button reads "Not ready to build"), with a banner
  listing every gap and directing the user to resolve them in chat. `save()` also defensively
  strips any not-ready panel. Falls back to the old data/empty heuristic for pre-gate proposals.
- The in-dashboard chat dock (`DashboardChatDock`) already enforced this (no Add button when
  not ready); the standalone review pane now matches it. Both key off the readiness verdict,
  not the source type.

## [1.3.124] - 2026-10-21

### Fixed — entity-templated panels now validate against a real device (no more baked-id workaround)
The readiness dry-run was sending the literal `{{entity_id}}` placeholder to the source, so
every entity-filtered panel errored at validation (PRISM returned `Invalid UUID string:
{{entity_id}}`). The model then "rescued" the build by baking a literal device id into each
panel — which defeats the Phase 9 Device filter (the dashboard could no longer switch
devices). Root cause + fix:
- `lib/dashboard-build.ts` `dryRunPanel`: resolves a **sample device** (the plan's
  `entity.default[0]`) and substitutes it into the entity placeholder **for the read-only
  preview only** — PRISM `entity_id`, SQL/API `{{entity_id}}` — so the panel is validated
  against real data. The **saved** query always keeps `{{entity_id}}`, so the live Device
  filter still switches devices at view time.
- No default device available → `dryRunPanel` returns `{ needsEntity: true }` and does NOT run
  the query. `lib/dashboard-readiness.ts` turns that into a single, specific gap ("pick a
  default device…") instead of a misleading query error — so the chat interrogates for a
  device rather than the model hard-coding one.
- `app/api/chat/route.ts` prompt: explicitly forbids baking a literal device id to pass
  validation; the fix for a placeholder failure is to set `entity.default` to a real id and
  keep `{{entity_id}}` in the query.
- Tests: `dashboard-readiness.test.ts` adds the "no default device → one device gap, not an
  executability failure" case (20 dashboard tests pass).

## [1.3.123] - 2026-10-21

### Added — dashboard builder readiness / interrogation gate
Raises the bar from "does the query run" to "do we have enough confirmed, grounded info to
build the right thing" — so dashboards aren't created on hallucinated columns or
under-specified requests.
- `lib/dashboard-readiness.ts` (pure): per-panel `ready` + specific `gaps`. A panel is ready
  only when shape-valid, read-only, grounded (referenced keys/fields exist in the source's
  dictionary), executable AND non-empty in the preview, and — for a multi-entity source —
  scoped to a device. `prismUsedRefs`/`apiUsedRefs` extract the referenced fields; SQL is
  grounded by the dry-run. 12 tests.
- `enrichPlan`: computes readiness per panel (known keys/fields from the semantic
  dictionary, multi-entity + scope detection) and a plan-level verdict.
- **Build gate**: when not all panels are ready, build_dashboard does NOT create — it
  returns the gaps and the chat interrogates the user to resolve them, then rebuilds.
  Strictest setting: an empty-in-preview panel counts as not ready. The chat dock no longer
  auto-adds a not-ready proposal; the card shows the gaps and "not created yet".
- Prompt: the builder asks 1–3 focused questions up front when the request is vague and
  keeps interrogating until every panel is ready; never claims a build while gaps remain.

Suite 407 green; typecheck clean; production build verified.

## [1.3.122] - 2026-10-21

### Added — dashboard entity filter 9c/9d (UI + builder)
- **Device/Entity selector** in the dashboard top filter (DashboardView): shown only when
  the dashboard is bound (via `/entities`), multi-select up to 8, selection passed to the
  data endpoint; default from the builder's choice. Overlay = one series per device.
- **Builder clarifies + wires the filter.** build_dashboard accepts an `entity` binding on
  the plan; the prompt now tells the model, for a multi-entity source, to NOT bake one
  device (which produced random-looking panels) but to ASK the user which device(s) first,
  build panels with `{{entity_id}}`, and emit the binding. On save the dock persists it via
  `set_entity_config`, so the Device filter appears and `{{entity_id}}` panels resolve.

Completes the entity-filter feature (9a substitution/fan-out · 9b discovery/config · 9c UI
· 9d builder). Suite 395 green; typecheck clean; production build verified.

## [1.3.119] - 2026-10-21

### Fixed (Cube pre-aggregation + long-name collapse)
- **Cube names now use a short hash of the source id** (`s_<8hex>_<table>`), lowercase.
  The previous raw-id namespacing produced very long, mixed-case names that Cube
  snake-cased into ~60-char identifiers; the derived `<cube>__<member>` pre-aggregation
  column aliases then overflowed Cube Store's column-name limit and collapsed to identical
  names, so a measure value landed in the timestamp column and the pre-agg build failed
  ("Can't parse timestamp"), returning HTTP 400 and forcing SQL fallback. Short names keep
  the aliases distinct — routing returns 200 and the day-grain pre-aggregation builds.
  Found in the comprehensive dashboard e2e on the box.

## [1.3.118] - 2026-10-21

### Fixed (multi-source Cube routing — from the comprehensive dashboard e2e)
- **Cube names namespaced per source.** Two sources that each have a `production` table
  generated two cubes literally named `production`, colliding in Cube's single namespace
  (`Cube 'production' not found`) so queries fell back to SQL. `cubeNameFor(table, source)`
  now emits `s_<source>_<table>`; the generator and the query planner share it so member
  refs resolve. Routing is correct with multiple same-named tables across sources.
- **Stale cube files removed.** When a source loses its structured model (model cleared /
  connection deleted), its generated `.js` is now deleted instead of left as an empty file,
  keeping Cube's compiled schema clean.
- `docker/cube/cube.js` gains a `schemaVersion` (hash of the model dir) so Cube recompiles
  when Mosaic rewrites the model files — a newly verified source is picked up without a
  Cube restart.

## [1.3.117] - 2026-10-21

### Added — Window-logical aggregation grain
- A global **Aggregation** selector in the dashboard top filter, beside the time window.
  Its options are constrained to the grains that make sense for the selected range, so a
  7-day window no longer offers 5-minute buckets and a 15-minute window no longer offers
  1-day buckets. Changing the window resets the grain to a sensible default for that range.
- `lib/dashboard-grain.ts` (pure, shared by UI + server): `allowedGrains` / `defaultGrain`
  / `clampGrain` keyed on window duration (bucket count held between ~2 and ~500, default
  near ~120). The server **clamps** the requested grain to the window's allowed set, so a
  stale or hand-crafted request can never render an absurd grain.
- Data route applies the global grain to every time-series panel (overriding a panel's own
  grain when set), via the existing rollup. Cube routing now **falls back to SQL** for a
  grain Cube can't express natively (5m/15m/30m/6h/12h), since SQL can roll up any grain.
- 13 new tests (grain logic + Cube non-native-grain fallback); suite 387 green; build verified.

## [1.3.116] - 2026-10-21

### Security
- **ClickHouse/MySQL table-function hardening (defence in depth).** The read-only guard
  only checked the statement *start* (SELECT/WITH/EXPLAIN), which a ClickHouse table
  function abuses inside a plain SELECT to reach the network/filesystem — `url()`,
  `remote()`, `s3()`, `file()`, `mysql()`, `postgresql()`, `hdfs()`, `jdbc()`, … — or a
  `SETTINGS` clause to raise limits. New `lib/sql-guard.ts` (`assertNoDangerousSql`)
  blocks these for ClickHouse (and MySQL `INTO OUTFILE`/`DUMPFILE`/`LOAD_FILE`), wired
  into both the runtime query path (`lib/tools.ts`) and panel-save (`readonlyGuard`).
  String/identifier literals are stripped first so a value like `'see s3(x)'` doesn't
  false-trip. The authoritative control remains a locked-down DB user — documented in
  `docs/CLICKHOUSE_HARDENING.md` (readonly=1, SELECT-only grants, no REMOTE/URL/S3/FILE,
  a settings profile capping execution/memory/rows). 14 new guard tests; suite 374 green.

## [1.3.115] - 2026-10-21

### Added — Cube query routing (Phase 8)
Dashboard panels now actually route through the Cube engine when it's safe to, with the
SQL pipeline as the fallback for every query.
- `lib/cube-client.ts`: `planCubeRouting()` — single pure entry point that gates
  eligibility (Cube dialect + all plotted measures verified + drift baseline present +
  Cube-native aggregation + **non-cumulative accumulation** — a cumulative counter needs
  Mosaic's delta transform Cube can't do, so it falls back), derives the single target
  cube/table (cross-table panels fall back), and builds the Cube `/load` query.
  `shouldRouteToCube` now takes `{agg, accumulation}` per measure; `measureSpecsFor` helper.
- `app/api/dashboards/[id]/data`: for database panels, when `CUBE_URL` is set, try Cube
  (`planCubeRouting` → `loadViaCube`) before the SQL pipeline; on any miss/error fall back
  to SQL exactly as before. Cube-served panels skip the local time-grain rollup (Cube
  already aggregated). `semMeta` records `engine` (cube|sql), `engine_reason` (why SQL),
  and `used_pre_agg`.
- `PanelChart`: a `⚡ cube` badge (·pa when a pre-aggregation was hit) so you can always
  see which engine served a panel — auditable.
- 6 new tests (planCubeRouting, measureSpecsFor, accumulation gate). Suite 367 green;
  production build verified. `CUBE_URL` unset → routing never attempted (unchanged behaviour).

## [1.3.114] - 2026-10-21

### Fixed
- **Coverage excludes Elasticsearch.** `getCoverageSummary` no longer flags
  Elasticsearch connections (search indexes, not semantic-model targets) as
  "needs configuration", so the badge (which already hid them) and the global banner
  agree. Caught in the live Phase 7 smoke test on the box.

## [1.3.113] - 2026-10-21

### Added — Semantic onboarding (Phase 7)
Makes configuring a source's semantics turnkey: AI proposes, humans verify, new sources
are flagged.
- **AI structured proposal (7a).** `lib/ai/describe-structured.ts` — one bounded call
  proposes role/unit/aggregation/accumulation per column with a confidence (0–1) +
  evidence, all `status='proposed'` (nothing auto-verified). `/api/semantic` generate
  returns a merged draft; `?view=coverage` gives per-source coverage + `needs_config`.
- **Structured-field editor (7b).** `SemanticDescriptionsModal` rewritten: per-column
  status chip (✓/⚠/•), role-driven fields (measure → unit + aggregation + accumulation),
  confidence %, AI evidence, filter (All / Needs review / Verified), "Analyze with AI",
  "Accept N high-confidence" + per-row "Verify". Save persists the full structured model.
- **New-source badge + global banner (7c).** `SemanticCoverageBanner` (app-wide, admin-only,
  dismissible per unconfigured-set) in `AppShell`; a ⚠/✓ Semantics badge on each database
  card in the Data sources tab, opening the dictionary. A schema-drift bump (Phase 2) flips
  a source back to needs-review and re-notifies.

Decisions: AI proposes everything but verifies nothing (human confirms); notification is
badge + global banner. Suite 361 green; typecheck clean; production build verified.

## [1.3.112] - 2026-10-21

### Fixed / Added (from live box verification of the Cube engine)
- **Cube schema volume permissions.** `Dockerfile` now creates `/cube-model` owned by
  uid 1001 so the shared named volume inherits that ownership on first mount — without it
  the app got `EACCES` writing the generated schema (caught deploying to the box).
- **`?view=cube` now tags `data_source`.** The endpoint passes the source id to
  `generateCubeSchema`, so generated cubes carry `data_source: <connId>` and Cube's
  `driverFactory` routes each to the right physical connection (multi-datasource).
- **`cube.js` default-probe resolution.** Cube's readiness/liveness probe always tests a
  `'default'` dataSource; `driverFactory` now resolves `'default'` to the first configured
  source when one exists (so `/readyz` goes green once a SQL source is synced) instead of
  hard-erroring.
- **Single-node pre-aggregations.** `docker-compose.yml` cube service sets
  `CUBEJS_REFRESH_WORKER=true` so this instance builds pre-aggregations into Cube Store.

### Verified live (box, throwaway Postgres)
- Deployed v1.3.111 → cube + cubestore up; Mosaic generated the `production` cube
  (units:sum, oee:avg, count, ts:time, shift:string, day pre-agg) from a verified model and
  Cube served a day-grain rollup **matching Postgres ground truth exactly**
  (2026-10-01 units=1652 oee=0.72, 10-02 1644/0.74, 10-03 1676/0.735).
- Open follow-up: the `daily` pre-aggregation builds but wasn't served from
  (`usedPreAggregations: {}`) — Cube served correct results from source SQL. Pre-agg
  partition/refresh tuning is tracked separately; correctness is unaffected (SQL fallback).

## [1.3.111] - 2026-10-21

### Added
- **Phase 6 (cont.): Cube model self-sync hooks.** The app now keeps the Cube engine's
  generated schema + datasource map in step automatically: a semantic-model upsert/delete
  on a database source fires `resyncCubeModel()`, and a connection create/update/delete
  fires `syncDatasourceMap()` (both fire-and-forget; both no-op when `CUBE_MODEL_DIR` is
  unset, so no effect on installs without the Cube engine). This makes the bundled engine
  self-populating — no manual schema export step. Suite 354 green; typecheck clean.

## [1.3.110] - 2026-10-21

### Added
- **Semantic architecture — Phase 6: Cube engine packaged into the Mosaic stack.** A
  Cube (cube.dev) query engine now ships inside the compose package (bundled profile),
  so on-prem installs get accelerated, pre-aggregated measure queries with no extra
  setup — while Cube stays an **accelerator, never a correctness dependency** (the SQL
  pipeline remains the fallback for every query).
  - `docker-compose.yml`: new `cube` (`cubejs/cube:v0.36.9`) + `cubestore` services
    (internal network only, bundled profile), shared `cube-schema` volume (app writes,
    Cube reads read-only) and `cubestore-data`. `mosaic` gains `CUBE_URL`,
    `CUBEJS_API_SECRET`, `CUBE_MODEL_DIR` and the rw schema mount.
  - `docker/cube/cube.js`: multi-datasource `driverFactory` — each Mosaic `db_connection`
    is a Cube data source, resolved from a `.datasources.json` map the app writes.
  - `lib/cube-schema.ts`: generator now tags each cube with its `data_source` and emits a
    conservative day-grain pre-aggregation when a time dimension + additive measures exist.
  - `lib/cube-client.ts`: routing gate (`shouldRouteToCube` — fails **closed** to SQL on
    unsupported dialect, unverified model, schema drift, or any non-native measure), panel
    → Cube `/load` query translation, result flattening, datasource-map builder, and a
    `loadViaCube` that returns `{fallback:true}` on any error. SQLite/Mongo never route.
  - `lib/cube-sync.ts`: writes the generated cubes + datasource map into the shared volume
    (no-ops when `CUBE_MODEL_DIR` unset — harmless when Cube isn't deployed).
  - 20 new tests (cube-client + generator). Suite 354 green; typecheck clean (0 new).

### Notes
- `CUBE_URL` unset (the default, and all current installs) → the app never attempts Cube;
  behaviour is identical to v1.3.109. Query routing is wired into the dashboard data path
  as a follow-up once the engine is verified running on the box (see
  `claude/mosaic-semantic-phase6-cube-engine-design.md`).

## [1.3.109] - 2026-10-21

### Added
- **Semantic architecture — Phase 5: Cube data-model generation (core).** `lib/cube-schema.ts` generates a Cube (cube.dev) data model from the structured semantic model — one cube per table, measures typed from `default_aggregation` (`sum`/`avg`/`min`/`max`/`count`/`countDistinct`; `last`/`none` left to the app layer), dimensions typed from role/data_type, time dimensions for `role: time`, plus an always-on `count`. `/api/semantic?view=cube&source_id=…` returns the generated cubes + rendered Cube JS. The semantic model stays the single source of truth; Cube files are a generated artifact. 3 tests; suite 334 green.

### Notes
- The Cube **service** (a container in the on-prem compose stack, its pre-aggregation store, and routing DB panel queries through it) is the infra/box integration step — specified in `claude/mosaic-semantic-phase5-cube-deployment.md`, not wired live here (needs the box + a Cube instance to verify). Generation + the endpoint are tested and in place.

## [1.3.108] - 2026-10-21

### Added
- **Semantic architecture — Phase 4: panel contract + lineage.** The panel now validates chart ↔ data ↔ time and carries provenance:
  - **Window responsiveness (#5 foot-gun)**: `windowResponsive()` detects a SQL/API panel whose query lacks `{{time_from}}`/`{{time_to}}` — i.e. it silently shows all-time regardless of the selected window. The executor sets a `window_ignored` flag (only when a window is actually applied), and the panel footer shows a **⚠ ignores window** badge. PRISM/file never flagged (they always window or have none).
  - **Chart-shape validation (#3 robustness)**: `validateChartShape()` checks the result fits the chart type (cartesian needs x + numeric y; stat/gauge a numeric value; donut a category + value, warned on high cardinality; heatmap two dims + value; missing configured columns flagged). Surfaced as a shape warning on the panel.
  - **Lineage**: every panel result carries a `lineage` record (source, window, transforms applied) — auditable by construction.
  - 9 tests; suite 331 green.

### Notes
- Full **semantic-aware access policy** (per-measure/entity RBAC extending `guardrails.ts`) is the remaining governance piece — deferred for box verification; lineage (the auditable half of 7a) ships here.

## [1.3.107] - 2026-10-21

### Added
- **Semantic architecture — Phase 3: cross-source composition (core).** Base measures in different sources are made comparable by a **conformed dimension** (a logical entity whose per-source key columns are declared in a crosswalk), then composed by a formula at a common grain.
  - **Migration 022**: `conformed_dimensions` (entity + optional JSON hierarchy levels), `conformed_keys` (the per-source crosswalk), `cross_source_measures` (name, entity, grain, formula, bases, status).
  - **`lib/cross-source.ts`**: a **safe** arithmetic formula evaluator (recursive-descent, no `eval`/`Function` — identifiers are variable lookups only, so no code execution); `federate()` aligns per-source rows on the conformed entity (+ time bucket) and computes the formula, emitting **null when a base is missing** for a key (never a silent wrong join); `validateCrossMeasure()` is the **verification gate** — a composed measure may use only `verified` base fields and a formula that parses and references only declared aliases; hierarchy helpers (`parseLevels`/`drillTo`) enable drill-down later.
  - 11 tests (formula precedence/safety/divide-by-zero, federation join + time alignment + missing-base null, verification gate, hierarchy). Suite 322 green.

### Notes
- This ships the **semantic composition core**. Wiring a `composed` panel type (fan out to each source adapter, remap keys, federate, render) is the integration step held for box verification, since it needs live multi-source data — the federation + gate logic it depends on is fully tested here. At scale the physical join routes through the existing DuckDB `combineSources`.

## [1.3.106] - 2026-10-21

### Added
- **Semantic architecture — Phase 2: time-grain shaping + drift lifecycle.**
  - **Time-grain rollup** (`lib/semantic-rollup.ts`): a raw-timestamp series can be rolled up to a coarser grain (minute/hour/day/week/month), aggregating each measure by its **declared** aggregation (from the semantic model). Wired into the executor after the cumulative→delta step, so a panel with `chart_config.grain` turns, e.g., an hourly cumulative kWh counter into correct **daily consumption** (delta → daily sum) — verified end-to-end in the test suite.
  - **Drift lifecycle** (`lib/semantic-drift.ts`): a schema **fingerprint** (order-independent, type-sensitive) is recorded in `semantic_sources` on DB `generate`; `diffSchema` reports added/removed/retyped fields; `getSemanticHealth` summarises coverage/verification. `/api/semantic` gains a `?view=health` read and now returns the structured columns in its listing.
  - 12 new tests (rollup, fingerprint/diff, health integration, full delta→rollup pipeline); suite 311 green.

### Notes
- `applySemanticModel`/rollup are **source-agnostic** — API/PRISM panels already benefit at execution once their model is populated; the structured **auto-describe** for API/PRISM (AI generation) is a box-verify follow-up (needs an Anthropic key). Live drift-detection-on-introspect uses the primitives shipped here.

## [1.3.105] - 2026-10-21

### Added
- **Semantic architecture — Phase 1: structured semantic model on DB sources** (`claude/mosaic-dashboard-semantic-architecture.md`). Upgrades the semantic dictionary from "descriptions the AI reads" to a **structured field model the executor acts on**, so meaning is declared once, not re-inferred at runtime:
  - **Migration 021** adds structured columns to `semantic_descriptions` (`role`, `data_type`, `unit`, `default_aggregation`, `additivity`, `accumulation`, `time_grain`, `status`, `confidence`, `evidence`) and a `semantic_sources` table (schema fingerprint + model version, for the Phase 2 drift lifecycle). All back-compatible — nullable; description-only rows from 018 are untouched.
  - **`lib/semantic-model.ts`**: `getSemanticModel()` loads the structured model for a source; `applySemanticModel()` post-processes a panel's rows against it. The headline deterministic win: a field declared `accumulation: cumulative_counter` (e.g. a kWh meter) is converted to **per-interval deltas** on the full-resolution ordered series (with counter-reset handling and per-series grouping) instead of being drawn as a flat rising line. Units are surfaced to the panel; fields with `status: proposed` that are actually plotted are flagged **unverified**.
  - **Executor** (dashboard `/data` route) applies the model *before* downsampling, and merges `units`/`applied`/`unverified` into the panel meta.
  - **`/api/semantic` upsert** now persists the structured fields (validated enums; invalid values nulled, never stored as junk), so the model can be authored by admin or (Phase 1 bootstrap) AI-proposed.
  - **Panel footer** shows a `Δ/interval` note when a cumulative counter was delta'd and a `⚠ unverified` badge when a plotted field's semantics are AI-proposed.
  - 16 unit tests + 1 real-sqlite integration test; full suite 299 green.

## [1.3.104] - 2026-10-20

### Changed
- **API dashboards #6 (part 2) — response-driven pagination (any API, no config).** The paginator now detects the paging scheme from the response body itself, so multi-page APIs are followed with **no per-connection setup** — covering every existing connection (all previously `pagination_style: none`), not just one vendor:
  - **OData** `@odata.nextLink` (absolute URLs are relativized so the same authenticated connection is reused).
  - **Page envelopes** — `{…, pagination: { page, total_pages, total_records }}` (the FactoryOS shape) and common variants (`meta`/`paging`/`page_info`, `current_page`/`total_pages`/`pages`/`last_page`) → follows `?page=n` until the last page.
  - **Cursor tokens** — `next_cursor`/`nextCursor`/`nextPageToken`/`continuationToken` → follows via the cursor param.
  - **Offset envelopes** — `total` + `page_size`/`per_page`/`limit` → follows by `offset`.
  - **`next` URL** and **`has_more`** booleans.
  - A stored `pagination_style` (odata/offset/page/cursor) remains a **fallback** for "dumb" APIs that return a bare array with no metadata. Bounded at the 5,000-row ceiling and 50 pages, with `source_capped` when it stops early.
- **API/prism/file panels no longer require a query.** `add_panel` required a non-empty `query` for every source, but for a non-database source the connection's base path/endpoint *is* the target — so an endpoint-level API connection (e.g. `base_path: /mes/shifts`) is now usable as a panel without a dummy path. Database panels still require their SQL. (`lib/api-paginate` rewritten, +17 unit tests; `app/api/dashboards/route.ts`.)

## [1.3.103] - 2026-10-20

### Changed
- **API dashboards #6 (part 1) — pagination following + data-path parity.** API panels previously made a single GET (page 1 only) and always auto-detected the records array. Now a panel follows the connection's configured pagination up to the 5,000-row dashboard ceiling and extracts at the connection's configured `pagination_data_path` when set (matching reports), auto-detecting otherwise:
  - **Styles**: `odata` (`$top`/`$skip`), `offset` (`<limit_param>`/`offset`), `page` (`<limit_param>`/`page`, 1-based), and best-effort `cursor` (follows a common next-cursor key); `none` keeps the single-call behaviour. Paging stops on a short page, at the row ceiling, or at a 40-page safety cap.
  - **Visible**: when it stops with more rows at the source, the panel's `source_capped` flag fires (same footer note as the DB path), so a partial API view is never silently misleading.
  - The dry-run proposal preview still fetches a single bounded page (it only answers "does this panel return data?"). (`lib/api-paginate` + 9 unit tests, `app/api/dashboards/[id]/data`.)

## [1.3.102] - 2026-10-20

### Fixed
- **Row policy (#1) was still clipping dashboard panels to 200.** `queryDatabase` sanitises rows with `sanitiseRows`, which hard-sliced to `MAX_RESULT_ROWS` (200) *before* the new cap/downsample logic ran — so raising the dashboard fetch to 5,000 had no effect and large time-series were silently capped at 200 with no flag. `sanitiseRows` now takes the caller's row ceiling (default unchanged at 200 for chat), and `queryDatabase` passes `fetchN` (cap+1) at every dialect, so dashboards actually receive up to 5,000 rows and the downsample/`source_capped` path fires. (`lib/tools.ts`.)

## [1.3.101] - 2026-10-20

### Changed
- **Robustness #1 — uniform, visible row policy for dashboard panels.** Previously a panel's result size depended on the source: SQLite and API panels were uncapped (a large query could ship tens of thousands of rows to the browser and choke the chart), while Postgres/MySQL/MSSQL/Mongo were silently clipped to 200 rows (so a time-series wanting more than 200 points was quietly truncated with no indication). Now:
  - **Database panels fetch up to 5,000 rows** on dashboards (chat stays at 200), so legitimate multi-point charts aren't clipped; SQLite is now wrapped with the same bounded `LIMIT` as the server dialects.
  - **The route applies one policy to every source** (`lib/dashboard-rows`): large **time-series** (line/area/bar) are **downsampled with LTTB** to ≤1,000 points — preserving the visual shape and both endpoints — and large **tables/other** are capped to ≤1,000 rows.
  - **It's visible, not silent.** Each panel's footer shows a note when its data was trimmed (`↓ 1,000 of 8,640 pts` for a downsample, `first 5,000+ rows` when the source itself had more), with a tooltip explaining and suggesting aggregation in SQL. `queryDatabase` now reports `truncated`, and the panel data carries `meta` (`total_rows`, `returned_rows`, `downsampled`, `truncated`, `source_capped`).
  - Non-row results (e.g. a file-server document) pass through untouched. (`lib/dashboard-rows` + 10 unit tests, `lib/tools.ts` `queryDatabase`, `app/api/dashboards/[id]/data`, `PanelChart`.)

## [1.3.100] - 2026-10-20

### Changed
- **"Edit with AI" dock now adds proposed panels straight to the dashboard** instead of a propose-then-confirm step. When you ask the dock to add/split panels, they're created immediately (and appear live in the grid) — you delete any that aren't right via the panel's × control. The proposal card still lists what was added ("Added to dashboard ✓"); the manual "Add N to dashboard" button only appears as a fallback if the auto-add fails. The assistant's narration no longer says "confirm on the proposal card" in this context. (`DashboardChatDock`, `app/api/chat/route.ts` — the main-chat new-dashboard builder still uses the review-and-save card, since there's no dashboard to delete from yet.)

## [1.3.99] - 2026-10-20

### Added
- **The "Review dashboard" drawer now renders the saved dashboard inline.** After a chat-built dashboard is saved, the drawer previously showed only a "saved — N panels" line and an "Open dashboard →" button. It now also renders the actual panels live (read-only) beneath that line, using the same data endpoint and `PanelChart` renderer as the full dashboard, stacked in a single column sized to the drawer and loaded at the dashboard's auto-detected default window. "Open dashboard →" is unchanged. (`ChatPage` — new `ProposalSavedPreview`.)

## [1.3.98] - 2026-10-20

Re-release of 1.3.97 under a clean tag — the `v1.3.97` tag was accidentally
placed on the previous (1.3.96) commit, so the build built stale code. No code
change from 1.3.97; the fixes below shipped here.

## [1.3.97] - 2026-10-20

### Fixed
- **Changing the time window no longer blanks the whole page.** The structure-load effect depended on `fetchData`, which was re-created on every `timeWindow`/`customFrom`/`customTo` change — so each date keystroke and each Apply re-ran the full load effect and flipped the full-page loader on, reloading header and all. `fetchData` is now stable (it reads the current window from a ref); structure loads **once** per dashboard (the only place the full-page loader is toggled), and a separate effect refetches panel data when the **preset** window changes — so only the panels refresh, the header stays put.
- **The calendar picker no longer refetches on every date change.** Custom `from`/`to` dates are no longer in any fetch-trigger dependency; a custom range is fetched **only** when you click **Apply** (which now shows the refresh spinner).
- **Resizing a panel no longer wipes its content.** The resize path sent `update_panel` with just `{id, w, h}`, and `update_panel` overwrote *every* column — blanking the panel's title, query and source to defaults. `update_panel` now does a **geometry-only** update (touch only `col/row/w/h`) when no content fields are present. (`app/api/dashboards/route.ts`.)

### Changed
- **Dashboard panels moved to a 12-column grid** (from 4 columns) for far finer width control: widths now snap in 1/12ths (quarter = 3, third = 4, half = 6, two-thirds = 8, three-quarter = 9, full = 12) instead of coarse quarters, and heights go up to 3 rows. **Resizing now previews live** during the drag instead of only snapping on release. Existing panels are migrated (`020_dashboard_grid_12col.sql`, `w × 3`) so their proportions are preserved. The panel builder gained a **Height** selector; the AI planner, chat dock and proposal flow default to half-width (6) on the new grid. (`DashboardView`, `PanelChart`, `PanelBuilder`, `DashboardChatDock`, `ChatPage`, `app/api/dashboards/route.ts`, `lib/tools.ts`.)

## [1.3.96] - 2026-10-20

### Added
- **Resize and reorder dashboard panels.** The resize affordance was plumbed but never rendered (no handle element existed, even in the earliest version), so resizing never actually worked. Added a **resize handle** (bottom-right corner) that drives the existing resize logic, and **drag-to-reorder** — grab a panel by its header (a grip appears) and drop it on another to reorder; the new order persists (`reorder_panels` now writes `sort_order`, which is what the auto-flow grid follows). (`PanelChart`, `DashboardView`, `app/api/dashboards/route.ts`.)

### Changed
- **Sandbox demo data now spans the last 14 days** (deterministic) instead of a single historical day. Each day uses the same fixed profile, so time windows genuinely apply and trends have one point per day — and totals stay trivially checkable (N days in the window → N × the per-day value, e.g. 7d → 7 × 629 = 4,403 units). This makes time-window + aggregation behaviour validatable end to end on the built-in source, and preset windows (Today / 7d / 30d) now return data without a custom range. (`lib/tools.ts` sandbox seed.)

## [1.3.95] - 2026-10-20

### Changed
- **Dashboard right pane is now full-height and unified.** The "Edit with AI" pane spans the whole right side of the dashboard (the view is a fixed-height app shell; the panel grid scrolls within its column). The manual panel editor no longer opens as a full-width drawer that pushes the grid down — it now lives in the **same right pane**, with a header toggle to switch between **Edit with AI** (chat) and **Edit panel / Add panel** (the form). Clicking a panel's edit pencil, or "Add panel", opens the form in that pane; `PanelBuilder` gained an `embedded` mode (fills the pane, fields stacked single-column). (`DashboardView`, `PanelBuilder`, `DashboardChatDock`.)

## [1.3.94] - 2026-10-20

### Added
- **Dashboard chat dock — evolve a dashboard in natural language, in place.** An "Edit with AI" button on a native dashboard opens a right-side chat scoped to *that* dashboard. You can:
  - **Add panels** — "add a panel showing downtime by reason". The model proposes new panels (dry-run previewed, with per-panel data/empty/error verdicts); an "Add N to dashboard" button **appends** them to the current dashboard (not a new one) and the grid reloads live.
  - **Edit a panel's presentation** — "change the OEE panel to a bar chart" → `update_dashboard_panel` (chart type / title / subtitle / chart_config only; query and source are left to the add-a-corrected-panel flow for safety).
  - **Remove panels** — "remove the status-mix panel" → `remove_dashboard_panels`.
  - **Ask questions** — "what does the defect-rate panel show?" — plain answers, no change.
  - Server: `/api/chat` accepts a `dashboard_id`; when the owner supplies it, the current panels are injected as context and two dashboard-scoped tools (`update_dashboard_panel`, `remove_dashboard_panels`) are offered **only** in this mode (never in the normal chat). Changes emit a `dashboard_changed` event so the view refreshes immediately. (`components/dashboards/DashboardChatDock.tsx`, `DashboardView`, `app/api/chat/route.ts`.)

## [1.3.93] - 2026-10-20

### Fixed
- **API dashboard panels showed "No data" despite returning records.** The panel executor returned the raw `call_api` result for API panels, but the chart renderer's `normalise()` only understands `{rows}` or a bare array — so a wrapped response (OData, or FactoryOS's `{status,message,data:"<json>"}`) was never parsed and every API panel rendered empty. The dry-run had the same blind spot: it classified any truthy response object as "data" (rows 0), so the proposal looked green while the saved panel was blank. Both now run the API result through `extractApiRecords` (the envelope unwrapper built for the dictionary) → the executor returns real `{rows}` and the dry-run verdict/sample reflect the actual records. API errors are now surfaced instead of silently empty.

## [1.3.92] - 2026-10-20

### Added
- **Dashboards built from chat now open on a time window that covers their data.** The builder's dry-run already samples each panel's rows; it now detects the data's actual time span and stores a per-dashboard default window (`detectSampleTimeRange` + `suggestDefaultWindow` pick the smallest of 24h/7d/30d/90d/1y/all that includes the oldest point). The proposal carries `suggested_window`, the confirm step saves it (new `dashboards.default_time_window` column, migration 019), and `DashboardView` applies it on first load before fetching — so a dashboard over historical data (e.g. the Sandbox demo's April data → "1y") is populated on open instead of blank on "Today". Live data still resolves to a tight recent window.
- **The chat dashboard builder now builds API / OData panels** (multi-source builder complete: database + PRISM + API). `build_dashboard` accepts `source_type: "api"` with the connection id and a request path as the query (e.g. `/A_InspectionResult?$filter=InspectionDate ge {{time_from}}&$top=100&$format=json`).
  - **Source-aware time substitution** — API panels use a new `substituteTimeWindowApi` that injects the window timestamp **unquoted** (an OData `$filter` needs a bare ISO datetime; the SQL variant's quoting would make the filter invalid). Applied in both the dry-run preview and the live executor (which previously did no time substitution for API panels at all).
  - Planner guidance documents the API panel format and the unquoted `{{time_from}}`/`{{time_to}}` convention, and tells the model to use the connection's known fields (from the API dictionary) for filter/select columns.

### Notes
- 9 new unit tests (52 in the plan module; 257 total) covering the OData substitution, time-range detection, and window suggestion.

## [1.3.91] - 2026-10-20

### Fixed
- **Dashboard chart rendering: oversized axis fonts, broken time axis, missing area/stat charts.** On a wide panel the hand-rolled SVG charts rendered at a fixed 400-wide viewBox stretched to the panel width (~1900px), magnifying every 8px label ~5× (the "323440 / 2026-10-" giant text). Fixes:
  - **Native-pixel rendering** — line/area/bar charts now measure their container (`ResizeObserver`) and render the SVG at true pixels (viewBox == width×height), so axis fonts stay ~10px at any panel width.
  - **Axis formatting** — y-axis ticks are compacted (`323440` → `323k`, `1.3M`); x-axis ISO timestamps are formatted (`2026-10-13T00:27…` → `13 Oct 00:27`) and thinned to the available width so they no longer overlap or truncate to "2026-10-".
  - **`area` chart implemented** — it previously fell through to a bar chart, so an area panel over a long series rendered as a solid block of thin bars. `area` now renders a filled line; `line` supports multiple series with a legend.
  - **`stat` chart implemented** — `stat` also fell through to a bar chart; it now renders the KPI number card (same as `number`).
  - Bar chart made responsive too, with compact y-axis and thinned x-labels.

### Notes
- A cumulative counter like PRISM `kWh` (a running meter total) plotted with `agg: SUM` shows a near-flat high line — that's the cumulative value, not per-interval generation. For "energy generated per hour/day", query the per-bucket delta (or plot the raw counter). A planner refinement to prefer deltas for cumulative keys is a candidate follow-up.

## [1.3.90] - 2026-10-20

### Added
- **Dashboard time control: "All time", "Last 90d" and "Last 1y" windows.** A freshly built dashboard over historical data (e.g. the Sandbox demo data, all stamped one day in April) opened blank on the default "Today" window, and no preset reached back far enough — so it *looked* broken when the build and data were fine (confirmed: the same panels return full data over a window that covers the data). "All time" (a ~20-year window) is a one-click way to see everything regardless of data age; 90d/1y fill the gap below it. (`DashboardView` presets + `getTimeWindow` in the panel executor.) A smarter per-dashboard default window (auto-detected from the data during the build) is the planned follow-up.

## [1.3.89] - 2026-10-19

### Fixed
- **PRISM time-series panels no longer error on wide windows** ("Incorrect TsKvQuery. Number of intervals is too high"). An aggregated `telemetry_history` query over a wide dashboard window ÷ a fine interval can exceed ThingsBoard's interval-count limit (e.g. 30 days ÷ 1h = 721 buckets). Since the dashboard window is chosen at runtime, the model can't size the interval safely — so `applyPrismWindow` now clamps the interval up so any window yields at most `MAX_PRISM_INTERVALS` (500) buckets, in both the dry-run preview and the live executor. Planner guidance also nudges the model toward a sensible interval and notes Mosaic auto-coarsens it. Caught by the live end-to-end builder test (the model aggregated at 1h over the preview window). +2 unit tests (43 in the plan module; 248 total).

## [1.3.88] - 2026-10-19

### Fixed
- **API dictionary now unwraps nested / JSON-stringified response envelopes** (the FactoryOS shape). The live extreme test showed the describer drafting an endpoint's *wrapper* fields (`status`, `message`, `data`) instead of the real record fields, because FactoryOS returns `{status, message, data: "<JSON string of {records:[…], page, …}>"}` — the records are JSON-stringified one level down. `extractApiRecords` now (1) parses a JSON-stringified payload field (`data`/`result`/`payload`/`response`/`body`) in place, (2) recurses one level into an envelope wrapper to find the records array when the object looks like a wrapper (has a `status`/`message`/pagination sibling), and (3) returns `[]` for a bare envelope with no discoverable records rather than describing the wrapper. A genuine record that merely has a `data` field is left untouched. +5 unit tests (18 in the module; 246 total).

## [1.3.87] - 2026-10-19

### Fixed
- **PRISM dashboard panels failed to execute** ("PRISM panel query must be valid JSON…") even with a perfectly valid stored query. Root cause: the SQLite layer (`lib/db.ts`) auto-parses any TEXT column whose value starts with `{`/`[` into JSON to mimic Postgres's row shape — so a PRISM panel's JSON `query` came back from the DB as an **object**, and `String(obj)` → `"[object Object]"` → parse failure. (Database/API panels never hit this; their queries aren't JSON.) But Postgres/Neon return a TEXT column as a string, so this was a SQLite-only inconsistency. Fix: exclude the `query` column from JSON auto-parse (it is always a query string, never a JSON value to rehydrate), matching Postgres. Belt-and-suspenders: `parsePrismQuery` now also accepts an already-parsed object, so the builder dry-run and the executor behave identically on any DB driver. Caught by the live extreme test before sign-off; 2 new unit tests (41 in the plan module).

## [1.3.86] - 2026-10-19

### Added
- **Chat dashboard builder now builds PRISM (IoT telemetry) panels**, not just SQL. "Build me a dashboard of solar generation" over a PRISM instance now works end-to-end: propose → dry-run preview → confirm → live panels.
  - **`build_dashboard` accepts `source_type: "prism"`** — the panel `query` is a JSON string of `query_prism` params (e.g. `{"operation":"telemetry_history","entity_type":"DEVICE","entity_id":"<uuid>","keys":["kWh"],"agg":"SUM","interval":3600000}` for a trend, or `telemetry_latest` for a current value). The tool spec and planner guidance document the format and instruct the model to resolve a device `entity_id` (via `query_prism` `devices`) and use the instance's known telemetry keys.
  - **Source-aware time handling** — PRISM panels don't use the `{{time_from}}` string placeholder (that's SQL/quoted). Instead the executor and dry-run inject the dashboard window as **epoch-ms** `startTs`/`endTs` into the parsed params for time-series ops (`applyPrismWindow`); `telemetry_latest` takes no window.
  - **Telemetry → rows adapter** (`prismSeriesToRows`) — `telemetry_history` `{series:{key:[{ts,value}]}}` is merged into ts-sorted rows `[{ts, <key>}]` (numeric strings coerced to numbers); `telemetry_latest` becomes a single row; `devices`/`assets` pass through. The panel renderer consumes the same `{rows}` shape as SQL panels.
  - **Executor + dry-run `prism` branches** (`app/api/dashboards/[id]/data`, `lib/dashboard-build`). The dry-run previews over a recent 30-day window (telemetry is recent; a 10-year window would bucket mostly-empty) and caps preview points; the saved panel runs under the dashboard's own global time window.
  - **Plan-time validation** — a PRISM panel's JSON query is parsed and checked for an `operation` in `validatePanelShape`, so a malformed panel is caught before anything is shown. Persist path already safe: `denyNonReadonly` skips non-database sources, so the SQL write-guard never false-rejects a PRISM panel.
- 13 new unit tests (39 in the plan module; 252 total) covering `parsePrismQuery`, `applyPrismWindow` (epoch-ms injection, latest = no window, no mutation), `prismSeriesToRows` (history merge + numeric coercion, latest, passthrough, empty), and prism panel-shape validation.

## [1.3.85] - 2026-10-19

### Added
- **Semantic dictionary now covers API sources** (multi-source extension, step 2). The dictionary documented SQL tables/columns and PRISM telemetry keys; it now also describes an API connection's record fields so every AI call over that API understands opaque field names.
  - **`/api/semantic` `generate` gained an `api` branch** — fetches a sample of records from the connection via `call_api`, normalises whatever envelope the API returns (bare array, OData V4 `{value:[]}`, OData V2 `{d:{results:[]}}`, a `{data|results|items:[]}` wrapper, any array-of-objects property, or a single object), unions the top-level fields, and asks the model to describe the non-obvious ones (`object_key` = field name). Every exit carries an actionable reason (connection unreachable, API error, no records to sample, no describable fields, AI step failed) and a success summary.
  - **"Describe" button on each API connection** (Settings → APIs) opens the dictionary editor (`SemanticDescriptionsModal` with `source_type="api"`); admin-gated, same propose→confirm loop. The manual "+ Add entry" prompt is now source-aware (bare field name for API/PRISM, `table.column` for databases).
  - **API field descriptions are injected into the chat prompt** — folded into each connection's line in the `## APIs` catalog as "known fields: …" (via `getSchemaHints('api', <connection id>)`).
- New pure, unit-tested module `lib/api-dictionary.ts` (`extractApiRecords`, `collectApiFields`, `isApiMetaField`) — 13 tests covering every envelope shape, metadata filtering, null-preference, and the field cap.

## [1.3.84] - 2026-10-19

### Added
- **PRISM dictionary auto-describe now validates coverage and fails with an actionable reason.** Every exit of the generate path now tells the user exactly what to fix instead of a silent empty/partial draft, and a successful draft reports its own confidence:
  - **Instance unreachable** → "Couldn't reach PRISM to list devices: … Open Settings → PRISM and use Test connection."
  - **Empty fleet** → "No devices found … Add or activate devices, then retry."
  - **Devices error while listing keys** (≥ half the sample) → diagnosed as auth/connectivity, with a sample error and a pointer to Test connection — distinct from the "no data" case.
  - **Devices present but no timeseries keys** → "…none report timeseries telemetry keys yet. Likely the devices haven't sent data, or values are stored as attributes…" (explicitly *not* blamed on auth).
  - **Sparse** (many devices, ≤2 keys) → drafts anyway but warns the fleet may be warming up.
  - **AI draft step fails** → says the keys were read fine and to retry / check the API key.
  - On success the response carries **diagnostics** (fleet size, devices sampled / with keys / errored, distinct keys, keys with live values, keys described, coverage status) and a **one-line summary** shown in the dictionary editor so the user can judge confidence before saving.
- Key/value fetches now run with **bounded concurrency** (6 in-flight) so a 50-device sample stays responsive against a laggy on-prem gateway, and **per-device errors are captured** rather than silently dropped (so an all-errors run is diagnosable).
- New pure, unit-tested module `lib/prism-dictionary.ts` (`planPrismSample`, `assessPrismCoverage`, `summarizePrismDraft`) with 12 tests covering the union/ranking, the key cap, and every fallback branch (empty fleet, all-errors, no-keys, sparse, huge vocabulary, malformed keys).

### Changed
- `generatePrismDraft` (`app/api/semantic/route.ts`) refactored to use the new module; the dictionary editor (`SemanticDescriptionsModal`) shows the coverage summary and any warning.

## [1.3.83] - 2026-10-19

### Fixed
- **PRISM dictionary auto-describe now captures the whole telemetry vocabulary** instead of a single key. The v1.3.82 generator sampled *one representative device per device type* — but real PRISM/ThingsBoard solar fleets type every device `default` and spread the key vocabulary across devices (one unit reports `kWh`/`kW`, another `v1n`, a weather station `slr_rdtn`). On the live Ornate NTPC instance (101 devices, all type `default`) that collapsed to a single device exposing only `v1n`, so "Describe" drafted one useless entry. The generator now **unions telemetry keys across a broad device sample** (up to 50 devices), ranks them by how many devices report each key, and pulls latest values from the richest devices for units inference. Verified live: 17 distinct keys recovered (`mb_error`, `machine_status`, `total_energy`, `kWh`, `kWh_today`, `kWh_sf`, `kW`, `total_power`, `kW_sf`, `v1n`, `kWh_in`, `kWh_out`, `slr_rdtn`, …) vs 1 before. (`app/api/semantic/route.ts` `generatePrismDraft`.)

## [1.3.82] - 2026-10-19

### Added
- **Semantic dictionary now covers PRISM sources** (multi-source extension, step 1 — the solar/energy win). The dictionary previously only described SQL database tables/columns; it now documents a PRISM instance's cryptic telemetry keys (`kWh_sf`, `v1n`, `mb_error`, `machine_status`, …) so every AI query over PRISM understands them.
  - **New `keys` operation on `query_prism`** — lists the available telemetry key names for a device/asset (ThingsBoard `keys/timeseries`).
  - **`/api/semantic` `generate` gained a PRISM branch** — lists devices, samples one representative device per type for its key list + latest values, and asks the model to draft a units-aware description per key (`lib/ai/describe-schema` generalised from SQL-only to "tables/columns, telemetry keys, or API fields").
  - **"Describe" button on each PRISM instance** (Settings → PRISM) opens the same dictionary editor (`SemanticDescriptionsModal` with `source_type="prism"`); admin-gated, same propose→confirm loop.
  - **PRISM key descriptions are injected into the chat prompt** — folded into the `query_prism` instance catalog so the agent sees "known telemetry keys: kWh_sf = …; v1n = …" alongside each instance.
  - (API-source dictionary and the builder generation for PRISM/API follow in v1.3.83; design in `claude/mosaic-dashboard-multisource-design.md`.)

## [1.3.81] - 2026-10-19

### Changed
- **Dashboard builder dry-run now previews time-filtered panels over a wide (~10-year) window** instead of a fixed last-30-days. A panel that filters on `{{time_from}}`/`{{time_to}}` was correctly reported "empty" whenever the source's data fell outside the last 30 days (e.g. the sandbox's April data checked in October), making a valid panel look broken in the proposal. The preview now answers "does this panel return data?" regardless of how old the data is; the saved dashboard still runs under its own top-right time window. (`lib/dashboard-build.ts` `previewWindow`.)

## [1.3.80] - 2026-10-19

### Added / Changed
- **Dashboard builder — the complete loop.** Request in chat → validate in the right-side review panel → publish → appears in the Dashboards menu and leaves a link in the chat.
  - **Proposal now opens in the resizable right-side review panel** (same chrome as file/map/research review), instead of an inline card. The chat message keeps a "Dashboard proposal — review" chip to reopen it. (`DashboardProposalPanel` in `components/ChatPage.tsx`.)
  - **After publishing, the chat message shows a persistent "Open dashboard: <title> →" link**, so the created dashboard is reachable from the conversation for future reference (and it's listed in the Dashboards menu as before).
- **Fixed: builder dashboards now obey the global time control.** The top-right time-window selector drives panels via `{{time_from}}`/`{{time_to}}`/`{{interval}}` placeholders, but the substitution injected a raw, unquoted timestamp — so time-filtered SQL broke and the planner dropped the filters. New shared `substituteTimeWindow` (`lib/dashboard-plan.ts`, unit-tested) injects a **quoted** timestamp and absorbs any quotes the author already wrote, used by both the dashboard data route and the builder dry-run. The planner is now instructed to add `{{time_from}}`/`{{time_to}}` filters on time-series panels, so saved dashboards respond to the global window. (No separate aggregation selector yet — the bucket interval is tied to the window via `{{interval}}`.)
- 4 new unit tests (26 for the plan module; 201 total).

## [1.3.79] - 2026-10-19

### Hardened / Fixed
- **Dashboard write boundary (`/api/dashboards`) hardened** — found by an adversarial pass against the live v1.3.78 deployment (the Save path the chat builder's proposal card uses). The chat builder itself passed its end-to-end security test: a plan containing `DELETE FROM machines` was classified `error` and never executed (blocked by the read-only guard before run). But the persist API underneath had gaps, now closed:
  - **IDOR on panels** — `update_panel`, `delete_panel` and `reorder_panels` modified/deleted a panel by id with **no ownership check**, so any signed-in user could alter another user's panels by guessing ids. All three are now scoped to panels on the caller's own dashboards (`update_panel` returns 404 for a panel the caller doesn't own; delete/reorder are owner-scoped in the WHERE clause).
  - **No panel cap** — `add_panel` accepted unlimited panels per dashboard (60 added freely in the test), and the dashboard data route runs every panel query on load. Capped at `MAX_PANELS_PER_DASHBOARD = 50`.
  - **Non-read-only panel queries could be stored** — `add_panel`/`update_panel` now reject a non-SELECT query for database panels at write time (`readonlyGuard`, dialect-aware), defence-in-depth on top of the executor's run-time guard.
  - Confirmed already-correct: `add_panel` required-field validation (400), cross-user `add_panel` blocked (404 via dashboard ownership), non-owner `delete_dashboard` deletes nothing.

## [1.3.78] - 2026-10-19

### Added
- **Chat-native dashboard builder (Phase 1B)** — ask in chat ("build a dashboard for plant performance: daily generation, availability by inverter, top 5 underperformers") and Mosaic proposes a whole multi-panel dashboard with **live sample data**, which you confirm/edit/drop before anything is saved. Design: `claude/mosaic-dashboard-chat-builder-design.md`.
  - **`build_dashboard` tool** (lib/tools.ts spec; handled inline in the chat route like deep_research). The model emits a typed plan — title + up to 12 panels, each `{source_type, source_id, SQL SELECT, chart_type, …}`.
  - **Server dry-run + validate** (`lib/dashboard-build.ts` + pure, unit-tested `lib/dashboard-plan.ts`): every panel is shape-checked, its query passed through the same read-only whitelist as `query_database` (rejects non-SELECT, stacked statements), bounded with a preview `LIMIT`/`TOP`, executed read-only via the existing panel executor path, and classified `data | empty | error | invalid` with a real row sample. `{{time_from}}/{{time_to}}` panels run against a default 30-day preview window.
  - **Proposal card in chat** (`DashboardProposalCard`): a grid of live-preview tiles, each with a green/amber/red verdict, the reason when empty/error, and a sample of real rows. Per tile: include/exclude, edit title/chart/SQL. **Save** persists the included panels via the existing `create_dashboard` / `add_panel` actions and opens the new dashboard. Nothing is written until you save.
  - 22 unit tests for the plan logic (read-only guard, preview-limit for every dialect, result classifier, plan/panel validation); `build_dashboard` added to the build-phase tool set so it's never starved by the tool budget. Database (SQL) sources this phase; API/PRISM planning is a later phase.

## [1.3.77] - 2026-10-19

### Hardened
- **Semantic dictionary made bulletproof against hostile/oversized input** — found by an adversarial test pass against the live v1.3.76 deployment before building the programmatic (chat) writer on top of it. Three real robustness gaps closed in `/api/semantic` upsert + `lib/semantic.ts`:
  - **Description length cap** — descriptions are now sanitized and bounded to 500 chars at rest (a 20,000-char value was previously stored verbatim). `sanitizeDescription()` also strips control characters and collapses all whitespace (newlines included) to single spaces, so stored values are single-line, bounded, and free of the newline/control shape a prompt-injection attempt in sample data could otherwise carry through the AI drafter into a system prompt. `clip()` applies the same stripping again at prompt-build time (defence in depth).
  - **Item-count cap** — an upsert of more than 500 items is rejected 400 (2,000 items were previously all accepted → table/prompt bloat).
  - **Object-key cap** — an `object_key` over 300 chars is rejected 400 (a 5,008-char key was previously stored).
  - **source_type allow-list** — must be one of database/api/file/prism, else 400.
  - **Prompt-budget guard** — `columnGloss` now glosses at most 40 columns per table, so a very large dictionary cannot starve the schema block.
  - Confirmed already-correct (unchanged): empty/whitespace description clears the entry; generate on a bad/non-SQL source returns a clean 400 / empty draft without crashing; duplicate keys in one payload are last-wins; unknown action → 400. 6 new unit tests (15 total in `lib/semantic.test.ts`).

## [1.3.76] - 2026-10-19

### Added
- **Semantic schema dictionary — plain-language table/column descriptions that make NL→SQL reliable on cryptic industrial schemas.** This is Phase 1A of the conversational dashboard builder (design: `claude/mosaic-dashboard-chat-builder-design.md`), but it improves every AI query path immediately (chat, PanelBuilder, future dashboard builder). It complements the existing `metric_definitions` business-metric layer: that one holds metrics/entities/terms, this one holds the data-dictionary — what an opaque column like `kWh_sf`, `v1n`, `mb_error` or `machine_status` actually means.
  - **New `semantic_descriptions` table** (migration 018): per-source table/column descriptions, unique on `(source_type, source_id, object_key)`.
  - **Woven into the schema block the model already sees** (`formatSchemaForPrompt` now takes a hints map): each described table is annotated and described columns get a compact gloss, so the model stops guessing at opaque names. Degrades silently to the plain schema when no descriptions exist. Loaded in the chat route's schema injection (`lib/semantic.ts`, unit-tested).
  - **AI auto-describe (propose → confirm loop):** `/api/semantic` `generate` pulls the real schema + sample rows and makes one bounded model call to draft a description per table/column; the user reviews, edits, and saves (`upsert`). Same propose→confirm pattern as the data-source "Test with AI" flow. CRUD + generate are admin-gated; reads are available to any signed-in user so the dictionary feeds everyone's queries.
  - **UI:** a "Describe" action on each database connection in Settings → Databases opens a dictionary editor (`SemanticDescriptionsModal`) — "Describe with AI", edit inline, save.

### Fixed
- **Chat media uploads: hardened ingestion to end "network error" / silent drop-offs.** Uploaded images and documents *were* reaching the model (images → native vision, docs → server-side text extraction), but ingestion failed in ways that looked like a network error or a file that simply did nothing. Root causes and fixes:
  - **HEIC/HEIF photos (the iPhone default) silently failed.** They matched neither the image whitelist nor a document type, so they fell into the text extractor, returned "no extractable text," and the turn appeared to do nothing — and Claude's vision API can't read HEIC anyway. The client now **transcodes HEIC→JPEG** in-browser (works on iOS/Safari via canvas); if the browser can't decode it, the file is **rejected with a clear message** ("re-send as JPEG/PNG") instead of vanishing.
  - **Full-res images 400-ed the whole request.** No size/dimension guard meant a large photo could exceed Anthropic's per-image limit and fail the entire turn with a generic error. The client now **downscales images to ≤1568px long edge and re-encodes** (PNG stays PNG for crisp screenshots; others → JPEG) before upload; the server re-checks decoded size as a backstop.
  - **Many multi-MB images in one JSON body stalled/reset the POST.** Downscaling plus a per-file size cap, a 20-file count cap, and a combined-payload ceiling keep the request well-bounded.
  - **No read-error handling and no send-gating.** `FileReader` had no `onerror`, and nothing blocked *send* until async reads finished, so a file could be dropped or a message sent without its attachment. Reads now surface errors, each attachment shows a **pending spinner / red "failed" chip with the reason**, send is disabled while any file is preparing, and **image-only messages (no text) can now be sent**.
  - **Server is now a loud safety net:** every unusable file (HEIC, unsupported image type, oversized, unreadable, or truncated document) becomes a **visible notice in the turn** instead of a silent drop or a misrouted document (`lib/attachments.ts`).
  - New shared, isomorphic limits/classifier module (`lib/attachment-limits.ts`) is the single source of truth for both client and server, with unit tests (`lib/attachment-limits.test.ts`).

## [1.3.74] - 2026-10-17

### Fixed
- **Critical: Google (and any role-less) SSO login no longer demotes admins to `user`.** The SSO role-federation code was written for Keycloak — it reads roles from `realm_access.roles` / `resource_access[...].roles`. Google OIDC tokens carry no such claims, so `ssoRoles` was always empty, which the code treated as "no admin role → set `user`," overwriting the stored role on every Google login. Audit trail confirmed a real demotion (`SSO_ROLE_ASSIGNED … previous_role: admin, new_role: user, sso_roles: []`). Fix: role federation now only takes effect when the IdP **actually asserts roles**; an IdP that asserts none leaves the Mosaic-managed role untouched (`app/api/auth/callback/[provider]/route.ts`, decision extracted to tested `lib/sso-role.ts`). Keycloak federation — including legitimate demotions — is unchanged.



### Added
- **Mobile: Phase 1b — comprehensive responsive pass across every page.** Building on the chat shell (1.3.72), the rest of the app is now phone-usable:
  - **AppShell** (the shared nav behind Dashboards, Reports, Query Builder, Rules, Connectors) gets the same mobile treatment: sidebar → slide-over drawer with a hamburger top bar (section title shown), backdrop, auto-close on navigate. One change, five pages fixed.
  - **Settings** gets its own drawer + hamburger top bar (shows the active tab), and its content padding tightens on mobile.
  - **Fixed multi-column layouts collapse on phones:** the dashboard panel grid (4-col → 1), the Rules grids (3/4-col → 1–2 col), via a global `@media` rule that overrides the components' inline grid columns (`data-panel-grid` / `data-rgrid` / `data-rgrid-2`).
  - **Two-pane editors stack:** the report Template Builder's fixed 320px side panel drops below the editor on mobile (`data-rsplit`), and the page scrolls instead of clipping.
  - Data tables (Reports, dashboard query tables) already scroll horizontally; modals already cap at viewport width — left as-is.
- Shared `useIsMobile` hook (`lib/useIsMobile.ts`) now drives all three shells (chat, AppShell, settings).

### Note
- This makes every page navigable and readable on a phone. Per-tab polish inside the heaviest Settings sub-tabs (Databases/APIs builders) and true mobile-optimised data entry are follow-ups, as is Phase 2 (SSE reconnect/resume + Web Push).

## [1.3.72] - 2026-10-16

### Added
- **Mobile: Phase 1 — installable PWA + mobile chat shell.** Mosaic now installs to a phone's home screen (web manifest, maskable icons, Apple touch icon, `black-translucent` status bar) and runs full-screen standalone, with a conservative service worker that caches only static assets + an offline fallback page (never API or authenticated HTML). The chat surface is now phone-native below a 760px breakpoint: the sidebar becomes a slide-over **drawer** (hamburger in a mobile top bar, backdrop, auto-closes on select/new chat), the file/map/research panels open as **full-screen sheets**, the composer docks to the bottom with home-indicator safe-area padding, message gutters tighten, and the desktop resize handles don't render. Desktop above the breakpoint is byte-for-byte unchanged.
- The root layout now sets the mobile **viewport** (`width=device-width`, `viewport-fit=cover`, per-mode `theme-color`) — previously absent, which made the app render desktop-zoomed on phones — plus safe-area CSS vars and `100dvh` sizing.

### Note
- This is Phase 1. Phase 2 (SSE reconnect/resume so long reports survive a screen-lock, and Web Push) and an optional Phase 3 (Capacitor store wrapper) are planned separately.

## [1.3.71] - 2026-10-15

### Added
- **Chat folders.** Organise conversations in the sidebar into per-user folders. A "New folder" button sits above the chat list; folders are collapsible (with a count), rename in place, and delete (chats inside move to Ungrouped, not deleted — collapse state persists per browser). Each chat has a hover menu to move it into a folder, create a folder and move it there, or remove it from its folder. Backed by a new `chat_folders` table + `conversations.folder_id` (migration `017_chat_folders.sql`, plus setup for fresh installs), a `/api/folders` CRUD route, and `PATCH /api/conversations/[id]` extended to move a chat between folders.
- **Resizable panels.** The sidebar and the right-hand panel (file preview / map / research workspace) now have draggable dividers, and their widths persist per browser (`localStorage`). Sidebar clamps 200–460px, the right panel 320–1100px; the sidebar collapse toggle still works.

## [1.3.70] - 2026-10-15

### Note
- Re-release of **1.3.69** under a fresh tag. The `v1.3.69` tag was accidentally created on the previous commit (the v1.3.68 HEAD) before the chat-budget commit was pulled, so it would have shipped the wrong code. No code changes beyond 1.3.69 — the chat anti-silent-failure + phased tool-call budget fix below is the payload.

## [1.3.69] - 2026-10-15

### Fixed
- **Chat turns can no longer fail silently, and data-heavy reports no longer get cut off by the tool-call budget.** A "last 1 month" report hit the agent's hard `TOOL_CALL_BUDGET` (was 20) during data-gathering; the loop then forced a no-tools synthesis turn *before* the report was built, that turn produced no text, and — because the message is only streamed/persisted when it is non-empty — the user got a blank reply with no error. Two fixes in `app/api/chat/route.ts`:
  1. **Anti-silent-failure guard.** If a turn ends with empty output, the user now gets a clear message (tool-call limit reached; narrow the request or reply "continue") that is also persisted — never a blank reply.
  2. **Phased, less brittle budget** (`lib/chat-budget.ts`). The budget is raised 20 → 40 and made env-configurable (`CHAT_TOOL_CALL_BUDGET`). Approaching the cap, the model is nudged to stop opening new sources and build the deliverable. At the cap it enters a **build phase** where only deliverable tools (`run_code`, `render_chart`, `render_map`) are allowed for a small grace (6 calls), so a report is actually built from gathered data instead of being cut off between gathering and building. Only past that grace does it hard-stop to prose.

## [1.3.68] - 2026-10-15

### Added
- **"Discover" in the AI builder's Endpoints pane — multi-source endpoint discovery.** Fixes the *under-coverage* side of the problem (a connection that saved only 1 endpoint). Discovery now tries, in order: (1) an authenticated OpenAPI/Swagger spec, then (2) the server's own **route map** — a Django DEBUG 404 page lists every registered URL pattern. Whatever it finds is run through the deterministic validator, so only real, data-returning collections are proposed. The result shows the source ("via OpenAPI spec" / "via server route map"), a monochrome list of the data endpoints found (with record counts and the detected records key), and a one-click **"Add N endpoints"** that merges them into the draft (de-duped, carrying the records key as `pagination_data_path`). New `discover_endpoints` action (`app/api/api-builder/route.ts`) + `lib/api-discover.ts` (`discoverEndpoints`, `parseDjangoDebugRoutes`, `selectCollectionPaths`). One shared login across the whole sweep (single-flight).

### Why
- The same root cause as 1.3.67, from the opposite side: endpoint *discovery* is unreliable when an API has no reachable machine-readable spec (FactoryOS gates `openapi.json` behind a superuser session), so the agent improvises and under- or over-captures. The FactoryOS route map exposes ~748 real routes, and crucially shows the real data collections are **deep paths** (`mes/assets/oee/`, `core/tenants`) — not the module roots (`/mes`, `/core`) that were being saved and 404ing. Discovery + validation together now yield the real collections, generalising to any API that hides its spec.
- **Scope note:** the route-map source reads Django's DEBUG URL dump, which only exists when `DEBUG=True` (dev/on-prem); a locked-down production app hides it, and there the spec path carries discovery. The UI always names which source found the endpoints.

## [1.3.67] - 2026-10-15

### Added
- **"Validate all" in the AI builder's Endpoints pane.** One click probes every registered endpoint group with a cheap authenticated GET and classifies what actually came back — separating *connected* (auth works) from *serves data* (a real, reachable collection). Each endpoint gets a monochrome status glyph (✓ data · ○ reachable-but-empty · ✕ no data · ⦸ auth · ! error) with the detail in a tooltip, plus a roll-up summary ("3 return data · 40 no data") and a one-click **"Remove N with no data"** to prune dead module-prefix endpoints. A data endpoint also unlocks Publish. Backed by a new deterministic `validate_endpoints` action (`app/api/api-builder/route.ts`) and `classifyProbe` (`lib/api-probe.ts`); the whole sweep shares one login (single-flight) so validating 40+ endpoints doesn't stampede the auth endpoint.
- **AI-led "Test with AI" in the Test & result pane.** Replaces the manual path-typing probe as the primary action: Mosaic picks a real, data-returning path under the selected endpoint group, fills any required query params / path variables itself, probes it, and shows the response here with its reasoning in Ask & refine. The old manual probe (method + path) is still available under an "Advanced" fold.

### Why
- Two attempts at the same FactoryOS API showed the same underlying bug from opposite sides: one connection saved **43** endpoints (40 of them module prefixes that 404), another saved just **1** (discovery truncated). Root cause: endpoint *discovery* is unreliable when an API has no machine-readable spec (FactoryOS gates its OpenAPI schema behind a superuser session), so the agent improvises the endpoint list. The fix separates best-effort *discovery* ("which endpoints exist") from deterministic *validation* ("which endpoints actually return data"), making a connection's real coverage visible and prunable regardless of how it was discovered — and removes the need to type non-obvious probe params by hand.

## [1.3.66] - 2026-10-14

### Removed
- **"Check all sources" button in Settings → Data sources** (and its `/api/datasources/health` endpoint) — it duplicated the in-chat `check_data_sources` health check. The chat health card and the tool remain the single way to run it.

## [1.3.65] - 2026-10-14

### Fixed
- **The AI builder now exposes a "Login URL" (and "Token path") field for `session_token` APIs.** Previously the only editable fields for session-token auth were Username and Password — there was no way to enter the **login URL**, which that auth type requires, so an edited connection could never be made to work from the form (the Base URL shown on the left is read-only). `CRED_FIELDS.session_token` now includes `login_url` and `token_path` (both non-secret, so they don't block Probe), and the new-build path prefills these from the AI's candidate so they aren't blanked. Editing a session-token service now shows its Login URL / Token path, ready to fill or fix.

## [1.3.64] - 2026-10-14

### Changed
- **Removed the "Try" buttons from API connections** (service and per-connection) — live testing is already in the AI builder's Probe step, so Try was redundant.
- **A re-published API service no longer shows a stale "Auth broken" badge.** `upsertApiSource` now resets `auth_status`/`last_auth_error`/`last_auth_check` when a service is updated, so after you edit and republish a connection its health shows neutral until the next real call sets it accurately — instead of keeping the pre-fix "broken" status.

### Fixed (operational note)
- A connection using `session_token` auth needs a **login URL**, not just username/password. The old manual edit form had no field for it, so "fixing credentials" there left `login_url` missing and auth still broken. Editing via the AI builder (now the default) surfaces the login URL as a required field.

## [1.3.63] - 2026-10-14

### Removed
- **Dead `apply_fix` action** in `app/api/api-builder/route.ts` — it was only called by the removed Diagnose panel (and was the source of the "candidate.service required" error). Dropped it and its now-unused imports (`upsertApiSource`, `ApiServiceConfig`, `mergeStoredSecrets`, `audit`/`AUDIT`). The `diagnose` action stays — the builder's "Ask & refine" chat still uses it.

## [1.3.62] - 2026-10-14

### Changed
- **Editing an API connection now opens the AI builder — "Diagnose" removed.** The Diagnose panel (and its `apply_fix` flow, which was erroring with "candidate.service required") is gone. The **Edit** button on a published API service now opens the same **"Add with AI"** builder used to create it, pre-loaded with the service's saved configuration and credentials. You describe what's wrong (or edit the fields), the AI probes the live API and refines the config, and publishing updates the service **in place** (same id). This turns "fix a broken connection" into the same AI-assisted flow as creating one — e.g. add Dev FactoryOS's missing login URL + credentials, probe, republish. `DiagnosePanel` was removed. (Note: republishing re-writes the service's connections, so any per-connection `auth_override` is not preserved across an AI edit; service-level auth is.)

## [1.3.61] - 2026-10-14

### Added
- **Structured health card for `check_data_sources` — in chat and in Settings.** The health check used to come back as a wall of prose. Now its result renders as a compact, scannable **Source health** card: a `{ok}/{total} reachable` summary, sources grouped into **Needs attention** (first) and **Working**, each with a color-coded status dot (green/amber/red), type chip, latency and a one-line detail. In chat the card renders automatically from the tool result and the assistant replies with just a one-line headline + the single next action (it no longer re-lists every source). The same card is available in **Settings → Data sources** behind a **"Check all sources"** button (new `GET /api/datasources/health`, which runs the same bounded, one-probe-per-service check). New reusable `components/SourceHealthCard.tsx`.

## [1.3.60] - 2026-10-14

### Added
- **Bounded tool executor.** The chat loop could emit many tool calls in one turn and ran them through an unbounded `Promise.all`, which stampeded shared resources (connection pools, per-host rate limits, auth logins). Tool fan-out now runs through `mapLimit` with a capped concurrency (`TOOL_FANOUT_CONCURRENCY`, default 6, env-overridable) — a wide turn degrades to "slower", not "mass timeouts". The model can still batch parallel fetches; only how many execute at once is bounded. New `lib/concurrency.ts` (+ tests: order preserved, concurrency cap never exceeded, still parallel).
- **`check_data_sources` health tool — a real "are my sources accessible?" path.** Replaces the pattern where the model fired a separate query per connection (the stampede trigger). One tool call now health-checks **every** configured source — databases, API services, Prism, MCP servers, file servers — with bounded concurrency, a short per-probe timeout and a hard backstop, reusing the existing probes (`runCandidateProbe`, `getPrismToken`, `testMcpEndpoint`, a DB `SELECT 1`, a file-server reachability list). It probes **once per service** (single-flight login), not once per connection, and returns each source's status (`ok` / `auth_failed` / `degraded` / `down`), latency and a short detail, plus a summary. The system prompt routes "list/check all data sources" and "which are up/down" to it. Honours pinned-source scoping.

## [1.3.59] - 2026-10-14

### Fixed
- **Datasource auth login now honours the configured request timeout (was hardcoded 10s).** After the stampede fix (v1.3.58), a single login could still time out: the *data* request already used each service's `request_timeout_ms` (30s by default), but the login handshake was hardcoded to 10s. A real credentialed login (DB lookup + password hash + token mint) on a small or loaded upstream can exceed 10s even though the endpoint is reachable (verified: the failing login endpoint validates in ~120ms but the full credentialed login runs longer). `getSessionToken` / `getOAuth2AccessToken` / `getPrismToken` now take the service's timeout (threaded via `applyAuth` from `call_api`), the default is raised from 10s to 20s, and it's clamped to a 5s–60s range. Tests assert the timeout is threaded through (`AbortSignal.timeout` called with the configured value / the 20s default).

### Note (not a code issue)
- The "Dev FactoryOS" connection is recorded as `broken: session_token auth requires login_url` — it simply has **no login URL configured** in its connection settings; set that for it to authenticate. "API source" (myfactory) and Prism were login *timeouts*, addressed above.

## [1.3.58] - 2026-10-14

### Fixed
- **Datasource auth login stampede — mass "The operation was aborted due to timeout" when checking many sources at once.** API connections (session_token / OAuth2) and Prism authenticate with a login handshake before the first call, and the token is cached only *after* a successful login. When many connections that share one auth service were queried in the same turn (e.g. "list all data sources and check they're accessible"), the token was cold so **every** concurrent caller missed the cache and fired its own login simultaneously — stampeding the external auth endpoint until all of them hit the 10s timeout. The datasources were not actually down (connectivity to each was verified healthy); it was a thundering herd of logins.
  - Fix: **single-flight** on all three token paths (`getOAuth2AccessToken`, `getSessionToken`, `getPrismToken`) in `lib/api-auth.ts` — concurrent cold-cache logins for the same service now collapse into one in-flight request; the first logs in and the rest await that result. Regression test (`lib/api-auth.test.ts`): 25 concurrent cold logins for one service → exactly 1 login call.
  - Note: this collapses the common case where connections share an auth service. A "check all data sources" that spans many *distinct* slow external services could still be slow; a dedicated bounded-concurrency health check is a possible follow-up.

## [1.3.57] - 2026-10-14

### Fixed
- **Memory settings tab no longer looks cramped / edge-to-edge.** The shared `Card` primitive has no internal padding, and the Memory composer and list placed their inputs directly inside it, so fields sat flush against the card border with no margin. Added proper internal padding, and redesigned the tab: the category picker is now a **segmented control** (Preference / Fact / Project shown at once instead of a dropdown), a **saved count** sits next to the "Saved memories" header, the "Add memory" button is a primary action aligned right, and the empty state is a real placeholder card instead of a bare line. No API/behaviour change.

## [1.3.56] - 2026-10-14

### Changed
- **Deep Diagnose survives a synthesis failure.** If the final RCA synthesis call fails (model/network error), the run no longer loses everything — it now falls back to surfacing the **supported hypotheses (highest-confidence first) as the ranked causes**, so the engineer still gets the per-hypothesis verdicts and evidence that already ran, with a clear note that synthesis didn't complete.

### Tests
- **Deep Diagnose extreme-test pass** (`tests/research/diagnose-extreme.test.ts`, 19/19): malformed/absent `===VERDICT===` and `===CAUSES===` JSON, invalid verdict values, out-of-range/non-numeric confidence clamping, non-array evidence, empty plan → fallback hypothesis, overflowing plan capped at MAX_H, **sub-agent failure isolation** (one hypothesis' model call throws, siblings still resolve), the **synthesis-failure fallback** above, tool-budget exhaustion → forced verdict, `strictSources` blocking an unscoped source-tool call, and read-only governance (sub-agents never get `run_code`/write/recursion tools).
- **CI is now trustworthy:** fixed a stale `lib/rca.test.ts` assertion (`'oee'` is intentionally an RCA keyword) — full vitest suite green (109 tests) — and wired the standalone tsx suites (`tests/research/*`, `tests/map/*`) into the CI Test gate via a pinned `tsx`, so a regression in deep_research / deep_diagnose / render_map / the heartbeat & workspace snapshots now fails the build.

## [1.3.55] - 2026-10-14

### Fixed
- **The Research/Diagnosis workspace panel can now be reopened — it is no longer lost once closed or after a reload.** Previously the panel was driven only by transient live state (`research`), which held just the latest run and was never persisted, so closing the panel (or reopening the conversation from history) left only the main-chat text with no way back to the sub-agent workspace. Now `runResearch` / `runDiagnose` return a serialisable **workspace snapshot** (mode, each sub-agent's headline/bullets/source-links or verdict/confidence, ranked causes + checks for diagnose, counts), the chat route streams it in the tool result **and persists it on the assistant message** (`tool_calls`), and the "Research workspace / Diagnosis workspace" chip under each message reopens the panel from that per-message snapshot. Works for multiple research messages in one conversation and survives a page reload; during an in-flight run the chip falls back to the live state.
  - Verified: `tests/research/workspace.test.ts` (16/16) — snapshot shape for both research and diagnose, structured finding + source links preserved, ranked causes/checks preserved, and JSON-serialisability. Research (24/24), finding (10/10), diagnose (9/9) and heartbeat (18/18) suites still green.

## [1.3.54] - 2026-10-14

### Added
- **Collapsible sub-agent cards + overall progress bar in the Research/Diagnosis workspace.** Each sub-agent (and each diagnose hypothesis) card now collapses to a single header row — chevron, title, status badge — and **starts collapsed by default**, so a run with several sub-agents is scannable at a glance instead of a long scroll of findings. Click any card to expand its working + output; an **Expand all / Collapse all** control sits by the section header. A **progress bar across the top of the panel** fills as sub-agents complete (8–90% during the run, ~95% while synthesising, 100% done), with the live percentage shown in the header subtitle. Collapsed running cards keep a pulsing status dot so liveness is still visible. Same component powers both the research and diagnose panels.

## [1.3.53] - 2026-10-14

### Changed
- **Research sub-agent findings are now structured, not a wall of text.** Each research sub-agent ends its final message with a `===FINDING===` JSON trailer — a one-line **headline** (the key takeaway) plus up to five **key-fact bullets** (figures, named players, specific facts) — mirroring the `===VERDICT===` pattern the diagnose sub-agents already use. The Research workspace panel renders the headline, the bullet list, and the sub-agent's **top sources as clickable chips**, instead of dumping the raw model prose into one unstyled block. The prose summary is still kept (trailer stripped) and fed to the synthesis step, so the final briefing is unchanged. Parsing is best-effort: a sub-agent that omits the trailer degrades gracefully to its raw summary — no headline/bullets, same as before.
  - Verified by a fake-model test pass: `tests/research/finding.test.ts` (10/10) — headline/bullets parsed, marker stripped from both headline and summary, bullets kept short, source chips emitted, and the no-trailer fallback. Research orchestrator (24/24) and SSE heartbeat (18/18) suites still green.

## [1.3.52] - 2026-10-14

### Fixed
- **Long research/diagnose runs no longer drop with "Error: network error".** A `deep_research` / `deep_diagnose` turn has silent windows where the server is awaiting a single long model call and emits no SSE events — the lead planning call, a sub-agent mid model-round, and above all the **synthesis gap** between `research_synthesizing` and `research_done`. Safari (and some proxies) tear down a streaming fetch that goes idle during those windows; the client's reader threw, and because no assistant text had streamed yet the catch wrote `Error: <message>` into the empty bubble (on Safari, literally "network error"). The server kept working — the v1.3.43 `cancel()` guard turned the disconnect into a clean no-op, so nothing was logged — but the user saw a failed run even though sub-agents had produced real findings.
  - Fix: a lightweight **SSE heartbeat** (`{type:'ping'}` every 10s) runs for the life of every chat stream and is cleared in `finally`, so the connection is never idle long enough to be dropped. The client ignores unknown event types, so pings are harmless. Also set `X-Accel-Buffering: no` on the response as belt-and-suspenders against any buffering proxy (Caddy already auto-flushes `text/event-stream`). No version-gating — this is a pure reliability fix that applies to all long turns (including `run_code`).

## [1.3.51] - 2026-10-14

### Added
- **Deep Diagnose — multi-agent root-cause analysis (Phase 3.1).** For an equipment fault/breakdown, a new `deep_diagnose` tool runs a diagnostic variant of the research orchestrator: the lead forms 3–6 **testable failure-mode hypotheses** (telemetry, alarms, maintenance, neighbouring assets, setpoints, sensor quality), each **hypothesis sub-agent** tests one against your telemetry/alarms/history data in parallel and returns a **verdict (supported / refuted / inconclusive) + confidence + evidence**, and synthesis produces **ranked probable causes with confidence, evidence, and recommended next checks**. The right panel is a live **Diagnosis workspace** — hypothesis cards with verdict badges and confidence bars, resolving into the ranked-cause board. Streams the same workspace events in `diagnose` mode.
  - **Scope hardening (folded in from the sub-agent review):** diagnostic sub-agents are given the **data-source catalog** in their prompt (so they can target internal data), and run with **`strictSources`** — when a source scope is active, a data tool must name an explicit in-scope source (no implicit "resolve your own target" fall-through). The `strictSources` guard was added to `runTool` and is used only by diagnostic sub-agents; the main chat is unchanged.
  - Verified by a fake-model test pass (9/9): hypothesis planning, verdict/confidence parsing, ranked-cause + checks parsing, event ordering in diagnose mode, and both strict/non-strict scope-guard behaviours.

## [1.3.50] - 2026-10-14

### Fixed
- **`fetch_url` now decodes HTML entities in the page title** (e.g. `Hi &amp; Bye` → `Hi & Bye`), matching the body text. Found by the Phase 3 extreme test pass.

### Changed
- Deep-research orchestrator (`lib/research.ts`) is now dependency-injectable (Anthropic client + tool executor) so the full orchestration can be tested deterministically. Added `tests/research/` — 24 orchestrator cases (planning, sub-agent loop, budget cap, concurrency, source de-dupe, synthesis, event ordering, failure isolation, read-only isolation) + a 9-case `fetch_url` suite (content extraction, truncation, redirects, and a 13-URL SSRF matrix). 33/33.

## [1.3.49] - 2026-10-14

### Added
- **Deep research with sub-agents (Phase 3).** For broad / comparative / multi-part questions, Mosaic now runs a `deep_research` investigation: a lead pass decomposes the question into 3–6 focused sub-tasks, each sub-task runs its own bounded, read-only agentic loop (a "sub-agent") in parallel, and a final pass synthesises a **cited briefing**. The right-side panel becomes a live **Research workspace** — the lead agent and each sub-agent with its status (queued → researching → done), the tool it's using right now, and its finding — streamed as it happens (new SSE events `research_plan` / `subagent_status` / `subagent_result` / …). Results come back as a report + numbered sources in chat, and can be turned into a PDF/map.
  - Governance: sub-agents get **read-only research tools only** (web_search, fetch_url, query_database/query_prism/call_api/read_file_server/query_airbyte/query_mcp/combine_sources/stats) — never write actions, `run_code`, memory, or `deep_research` itself (no recursion). Budgets: 2–6 sub-agents, ≤6 tool calls each, 3 running concurrently; the whole run is audited.
- **`fetch_url` tool.** Reads a named public web page's text (HTML stripped, truncated) — complements keyword `web_search` for reading a concrete URL. **SSRF-guarded**: http(s) only; blocks loopback, private/link-local IPs, cloud metadata (169.254.169.254), single-label internal docker hostnames, `.local`/`.internal`, and disallowed redirects. 13/13 guard tests pass.

## [1.3.48] - 2026-10-14

### Fixed
- **Hardened `render_map` coordinate handling (found by the Phase 2 test pass).** The tool now accepts only a real number or a non-empty numeric string for lat/lng — `null`, `undefined`, `''`, `NaN`, booleans and objects are dropped instead of being coerced to `0` (which would have plotted a stray marker at the equator). The map component also guards each marker individually, so one malformed point can never collapse the whole map to the fallback list. Verified by an extreme test pass — 16/16 tool-logic cases + 7/7 headless-browser rendering/fallback cases (markers, escaped popups/XSS, offline-tiles note, Leaflet-unavailable list fallback, 500-point load). Test harness under `tests/map/`.

## [1.3.47] - 2026-10-14

### Added
- **Interactive map in the preview panel (Phase 2 — interactive artifacts).** The right-side panel now renders interactive artifacts, not just files. First one: an interactive **Leaflet map**. A new `render_map` tool plots locations (plants / sites / devices) the model fetched from your data — pan, zoom, click a marker for its label/detail. It opens automatically in the panel, and a map chip in the message reopens it.
  - **Graceful degradation** (for on-prem/air-gapped installs): OpenStreetMap tiles when online; if tiles can't load, markers still render on a plain background with an "offline basemap" note; if Leaflet itself can't initialise, it falls back to a scrollable location list. Never a blank panel.
  - Vector circle markers (no image assets, so no broken-icon issues). `render_map` validates coordinates (lat −90..90, lng −180..180), drops invalid points, caps at 2000, and clamps zoom; it never geocodes server-side (the model must supply real coordinates).
  - The panel is now a generic artifact surface (file | map), so Phase 3's live research/sub-agent view drops into the same slot.

## [1.3.46] - 2026-10-14

### Added
- **Cross-conversation memory (Phase 1 of the chat roadmap).** Mosaic can now remember durable facts about a user across chats — preferences (how they like answers), facts (their terminology, which sites/APIs/devices matter), and project context. Saved explicitly via `remember…` / `forget…` in chat (new `save_memory` / `forget_memory` tools) or on a new **Settings → Memory** page (view / add / edit / delete). Memory is injected as a compact block into the chat system prompt at the start of each turn.
  - Per-user isolation (never shared across users); each user only sees and edits their own memory. New `user_memory` table (migration 016 + setup baselines) and owner-scoped `/api/memory` CRUD.
  - A privacy filter keeps obviously-sensitive content out of the store (passwords, API keys, card/account/ID numbers, health details), on both the tool and the settings page. Per-user caps (200 items, 500 chars each) and exact-duplicate de-dupe.
  - Auto-learning (extracting facts automatically at end of chat) is intentionally deferred to a later, flag-gated phase; v1 is explicit-save only.

## [1.3.45] - 2026-10-14

### Fixed
- **Stray `fontlist-vNNN.json` returned alongside real `run_code` output.** When code used matplotlib, its font cache was written into the sandbox work dir (where `HOME` pointed) and then captured as a "produced file", so a plot or PDF-with-chart came back with an extra JSON file. Matplotlib's cache now lives at `MPLCONFIGDIR=/opt/mplconfig` (outside the work dir, pre-warmed at image build so the first plot is fast), and the file-capture step now prunes hidden dirs/files and `__pycache__`/`.pyc` as a safety net. Verified that every format (png, xlsx, docx, pdf, pptx, csv, json, html, txt, Node) returns exactly the intended file(s) and nothing else.

## [1.3.44] - 2026-10-14

### Added
- **In-chat file previewer (Claude-style right-side panel).** Clicking any file produced by `run_code` (or an inline image) now opens a docked preview panel instead of a raw download. A generic renderer registry keyed by extension/MIME handles images, PDF, Markdown, code/text, JSON (pretty-printed), CSV/TSV, XLSX (with sheet tabs), and HTML (rendered in a script-disabled sandboxed iframe). Every type falls through to a download card when it can't be previewed, is over a 2 MB inline cap, or fails to parse — so it degrades gracefully rather than breaking. Download stays one click away from the panel header. Front-end only; reuses the existing `/api/files/<id>` endpoint.

## [1.3.43] - 2026-10-14

### Fixed
- **Chat stream crashed with "Controller is already closed" → browser showed "Load failed".** The SSE `send()` enqueued with no guard and the stream had no `cancel()` handler, so if the client connection dropped mid-turn (navigation, a network blip, or a proxy/browser timeout — more likely on a longer `run_code` turn) the next `send()` threw and errored the whole response, which the browser surfaced as "Load failed" even though the file had been produced. `send()` now no-ops once the controller is closed, a `cancel()` handler marks the stream closed on client disconnect, and the agentic loop stops early when the client is gone. Surfaced by a `run_code` spreadsheet request on the live box.
- **Sandbox `/work` not writable by the non-root user.** The `tmpfs` mount at `/work` overrode the image's directory ownership, so the sandbox user (uid 10001) got `PermissionError` creating its per-run work dir and every `run_code` call returned 500. The mount is now `mode=1777` (world-writable + sticky, like `/tmp`). Compose-only change; caught verifying the v1.3.42 deploy on the live box.

## [1.3.42] - 2026-10-14

### Added
- **Code execution + file generation in chat (`run_code`).** Mosaic can now run real Python (or Node.js) in a secure, network-isolated sandbox to *produce files*: spreadsheets (xlsx/csv), Word/PDF reports, chart images, format conversions, and genuine data analysis on data it already fetched. Files written by the code are captured and shown in the chat as download chips (images render inline), served owner-checked from `/api/files/<id>` and auto-expiring after 7 days.
  - New isolated sandbox sidecar (`mosaic-sandbox`, services/sandbox): FastAPI runner on a network-cut Docker network (`internal: true`), non-root user, `no-new-privileges`, tmpfs workdir, and per-exec CPU/memory/file-size/process rlimits with a hard timeout. Bundles pandas, numpy, scipy, matplotlib, openpyxl, XlsxWriter, python-docx, python-pptx, reportlab, fpdf2, Pillow.
  - The sandbox has **no internet and no access to any data source** — the model must fetch data first (query_database/call_api/query_prism) and embed it in the code, so execution stays sealed.
  - New `generated_files` table + storage (migration 015; bytes on the `/data` volume, metadata/ownership in DB) and a download endpoint with inline/attachment handling.

> Deploy note: this release adds the `mosaic-sandbox` container. The box's `docker-compose.yml` must be updated (new service + `sandbox-net` network + `SANDBOX_URL`) before `docker compose up -d`.

## [1.3.41] - 2026-10-13

### Fixed
- **Chat silently truncated list/telemetry results, hiding records.** Every tool result was capped at 8,000 chars (~2K tokens), so a 101-device Prism list (~12K chars) was cut to ~75 devices — and the model then reported data as "missing" when it simply couldn't see it. The cap is now tool-aware: query_prism 40k, query_database / query_airbyte / call_api 32k, default 12k. The truncation note is clearer that the result is partial, and the history char budget was raised to match.
- **Prism telemetry "fetch failed" on concurrent calls.** `tbGet` made a single fetch with no retry, so when several telemetry calls ran at once against an on-prem gateway it would intermittently return a bare "fetch failed". It now retries transient network failures (3 attempts, backoff) and, if it still can't, returns a clear message explaining the gateway is dropping concurrent requests.

## [1.3.40] - 2026-10-12

### Fixed
- **Chat source picker was missing Prism, file servers, and MCP servers.** The picker only loaded databases, API connections, and Airbyte, so a newly added Prism instance (or file server / MCP server) never appeared and couldn't be selected. It now loads all source types.

### Changed
- **Source picker is organised by category with search.** Instead of one long flat list (which got unwieldy with dozens of API connection groups), sources are grouped into collapsible categories — Databases, APIs, File servers, Prism, Airbyte, MCP — each with a count. Large categories start collapsed, small ones expanded, and a search box at the top filters across all sources (by name, service, or host). API connections show their parent service inline. Pinning no longer closes the menu, so several sources can be selected in one go.

## [1.3.39] - 2026-10-12

### Added
- **Editable API source name in the AI builder.** The builder previously showed a read-only "API source" name with no way to change it. The Name field in the Draft pane is now an editable input, so you can name the source before (or while) building; the name is saved on Save as draft / Publish. The agent also now defaults the name to the API's own title (e.g. the OpenAPI `info.title`) instead of a generic "API source".

## [1.3.38] - 2026-10-12

### Fixed
- **Chat 400 "unexpected tool_use_id found in tool_result blocks" on multi-tool turns.** When the model made several tool calls (now common, since API sources actually work), history trimming (the last-40-messages slice and the char-budget `trimHistory`) could cut between an assistant's `tool_use` and the following user's `tool_result`, leaving an orphaned tool block. The Anthropic API then rejected the whole request. Added `sanitizeHistory` (lib/chat-history.ts, unit-tested) which runs before every model call and drops any unmatched `tool_use`/`tool_result` on either side (removing emptied messages), so the request is always well-formed regardless of trimming.

## [1.3.37] - 2026-10-12

### Added
- **Agentic builder can now discover auth-gated API specs.** Some APIs serve their own OpenAPI spec behind login (e.g. `GET /api/openapi.json` → 403 "Superuser session required"). The builder fetched specs unauthenticated, so it couldn't discover these at all. Discovery is now auth-aware as a general primitive: when a spec URL returns 401/403 and credentials are available, the agent logs in against common login endpoints with the server-held credentials, pulls a token from common response paths (e.g. `tokens.access`), and retries the spec with `Authorization: Bearer`. A model-driven `login_probe` also seeds the session. This closes the whole auth-gated-spec class (not a per-API special case). Validated live against a 552-path FactoryOS dev instance: gated spec → login → 739 operations across 43 groups discovered.
- Spec/doc discovery now uses the `lan` SSRF mode, so specs served from on-prem factory boxes (LAN hosts) are reachable, not just public ones. `fetchUrlText` gained `headers` and `ssrf` options and now returns the HTTP `status` so callers can react to 401/403.

## [1.3.36] - 2026-10-12

### Fixed
- **Published API sources were invisible to chat (every Type-2 API source, not just FactoryOS).** The chat's connection-listing query selected a `c.method` column from `api_connections`, which doesn't exist — so the query threw, was swallowed by its `.catch(() => [])`, and returned an empty list. The copilot therefore reported "no API connections" even with a published source and 25 connections. Removed the non-existent column (a connection is a base path; method is chosen per call via `call_api`), so published API sources now appear. Also reworded the per-connection prompt line to show the base path and note that any method/sub-path can be called under it, instead of implying GET-only.

## [1.3.35] - 2026-10-12

### Changed
- **The AI builder is now a full-page view, not stacked above the list.** Opening Add with AI / Resume previously rendered the builder inline *above* the whole API-connections list and the import header, so it never felt like a separate page. The builder now replaces the list view entirely (its own title + Close return you to the list), so the landing page is the list and editing a draft is a dedicated page.
- **Removed the irrelevant "Back to describe" on a resumed draft.** It only makes sense for a brand-new Add-with-AI flow; on a resumed draft there's no describe step, so it's hidden (Close returns to the list).
- **No more stacked status banners.** Saving a draft now clears the stale "Resumed draft" hint, so you don't see "Saved as draft" and "Resumed draft" at the same time.

## [1.3.34] - 2026-10-12

### Fixed
- **Resumed draft falsely claimed "credentials filled in".** The resume banner always said credentials were filled, even when the draft had none saved — so the assistant correctly reporting "no login credentials attached" (and Publish staying locked) looked like a contradiction. The banner now reflects reality: if no secrets were loaded, it says the draft has no saved credentials and to enter them.
- **Credentials buried below the endpoint list.** On resume, the "Credentials & details needed" fields rendered after all 25 endpoint groups, so they were easy to miss. They now sit directly under Connection, and are highlighted with a prompt when unfilled.
- **Try-It panel stayed open behind the builder.** Opening Add with AI, Resume, or Diagnose now closes the Try-It panel so it doesn't linger.

## [1.3.33] - 2026-10-12

### Fixed
- **Publish re-locking after a successful verification.** The AI builder gated Publish on the *current* probe result, so after a connection was verified, probing a non-existent path (e.g. a group root like `/accounts/`, which 404s because it isn't a real endpoint) would re-disable Publish. Publish now latches unlocked once *any* probe succeeds this session — the agent's build probe, a manual probe, or an Ask & refine probe all count — and only re-locks when the config materially changes (new build or an applied refine). The helper text now explains that a 404 on a group root doesn't count and to probe a real endpoint.

## [1.3.32] - 2026-10-12

### Fixed
- **"No diagnosis was produced" even though the agent answered.** The diagnose/assist loop only captured an answer if the model called its `finish` tool; when the model replied in prose instead (common for a simple question like "are all endpoints accessible?"), that answer was discarded and the UI showed the fallback message despite a successful probe. The shared engine now keeps the model's final prose as the answer, so Ask & refine and the Diagnose panel show the real response. Applies to both the builder chat and the chat copilot's `diagnose_api_connection`.
- **Black bubble in the Ask & refine / Diagnose chat.** The user message bubble used `var(--accent-bg, …)`, which resolves to the near-black accent in this theme, rendering a black blob with invisible text. Switched to an explicit light-blue tint that reads correctly in both light and dark.

## [1.3.31] - 2026-10-12

### Changed
- **The builder's Refine pane is now an interactive chat ("Ask & refine").** Instead of a one-shot "tell Mosaic what to fix" box that regenerated the whole connection as JSON (and could fail to parse on large specs), you can now hold a conversation about the draft: ask questions ("do all the endpoints work?", "what does the materials endpoint return?") and Mosaic answers by actually probing/reading the spec live, or request a change ("records are under data.results") and apply it to the draft with one click, then Publish. Powered by the same agent as the Diagnose panel, in a new `assist` mode, with the draft (incl. live credentials) sent inline. Fixes the "Expected ',' or ']' … JSON" error from typing a question into the old Refine box.

## [1.3.30] - 2026-10-12

### Added
- **"Connection verified" summary in the AI API builder.** After an agentic build succeeds, the cockpit now shows a clear green banner — "Found N endpoint groups behind <auth> auth and confirmed a live call returned 200 OK" — and states explicitly that auth is shared across every group, so the user does not need to probe each one; publishing registers them all. Removes the ambiguity of having to click through every group to know the build worked.

## [1.3.29] - 2026-10-12

### Added
- **Interactive "Diagnose" troubleshooting for live API connections — in Settings and in chat.** Instead of a one-shot "Build it with AI", you can now troubleshoot a misbehaving connection conversationally. A shared agent (`diagnoseApiConnection`) seeds the same investigation loop (discover spec, login, probe) with an *existing* connection's config + a symptom, reproduces the failure against the live API, root-causes it, and — when it's a config problem — proposes a corrected candidate. Credentials never leave the server: the stored `auth_config` is split into structural fields (shown to the model) and secrets (injected only at probe time), and re-attached on apply.
  - **Settings → APIs:** a **Diagnose** button on each source opens a chat-style panel (symptom → diagnosis + the steps it took + a proposed-fix diff). Applying is admin-only and confirm-gated, re-publishing through the shared upsert and audit-logged.
  - **Chat:** a `diagnose_api_connection` tool (read-only) lets the copilot troubleshoot a source mid-conversation and surface the root cause + proposed fix; `apply_api_fix` applies it, admin-only and behind an explicit two-step confirm (preview → `confirm:true`), audit-logged. Proposed fixes are held server-side by `fix_id` so the large candidate never round-trips through the model.

### Changed
- API source persistence (service + connections upsert, and full-config load with decrypted auth) is now a single shared path (`lib/api-source-store.ts`) used by the services route, the AI builder, and the chat apply tool — one place to audit and evolve.

## [1.3.28] - 2026-10-12

### Fixed
- **Agentic builder no longer 404s on every probe when a spec has a shared mount prefix.** FactoryOS's spec has an empty `servers` list and every path already carries a `/api` prefix. The builder was told the base URL was `…/api`, then probed `…/api` + `/api/...` → a doubled prefix → 404 on all 188 endpoints; grouping also collapsed to a single bogus `api` group. The OpenAPI summariser now detects a shared mount prefix (`/api`, `/v1`, …), resolves the base URL from the spec's own origin (per the OpenAPI default when `servers` is empty), folds the prefix into a `suggestedBaseUrl`, groups on the real segments beneath it, and returns every path relative to that base. The agent uses `suggestedBaseUrl` verbatim and never re-adds the prefix. FactoryOS now resolves to base `https://myfactory.ugx.ai/api` with 25 real groups (accounts, assets, core, manufacturing, orders, …). The peel is guarded so a genuine single-group API (e.g. all paths under `/assets`, where `/assets` is itself an endpoint) is not over-stripped.

## [1.3.27] - 2026-10-12

### Fixed
- **Agentic builder now reads the full spec and covers the whole API.** The doc fetcher capped text at 200k chars, so a large OpenAPI spec (e.g. FactoryOS at ~267 KB) was truncated before it parsed — the agent fell back to the docs page and only registered the two or three endpoints it happened to probe. Spec fetches now use a much larger cap so the JSON parses, the summariser reports the endpoint **groups**, and the agent registers a connection per group (base path) after confirming auth with a probe or two — so the whole API is reachable, not just what it touched.


## [1.3.26] - 2026-10-12

### Fixed
- **AI builders now reliably get the Anthropic key.** The API/connector builders and scheduled report narratives constructed their Anthropic client with a bare `new Anthropic()`, which only reads the `ANTHROPIC_API_KEY` env var — but on this deployment the key lives in the database (`kv_settings`). On a freshly started container (before any chat request happened to warm the env), those LLM calls had no key and failed, which is a major reason the AI builder appeared not to work. All of them now resolve the key via `getKey('ANTHROPIC_API_KEY')` and pass it explicitly, like chat and model resolution already do.

## [1.3.25] - 2026-10-12

### Added
- **Agentic API builder.** "Build it with AI" now investigates the API end-to-end instead of guessing from one prompt: it discovers the OpenAPI/Swagger spec at common locations, reads the auth scheme and login endpoint, **logs in for real and inspects the raw response to find where the token actually lives** (e.g. `tokens.access`, not an assumed `access_token`), then probes a cheap endpoint to confirm the whole chain — iterating until it works. It lands a verified, already-probed connection in the cockpit with a transcript of what it did. Optional credentials in the describe step let it self-drive; "Quick draft" keeps the one-shot path. Credentials are injected server-side and never appear in a model prompt or the candidate.
- Shared, SSRF-guarded probe lib (`runCandidateProbe` + `inspectLogin`) and an OpenAPI/Swagger summariser so large specs fit the agent's context.

## [1.3.24] - 2026-10-11

### Added
- **API sources — draft vs published.** A custom API source can now be saved mid-build as a **draft** and resumed later (handy when testing a tricky API takes a while). In the AI builder cockpit: **Save as draft** (always available) and **Publish** (unlocks once a probe succeeds). Drafts appear in the API connections list with a **Draft** badge and a **Resume** action that reopens the cockpit with credentials pre-filled, ready to probe where you left off.

### Changed
- **Chat uses only published API connections.** The chat tool list now filters to published sources, and `call_api` refuses a draft as defence-in-depth. (Previously chat could use any configured connection, tested or not — this closes that gap.) Existing connections default to published, so nothing changes on upgrade.

## [1.3.23] - 2026-10-11

### Changed
- **AI API builder — cockpit layout.** The review step is now a one-screen, three-column layout: Draft (connection, endpoints, credentials) · Test & result (probe bar pinned on top, the live response persists in the middle) · Refine ("tell Mosaic what to fix" + Refine/Register, pinned on the right). You probe, read the result, and refine side by side without scrolling. Panes scroll internally and stack on narrow screens.
- **AI API builder — reads doc links automatically.** "Draft connection" now auto-fetches any URLs in the description (SSRF-guarded, public web only; redirects followed; HTML reduced to text), and expands an `llms.txt` index once to a few of its listed same-host pages — so pasting a docs link (or its llms.txt) just works, with no manual copy/paste step. The builder shows which pages it read.
- Genericised the builder's illustrative examples (placeholder, generator prompt) — no vendor-specific names.

## [1.3.22] - 2026-10-10

### Added
- **AI-assisted API source builder (“✨ Add with AI”).** A new conversational way to connect any live API under Settings → API connections, alongside the existing Import Postman / Import OpenAPI / SAP / manual paths (which remain as seeds). Describe the API in plain English, attach text docs (docs, OpenAPI, Postman, a sample response) or pull a docs URL, and Mosaic drafts a connection, **probes it live against the real source**, refines against what actually came back, collects credentials in masked fields, and registers it — immediately callable from chats and RCAs. Registration reuses the existing `api_services`/`api_connections` registry, so AI-built sources behave identically to hand-built ones (Try / Edit / Delete). Admin-only; the live probe is SSRF-guarded (LAN mode: on-prem APIs allowed, loopback/cloud-metadata blocked).
- **`session_token` auth type.** Generic username/password-login→token auth for APIs that authenticate via a login endpoint returning a token in its JSON body (e.g. a POST of credentials → `{access_token}` used as a Bearer). Fully configurable (login URL, body shape, token JSON-path, header/prefix, expiry) so one type covers the long tail of bespoke login flows; tokens are cached and re-minted on expiry. Covered by unit and real-HTTP integration tests.

### Fixed
- **Postman import error handling.** `parsePostmanCollection` referenced an unimported `log` in a client component, so a malformed collection threw `log is not defined` in the browser (masking the real parse error); now uses `console.error`.

## [1.3.21] - 2026-10-10

### Changed
- **Model picker grouped by tier.** The chat model dropdown now groups the live model list into Opus / Sonnet / Haiku / Fable sections (newest version first within each) with section headers, instead of one long flat list — mirroring how Claude's own picker is organised. "Auto" stays pinned at the top. Grouping is derived entirely from `GET /api/models`, so new models and tiers slot into the correct group automatically with no hardcoding.

## [1.3.20] - 2026-10-10

### Changed
- **Anthropic SDK upgraded 0.39 → 0.133.** Runtime streaming verified against the live API (the chat path uses the stable raw-iterator event protocol). Enables the features below.
- **Model list is now dynamic — nothing hardcoded.** Available models are fetched live from the Anthropic API (`client.models.list`, active only, newest-first) via `lib/models.ts`, exposed through `GET /api/models`, and shown in the chat picker. New models (e.g. Fable 5.1, Opus/Sonnet/Haiku 5.5) appear automatically with no code change. The default model and all internal model choices (RCA classify, query generation, report narratives, connector generation) now resolve dynamically rather than from hardcoded ids. Per-token pricing resolves as per-model override (`MODEL_PRICING_OVERRIDES`, $/MTok) → tier default by family → fallback, so cost accounting covers every model.
- **Auto model routing (new picker default).** "Auto" selects the model by query shape: an RCA or any substantive query always gets the default-or-stronger model (identical to today — RCA is never downgraded), while only clearly-trivial small-talk drops to the fast model. Optional `AUTO_MODEL_ESCALATE=1` sends the heaviest RCAs to the top (Opus) tier. Users can still pin a specific model.

### Added (gated OFF by default — enable per-deployment after a live check)
- **Strict tool use** (`ANTHROPIC_STRICT_TOOLS=1`), **extended thinking on RCA turns** (`ANTHROPIC_RCA_THINKING=1`, adaptive + effort), **citations for document attachments** (`ANTHROPIC_CITATIONS=1`), and **Message Batches for scheduled report narratives** (`REPORTS_USE_BATCHES=1`). All five SDK-0.133 features were verified end-to-end against the live API; they stay off by default so the upgrade ships with zero behaviour change until each is turned on.
- **Parallel tool use**: the agentic loop already runs tool calls concurrently; a prompt nudge now encourages the model to batch independent fetches into one turn.

## [1.3.19] - 2026-10-10

### Fixed
- **API Keys: bundled services no longer offer pointless credential configuration.** For a service that runs in *bundled* mode (its URL is the compose default, not a bring-your-own override), the admin user/password are baked by docker-compose and shared with the running container — "configuring" them in the UI could only desync Mosaic's auth from the bundled container and break the integration. Those fields (Superset service user/password, CISO admin email/password) now show as **managed by Mosaic** with no Set/Override. The moment an admin points a service at their own instance (sets its URL), the credentials become editable again for that BYO instance. A stray override left on a managed credential offers a one-click **Reset to bundled**. (n8n's API key is generated inside n8n and is never bundle-baked, so it stays user-configurable as before.)
- **About tab: corrected inaccurate/irrelevant deployment details.** Mosaic ships as an on-premises Docker stack, but the About panel described a Vercel/serverless vs "Self-hosted (Node.js)" split that never applies (the Vercel path is dead code on-prem) and labelled a non-SQLite database "Cloud · auto-scaling". Platform now reads **On-premises (Docker)**, a server database reads **Server database**, the scheduler sub-text is always the built-in Node timer, and the deployment banner reflects on-premises — no more Vercel-mode branching.

## [1.3.18] - 2026-10-10

### Fixed
- **System Watchdog opens in the browser on hosted boxes.** The watchdog on `:3099` served plain HTTP only. Because the main site is HTTPS, browsers with HTTPS-First upgrade `http://host:3099` to `https://host:3099`, which had no TLS listener — so the page "wouldn't open" even though the service was healthy (curl saw HTTP 200). The watchdog now serves **HTTPS on :3099** using Caddy's existing certificate (read-only from the `caddy-data` volume; it needs only the cert files on disk, so it still works while Caddy is down) and hot-reloads the cert on renewal. Plain HTTP moves to an internal `:3098` for localhost scripts and health checks. Localhost / non-TLS installs (no `MOSAIC_HOSTNAME`) fall back to plain HTTP on `:3099` exactly as before. The in-app "System Watchdog" link is now protocol-relative so it inherits HTTPS on a real deployment.
- **Watchdog no longer cries wolf over edition-gated services.** Components not included on an edition (CISO, the OpenMeter metering stack) were counted as failures when their containers were simply absent, showing a false "6 issues detected" on a healthy trial box. Edition-/add-on-gated services that aren't deployed now render neutrally as "Not deployed" and are never counted as issues; if such a service *is* deployed but crashes, it still flags normally. Required core services (Mosaic, Superset, Elasticsearch, Superset DB, Redis) are unchanged.
- **Watchdog memory reading corrected.** The "Available memory" card parsed `/proc/meminfo` by awk output order, which lists `MemTotal` before `MemAvailable`, so the two were swapped (showing e.g. "31557 MB free of 21950 MB total"). Values are now read by field name.

## [1.3.17] - 2026-10-09

### Changed
- **Prompt caching enabled on the chat path.** The system prompt and tool definitions — identical across every turn of an agentic query's tool-use loop — are now marked cacheable. After the first call, that large prefix is read from cache at ~10% of the input price instead of being re-sent and re-processed each turn. On multi-step queries (which re-send a compounding context) this cuts input cost and latency substantially; usage now populates the Cache Tokens column. Cost accounting already priced cache reads/writes correctly (0.1× / 1.25×), so reported costs reflect the savings automatically.

## [1.3.16] - 2026-10-09

### Fixed
- **Welcome emails and Google SSO now use the real URL.** `NEXT_PUBLIC_APP_URL` was hardcoded to `http://localhost:3001`, so invite/welcome emails linked to localhost and the SSO OAuth redirect URI was wrong (Google sign-in would fail on a real domain with a redirect-URI mismatch). It's now derived from the hostname (`https://<host>` for a real deployment).
- **Data Pipelines (Airbyte) is hidden for non-admin users.** It showed an "Open" that dead-ended for regular users: Airbyte Community has no per-user SSO, and both its entry points (the raw portal and the Data Sources settings tab) are admin-only. The Connected Tools row is now admin-only, matching how Airbyte is actually administered. n8n and Superset are unaffected — they open via SSO for any granted user.

## [1.3.15] - 2026-10-09

### Added
- **Airbyte is gated behind Mosaic login.** Airbyte's port now requires a valid Mosaic session (and the `airbyte` surface grant) before it can be reached: a visitor with no session is redirected to Mosaic login instead of seeing Airbyte's own login page, and every request is authorised against Mosaic (forward_auth / RBAC). This closes the previously public Airbyte login page while keeping the port reachable from any device. Airbyte Community can't do SSO federation, so you still sign in to Airbyte itself after the gate — the gate controls *who can reach it*, not the sign-in.

## [1.3.14] - 2026-10-09

### Fixed
- **Superset opens via single sign-on on real-domain deployments.** The SSO handshake only recognised the bundled Superset at `localhost:8445`, so on a real hostname (e.g. `https://<host>:8445/`) it skipped the auto-login and bounced users to Superset's own login form (which fails over the proxy even with the right password). Now any `:8445` host is recognised — open Superset from Mosaic and you land in it already authenticated.
- **Tool links resolve to the deployment's real hostname.** `MOSAIC_HOSTNAME` (and `CADDY_TLS`) are now passed into the app container, not just used to build the `*_PUBLIC_URL` strings. Without them, the v1.3.13 server-side URL logic fell back to `localhost` — so "Open Airbyte" opened `http://localhost:8000` and edition detection could misfire on a server box.

## [1.3.13] - 2026-10-08

### Fixed
- **Airbyte login over HTTPS.** Bundled Airbyte is now served through Caddy over TLS (port 8446) instead of plain `http://<host>:8000`. On a real domain the browser was dropping Airbyte's `Secure` session cookie, so login failed with "credentials correct, but the server failed to set a cookie." Opening Airbyte from Mosaic now lands you straight in the workspace. (Local/`localhost` installs are unchanged.)
- **Embedded Superset opens without a second login.** The Superset single-sign-on hand-off now sets its session cookie with the correct path, so the dashboard loads instead of bouncing to Superset's own login.
- **System Health reports bundled Superset correctly.** In Enterprise it now probes the bundled Superset directly instead of showing "unknown".
- **Tool links use the deployment's real hostname.** Superset, n8n, Airbyte and the watchdog link now derive from `MOSAIC_HOSTNAME` rather than `localhost`, so they open correctly from any machine, not just the server.

### Added
- **API Keys page tells bundled from unset.** n8n, Superset and CISO running on their built-in (bundled) defaults now show a **"bundled"** badge with the value in use — instead of a misleading "not set" — so you can see at a glance what's already wired up versus what genuinely needs a value (e.g. the n8n API key).
- **Post-install verification.** The installer now runs a reachability check after install and the System Health page probes each tool from the browser's side, naming the exact port to open if one isn't reachable — catching the "healthy server-side but won't open" gap.

### Changed
- **Documented Enterprise inbound ports** (canonical `docs/NETWORK.md`), including Airbyte's new HTTPS port 8446; port 8000 is now internal-only.
- **Trial-box reset tooling** for single-tenant trial reuse: edition-aware reset that stops all profiles, honours `MOSAIC_HOSTNAME`, and re-registers the bundled Airbyte so a box is demo-ready between prospects.

## [1.3.12] - 2026-09-14

### Changed
- **Structured analysis views no longer need magic keywords.** Mosaic now decides for itself when a question is a genuine operational/quality investigation and produces the right structured view (fishbone, Pareto, SPC, Cpk, OEE waterfall, etc.) — you no longer have to say "root cause" or "fishbone" to get one. It stays conservative: casual, conceptual, or non-data questions get a plain answer, not a forced diagram.

### Added
- **"Next best view" suggestions.** When an answer is data-grounded but shown as prose, Mosaic can offer one or two one-tap chips ("View as fishbone", "View Cpk analysis") to open the matching structured view. It only suggests a view it already has the data to fully populate, so tapping always produces a complete diagram — never an empty one.

## [1.3.11] - 2026-09-14

### Added
- **Process capability chart.** Root-cause analyses can now show a Cp/Cpk capability histogram of measured values against the spec limits (LSL/USL/target/mean), with a capability rating — core for CNC/moulding dimensional conformance. (Mosaic already computed Cpk; now it can show it.)
- **OEE loss waterfall.** A cascade from ideal 100% down through availability, performance and quality losses to the achieved OEE, colour-coded by loss type — the standard "where is my OEE going" visual.

### Fixed
- **Fault tree** now renders as a proper indented hierarchy (cause → sub-cause → root) instead of a flat grid that misrepresented the structure.
- **Batch comparison** change indicators are now aligned to the correct column.
- All 14 existing root-cause diagrams re-verified end-to-end with real data.

## [1.3.10] - 2026-09-14

### Fixed
- **RCA diagrams look clean, not messy.** Root-cause analyses now render complete, legible diagrams: the fishbone keeps cause labels short so branches no longer overlap or run off the edge, empty/unpopulated diagrams are omitted entirely (no more blank fishbone/5-whys/CAP shells), and category labels are sized to fit. The AI is also instructed to keep diagram labels terse and only include a diagram when it can fully populate it.

## [1.3.9] - 2026-09-13

### Fixed
- **Changepoint detection now finds real shifts.** It previously reported no changepoints even for an obvious step change (e.g. a metric jumping from 10 to 50); the detection is now seeded correctly and reliably flags genuine shifts while ignoring stable noise.
- **RCA diagrams are robust to incomplete data.** All 14 root-cause visualisations now coerce incomplete AI-produced data to a safe shape and render an empty-but-valid diagram (backed by a per-diagram error boundary), so a single incomplete diagram never disrupts the rest of an analysis.

## [1.3.8] - 2026-09-13

### Fixed
- **RCA analysis no longer crashes the page.** A root-cause-analysis response whose diagram data was incomplete (e.g. a fishbone with a missing branch list) threw an uncaught error that blanked the whole chat with an "Application error" screen. Each RCA visualisation is now wrapped in an error boundary, so a single malformed diagram degrades to a small "couldn't be displayed" notice while the rest of the analysis — charts, insights, tables — renders normally. The fishbone renderer also handles incomplete data gracefully.

## [1.3.7] - 2026-09-13

### Fixed
- **CSV data corruption.** The CSV reader used naive comma-splitting, so any quoted field containing a comma — very common in industrial data (descriptions, downtime reasons, part names like "High-speed, precision lathe") — was split at the internal comma, truncating the field and shifting every column after it, silently producing wrong data. Replaced with a proper RFC-4180 parser that also handles escaped quotes, quoted newlines, and auto-detects comma / semicolon / tab delimiters (for European exports and historians).

## [1.3.6] - 2026-09-13

### Fixed
This release fixes real functional bugs found by end-to-end feature testing (correctness,
not just security):

- **Alerts now fire on Personal installs.** Threshold alerts silently never fired on
  SQLite (Personal edition) — the alert condition is stored as JSON, which SQLite returns
  as a string, so every condition field read as undefined and the alert logged "skipped"
  with no error. Setting "alert me when scrap > 5%" would produce nothing, ever. Both the
  simple alerts and the Rules-module rule groups are fixed; verified end-to-end (alert
  fires and the notification is delivered with the correct computed value).
- **Statistical analyses no longer crash on degenerate data.** Analysing values with zero
  variance (all identical), empty data, or a single point returned NaN/Inf which crashed
  the analysis with an opaque 500. They now return a clear message (e.g. "zero variance —
  no test statistic defined") instead. Normal analyses are unchanged and numerically
  correct.
- **On-prem internal webhooks work.** The webhook security guard now allows a plant's own
  LAN alerting endpoints (while still blocking loopback and cloud metadata), so
  notifications to internal receivers are delivered.

## [1.3.5] - 2026-09-13

### Security
This release is a focused security-hardening pass. Several server-side request-forgery
(SSRF) and authorization issues were found by adversarial testing and fixed:

- **Critical — SSO configuration could be changed without authentication.** The
  save/delete SSO-config actions had no auth check, so an unauthenticated caller could
  inject a malicious identity provider or delete the real SSO config. Both now require
  an administrator.
- **Unauthenticated SSRF in the OpenAPI-spec fetcher** (used by the API-connector
  wizard) — it fetched any URL server-side with no auth or validation. Now admin-only,
  with private/loopback/metadata targets blocked, redirects not followed, and a response
  size cap.
- **SSRF hardening** across the Prism connection test (blocks loopback/cloud-metadata
  while still allowing on-prem plant LAN devices) and the n8n webhook path.
- **Query Runner read-only enforcement** is now bypass-resistant: stacked statements
  (`SELECT …; DROP …`), comment/whitespace-prefixed writes, and `ATTACH` are all blocked
  on read-only connections.
- **Data-access allowed-tables guardrail** now parses the actual `FROM`/`JOIN` tables
  instead of a substring match, so a `JOIN`/`UNION`/CTE to a non-allowed table can no
  longer slip through.
- Report download is path-contained; the Prism connection test is admin-only; internal
  error details are no longer leaked in a few error responses. Removed stray
  experimental files that shouldn't have shipped.

### Fixed
- The last hard-coded `v1.0.0` version strings (user menu and setup page) now show the
  real version.

## [1.3.4] - 2026-09-13

### Added
- **Business definitions.** Define how *your* plant computes its metrics and what your terms mean — OEE, first-pass yield, what counts as a defect, which machines make up "Line A." Mosaic uses these exact definitions in every analysis, so answers reflect your standards, not generic assumptions.
- **Licensing & entitlements (foundation).** Mosaic can now validate a license against a licensing service, with seat-based limits, expiry, offline grace, and a remote kill switch. Disabled by default (no license configured → runs as before), so existing installs are unaffected until you issue keys.

### Changed
- **Current Claude models.** The model picker now offers Claude Sonnet 5 (default), Opus 5, and Haiku 4.5 — the current generation, at lower cost than before. (The picker already existed; the versions were a generation behind.)
- **Private image distribution.** The installer authenticates to a private image registry before pulling, so the compiled app is no longer anonymously downloadable.
- **Personal edition** keeps Dashboards and Rules (both work), with the notification-channel settings they need made available.

### Fixed
- **Security:** closed server-side request-forgery (SSRF) vectors in the MCP connector and in Slack/Teams/webhook/n8n notifications — a crafted URL can no longer reach internal services or cloud metadata. Bounded MCP response sizes and treat MCP output as untrusted data.
- **Reliability:** notifications now retry transient delivery failures (a brief Slack/email blip no longer drops an alert).
- **First-run experience (installer):** fixed a false "Port 443 in use" preflight error, made "Open Mosaic" load in the app window (not a browser), and calmed the download progress display.
- **Fresh install:** the "Mosaic Files" data source now appears immediately on a clean Personal install; System Health shows unconfigured BYO services as "not configured" rather than a misleading "down"; the login page no longer shows a stale hard-coded version.
- Query Builder retries schema loading once to avoid a race right after creating a data source.

## [1.3.3] - 2026-09-07

### Added
- **Local folder analysis (Personal edition).** A `~/Mosaic/files` folder is created at install and mounted into Mosaic; drop documents (or whole subfolders) in and ask about them in chat — no data-source setup. Files are scanned recursively, and each top-level subfolder becomes its own data source, so organised folders (e.g. `production/` vs `compliance/`) are treated as separate scopes and not cross-correlated unless you ask.
- **Rich document reading.** PDF, Word, PowerPoint and Excel are converted to clean, token-efficient Markdown via MarkItDown — crucially preserving tables as real tables (not scrambled text). Applies to local folders and Enterprise file servers alike.
- **Visual chart reading (on request).** When a report's charts are embedded as images that text can't parse, Mosaic offers to read them visually; on your approval it renders the pages and interprets the charts (OEE breakdowns, Pareto, plan-vs-actual, etc.). Each visual read is recorded in the audit log with the consent captured.
- **Cross-source analysis (`combine_sources`).** Mosaic can now join and correlate data across different sources by a shared key — e.g. match API production orders to database quality records by order id — using a real, deterministic SQL join (DuckDB) instead of matching rows by hand. The join engine is sandboxed: it can only see the data explicitly passed to it (no file or database access).
- Query Builder: a **New query** button; Rules and alerts now select the query before the column, matching the natural order.

### Changed
- **Personal edition is now a coherent single-user product.** Features that assume multiple users or a shared server are hidden in Personal: user management, authentication/SSO, teams, notifications, audit trail, data retention, backup, remote support, and the enterprise-only services on System Health (usage metering, Keycloak, the search index). Enterprise is unchanged.
- **Updates.** The in-app update prompt no longer opens an external GitHub page — release notes render inline in Mosaic's own styling. Both editions show clear, reliable guided update steps (the previous one-click auto-update, which could interrupt the app mid-restart, was removed).
- The About screen now lists the **actual installed** dependency versions instead of a hard-coded list, and no longer implies a currency check it wasn't performing.

### Fixed
- Local file reading now reaches the user's real files (the container previously couldn't see host folders), reads PDFs/Office docs that were silently skipped before, and surfaces the complete file list for "summarise everything" requests.
- Migrations and the folder/data-source setup run reliably at boot; edition is detected consistently across the app.
- Various UI polish: the wordmark no longer touches the window edge, and the "create new" buttons are consistent across Query Builder, Alerts and Workflow rules.

## [1.3.2] - 2026-09-04

### Added
- **Query unification** — the Query Builder is now the single place queries are authored and stored (DB-backed `saved_queries`), referenced everywhere else. No free-text SQL outside the Query Builder.
- Dashboards: build a Superset dashboard from a saved query, with live validation of the chart spec against the real result columns before building.
- Multi-chart Superset dashboards — add charts from multiple queries to one dashboard (layout via position_json); refuses to modify dashboards Mosaic didn't create (protects hand-designed layouts).
- Alerts & workflow rule conditions reference saved queries (DB) and pre-configured API connections (API) — no free-text SQL or API paths. Robust API value extraction across common response shapes (flat, arrays, data/results/value/items/records wrappers, OData v2/v4) plus a configurable data path; optional "any row matches" evaluation.
- Report sections use saved queries (DB) and API connections (API); per-section width (full / half / third) with auto-wrapping row layout, rendered identically in-app and in PDF.
- Field pickers show a saved query's actual result columns (dropdown) so a mistyped field can't silently prevent a condition from firing.
- CJK (Noto) fonts in the image so reports with Chinese/Japanese/Korean content render real glyphs.
- Airbyte: workspace selector; Mosaic → n8n workflow triggering (outbound).
- Persisted, paginated "Queries & dashboards" view of everything Mosaic built in Superset.

### Fixed
- **Migrations now run in production.** The Dockerfile never copied `migrations/`, so the migration runner silently skipped in every built image; migrations also only ran on a home-page render. Now migrations (schema + data) run at server boot via `instrumentation.ts`, before any request, with per-statement additive-migration support.
- **PDF report generation works on ARM (Apple Silicon).** Switched from the x86-only `@sparticuz/chromium` to the arch-native Alpine `chromium` package, fixing the `rosetta error` on arm64; added a writable reports directory.
- Superset BYO consistency: status, dashboards list, embed, sync, user-sync and the launch button all resolve configuration settings-first (BYO wins over bundled defaults); honest `unconfigured` / `error` / `healthy` status states across Airbyte, n8n, Superset and CISO.
- Bar/line charts no longer duplicate the dimension (the "Duplicate column/metric labels" error); empty-result queries no longer falsely flagged as non-numeric.
- Report template editor: connection dropdown selection sticks; edit page no longer crashes; saving keeps you on the page; multi-section templates stay compact.
- Numerous BYO auth fixes where a service read credentials env-first instead of settings-first.

### Notes
- Both editions share one image; the browser certificate warning on `https://localhost` (Personal) is expected for a self-signed cert and does not appear on a real domain (Enterprise, with `CADDY_TLS` set for a public certificate).

## [1.2.1] - 2026-05-24

### Added
- CISO Assistant GRC platform integrated into Mosaic stack (docker-compose.yml — 3 services: ciso-backend, ciso-frontend, ciso-caddy)
- Caddy reverse proxy routing for CISO Assistant on port 8443 (plain HTTP, on-prem safe)
- Custom backend Dockerfile patches Django cookie security flags so login works over plain HTTP without TLS
- ISO 27001:2022 library (264 frameworks available; 123 requirements, 93 Annex A SoA controls)
- "Open CISO Assistant" button in Settings → Audit tab with two-layer compliance explanation
- .env.example — CISO_SUPERUSER_EMAIL / CISO_SUPERUSER_PASSWORD entries

### Fixed
- Caddy auto-adds X-Forwarded-Proto: https which caused Django to set Secure cookies over HTTP, silently breaking login — fixed by stripping header in Caddyfile and patching SESSION_COOKIE_SECURE / CSRF_COOKIE_SECURE in Dockerfile.backend
- Removed orphaned docker/ciso/mosaic_settings.py and docker/ciso/local_settings.py

## [1.2.0] - 2026-05-18

### Added
- Report template builder — section types (KPI, table, chart, AI narrative, static text), data bindings, schedule, recipients
- Report scheduler — cron-based generation, PDF via Puppeteer, email delivery with attachment
- Report history — downloadable PDF instances, run log
- Friendly schedule builder — Daily/Weekly/Monthly picker with day/time selectors, human summary (no cron strings exposed)
- Structured recipients — notification group pills + individual email input, matching Rules page pattern
- Elasticsearch database connector — Query DSL + GET discovery, API key and Basic auth
- Elasticsearch test harness — 4 indices (maintenance_logs, alarm_events, quality_events, operator_logbook), 372 documents aligned with PRESS-01/CNC-03 RCA scenarios
- SharePoint file server transport — Microsoft Graph API, OAuth2 client credentials (tenant_id, client_id, client secret)
- SharePoint test handler — validates credentials against Azure AD, surfaces AADSTS errors in UI
- n8n webhook action type in Workflow rules — configurable URL + payload template with {{variables}}, _mosaic context block appended
- rca_sessions table — records every RCA completion with workflow_id, problem, renderers_used, rca_block
- Backfill migration for historical rca_sessions from messages table

### Fixed
- rca_sessions write gated on matchedWorkflow (generic RCA path never wrote sessions)
- integration_runs FK constraint — rule_id referenced integration_rules only, blocking rule_groups (workflow rules) from logging
- integration_runs schema migration — drops FK on boot for existing SQLite DBs
- TabAPIs.tsx — 13 pre-existing TypeScript errors (ImportConnection missing 4 fields, ApiService missing auth_status/last_auth_error, Alert style prop)
- app/api/export/word/route.ts — Buffer not assignable to BodyInit (→ Uint8Array), Parameters<typeof Document> DOM type conflict
- cron-parser API change — parseExpression → CronExpressionParser.parse
- Collapsed sidebar — Dashboards/Reports/Rules labels truncated; now shows icon-only rail with tooltips when collapsed
- User row collapsed state — avatar only, name/role/version hidden; ThemeToggle hidden when collapsed
- About page — version badge, build date and footer all hardcoded; now read from package.json and git log
- appUrl default was localhost:3001 — corrected to localhost:3000
- react-markdown version in deps list showed 9.x — corrected to 10.1.0

## [1.1.0] - 2026-05-11

### Added
- SSO authentication — Microsoft Entra ID and Google Workspace (OIDC)
- SMTP configuration UI with test button and encrypted password storage
- Welcome emails sent on user invite with branded HTML template
- User management — stats dashboard, search, filter, pagination, last login tracking
- OpenAPI 3.0 importer with toggle button UI (Import Postman + Import OpenAPI)
- Postman variable substitution and smarter auth detection
- Pagination and data-path inference at import time
- Endpoint catalog injected into chat system prompt
- Import polish — dedup detection, fold toggle, better error messages
- API response hard cap at 200 records to prevent context window overflow
- Chat + menu replacing toolbar clutter (data sources, RCA workflows, model, system prompt)
- File attachment support in chat (image, PDF, CSV)
- Stop/cancel button while streaming
- Sidebar collapse with smooth animation on all pages
- Conversation search in sidebar
- Markdown rendering in chat responses
- Self-hosted scheduler — built-in 60s Node timer (no Vercel dependency)
- Deployment info page in Settings → About
- Search and pagination on all three settings connection tabs

### Fixed
- API system prompt token bloat — descriptions truncated, default limits added
- Conversation delete button changed from red to subtle grey
- Chat response formatting — no markdown tables, no emoji, no duplicate headings

## [1.0.0] - 2026-04-08

### Added
- AI chat with streaming responses and tool use
- Web search via Tavily API
- Database connections — PostgreSQL, MySQL, SQL Server, InfluxDB, MongoDB, SQLite
- REST API service workspaces with OAuth2, bearer, basic, API key auth
- SAP OData V2/V4 connector with automatic format injection
- File server connections — SFTP, S3, SMB/CIFS, local filesystem
- Postman v2.1 collection importer with folder tree and checkboxes
- RCA Workflows — Pareto, Fishbone, 5 Whys, corrective action plan renderers
- 4 seeded RCA templates — Quality Defect, Machine Downtime, OEE Drop, Safety Incident
- Notifications — Slack, Teams, Email (SMTP), SMS and WhatsApp via Twilio
- Alert rules with threshold, schedule, and RCA complete triggers
- Dashboard builder with panel types — bar, line, KPI, table, donut, gauge
- User management with admin/user roles and ban/unban
- JWT authentication with bcrypt password hashing
- Usage analytics with per-user token cost tracking
- Light and dark mode with system preference detection
