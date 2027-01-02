# Connect Siemens Insights Hub

Siemens Insights Hub (formerly MindSphere) is Siemens' industrial IoT platform. Plants connect their machines to it with
MindConnect gateways (Nano, IoT2040/IoT2050, Software Agent) or Siemens Industrial Edge. Mosaic reads Insights Hub through
its documented APIs, using Mosaic's own connector:

- **Read-only by default.** Changes are possible only for the operations an administrator lists, and each one still
  needs approval in Mosaic.
- **Machine-agnostic.** Insights Hub stores every machine as the same asset / aspect / variable model, whatever the
  brand or protocol. So the connector covers Siemens S7 and Sinumerik, Rockwell, Fanuc, Modbus, OPC UA, BACnet and
  IEC 61850 equipment alike.
- **Every documented endpoint.** Requests are checked against Siemens' published OpenAPI specifications before they
  are sent, and every documented GET endpoint is reachable.

This connector is **beta**. It was built from Siemens' API specifications and tested against a simulator of those APIs.
It will be confirmed on a real Insights Hub tenant (a Start for Free tenant first, then a customer tenant).

Settings → Data sources → Industrial connectors → **Siemens Insights Hub** → Connect. Send the site the
[pre-visit pack](/docs/insights-hub-previsit) first.

## 1. What Mosaic can answer

| Question | Where the answer comes from |
|---|---|
| "What is the spindle temperature on CNC-07 now?" | Latest values, with quality and age |
| "Show Press 3's hydraulic pressure on 22 December" | Time series history, every record, paged |
| "Average and peak power per day last month for the main incomer" | Insights Hub's pre-computed daily aggregates |
| "Compare pressure across all presses this week" | Aggregates for up to 20 assets in one call |
| "Which machines stopped sending data, and since when?" | MindConnect / Edge gateway status |
| "What alarms did CNC-12 raise in December?" | Event Management, with counts by asset, type and severity |
| "Open maintenance cases on the Press Shop" | Case Management (the successor of Insights Hub work orders) |
| "Which files are attached to CNC-07?" | IoT File Service |
| Data lake, usage, rules, notifications, remote services … | Any documented GET endpoint through `call_api` |

Answers combine with Mosaic's other sources (AVEVA PI, IBM Maximo, Kepware, Fabric, databases). Questions naming a
plant are routed to the right source through the asset map.

**How values are treated**

- **Quality.** Bad-quality values (`<variable>_qc`) are counted and reported, never averaged. Codes are read as OPC UA
  status codes (0 = good) or OPC DA quality (192+ = good); the setting *Quality codes* forces one reading.
- **Latest values** are what Insights Hub itself calls latest values: at least 5 minutes and at most 90 days old. When
  none qualifies, Mosaic uses the newest stored record and says so.
- **Aggregates** are Insights Hub's own numbers, aligned to the tenant's time zone. Long ranges are split into several
  calls automatically to stay within Siemens' limits:
  - minute aggregates: 48 hours per call;
  - hour aggregates: 30 days per call;
  - day aggregates: 365 days per call;
  - at most 200 intervals per call.
- **Nothing is cut silently.** A history read that stops at its limit says `complete: false` and why.

## 2. On the Insights Hub side (tenant administrator)

### 2.1 Technical user

A technical user is a client ID and secret meant for machine access. Mosaic renews its token itself.

1. In Insights Hub, open **Settings → Technical users** and create one, e.g. `mosaic-reader`.
2. Copy the **client ID** and **client secret**. The secret is shown only once.
3. Give it **read roles only**, for:
   - Asset Management
   - IoT Time Series
   - IoT TS Aggregates
   - Event Management
   - Agent Management
   - Case Management
   - IoT File

   **Asset Management and IoT Time Series are required**; the others enable the matching questions. The setup checks
   name any role that is missing.
4. If assets are shared per user (Resource Access Management), give the technical user access to the assets Mosaic may
   answer about.

Alternatives:

- **App credentials** (Developer Cockpit → App credentials: app name, version, host and user tenant) work the same way.
- **A pasted bearer token** works for tests only, because it expires and is not renewed.

### 2.2 Where your Insights Hub runs

| Deployment | What to enter in Mosaic |
|---|---|
| Public cloud (Siemens-managed) | The region (eu1, eu2, us1, cn1) and the tenant name. Mosaic fills in the addresses. |
| Virtual private cloud (the customer's AWS/Azure account) | "Private cloud", then the API gateway and token addresses from the team that runs it. |
| Local private cloud (the customer's data centre, on OpenShift/Rancher) | Same as virtual private cloud, plus the company CA certificate (or pin the gateway certificate). Mosaic and Insights Hub can then both stay inside the plant network. |

Private clouds often run one or two API versions behind the public cloud. The setup checks detect this. For example,
aggregates v3 instead of v4: the checks recommend `iottsaggregates=v3`, and one click applies it.

### 2.3 Network

- **Firewall.** The Mosaic server must reach the API gateway and the token address over HTTPS (port 443). For the
  public cloud these are `gateway.<region>.mindsphere.io` (or `api.<region>.siemens.app`) and
  `<tenant>.piam.<region>.mindsphere.io`.
- **Proxy.** A plant that reaches the internet through a proxy: fill in *HTTPS proxy*. Mosaic tunnels through it
  (CONNECT) and still verifies Siemens' certificate end to end.

## 3. In Mosaic

1. Settings → Data sources → Industrial connectors → Siemens Insights Hub → **Connect**.
2. Choose **where it runs**. For the public cloud, pick the region and type the tenant name (the first part of your
   Insights Hub address). For a private cloud, type its API gateway and token addresses.
3. Keep **Technical user**, and paste the client ID and secret.
4. Private cloud only:
   - paste the company CA certificate, or press *Read certificate*, compare the fingerprint and pin it;
   - fill in *HTTPS proxy* if the plant needs one.
5. Press **Run setup checks**.

| Check | What it confirms |
|---|---|
| Address | https, the region recognised, the token address present |
| Certificate | publicly trusted (public cloud), or signed by the given CA / pinned (private cloud); expiry within 30 days flagged |
| Sign-in | a token for the technical user: tenant, client and roles |
| API address style | classic `/api/<service>/v3` or the newer `/<service>-<number>/v3`; if the chosen one does not answer, the other is tried and recommended |
| Asset model | how many assets and types; which asset has time series; generic names (Asset 1) and missing units flagged |
| Services | each service readable, missing a role, or not offered (with the role to add) |
| Live data | the newest record on a real asset, and how many gateways are offline |
| Least privilege | roles that could change data or administer the tenant; write operations allowed in Mosaic |
| Response time | one day of hourly aggregates on a real asset |

6. If the checks show **Recommended settings**, press *Apply, then run the checks again*.
7. **Save**. Mosaic starts the connector as a locked-down container. All tools start **not allowed**: open *Tool access*
   and allow the read tools. `call_api_write` stays blocked unless you listed write operations.
8. Download the **commissioning record** for the site file. It contains no secret.

**Advanced settings** (all optional): path style, API versions per service, service number, path overrides, write
operations, blocked services, parallel requests, retries, timeout, history and event caps, asset cache, quality-code
reading, plain HTTP for isolated test networks.

## 4. Tools the AI uses

| Tool | Does |
|---|---|
| `connection_info` | Tenant, region, versions, roles, counts |
| `search_assets` | By name, type (inherited types included), parent, description |
| `browse_assets` | The hierarchy, several levels at once |
| `get_asset` | Aspects, variables, units, quality codes, nameplate values |
| `list_assets` | Every asset, for Mosaic's asset map |
| `list_asset_types` | Asset and aspect types |
| `get_current_values` | Latest values of up to 50 assets |
| `get_history` | Stored records of one asset + aspect, paged, with stats |
| `get_aggregates` | Pre-computed aggregates for up to 20 assets, split to Siemens' limits |
| `search_events` | Events and alarms with counts |
| `list_event_types` | Standard and custom event types |
| `get_connectivity` | Gateways, online/offline since, data sources and points |
| `search_cases` | Maintenance cases, with comments |
| `list_files` | Files attached to an asset |
| `get_bulk_history` | High-frequency data (IoT TS Bulk) |
| `list_endpoints` | Every Insights Hub API Mosaic knows, from Siemens' specs |
| `call_api` | Any documented GET endpoint, checked against the spec |
| `call_api_write` | A listed write operation only (none by default) |

Assets are addressed by name or path ("Chakan Plant/Press Shop/Press 3"). A name that matches several assets is
reported with the candidates and never guessed.

## 5. Limits (all configurable)

| Limit | Default | Siemens' own limit |
|---|---|---|
| Time series records per call | 2,000 | 2,000 |
| Records in one history read | 20,000 asked / 100,000 cap | — |
| Aggregates per call | 200 | 200 |
| Aggregate range per call | 48 h (minute), 30 d (hour), 365 d (day) | same |
| Events per call / per search | 500 / 10,000 | 500 per call |
| Assets read for the name map | 50,000 (a server-side name search takes over beyond) | — |
| Asset list cached | 300 s | — |
| Parallel requests | 4 | rate limits per tenant |
| Retries on 429 / 5xx | 4, honouring `Retry-After` | — |

## 6. Changes, rotation and updates

- **Rotate the secret.** Create a new one for the technical user, paste it in Mosaic (Edit), then revoke the old one.
- **A renewed private-cloud certificate** that was pinned stops the connector until the new one is confirmed (Edit →
  Read certificate). With the company CA pasted instead, renewals need nothing.
- **Siemens API versions.** When Siemens publishes new API versions, Mosaic's release updates the connector, and the
  spec index shows what changed.

## 7. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Sign-in refused (401) | Wrong client ID or secret, or the token address is another tenant's. Copy them again. |
| Token service 404 | The tenant name or region in the token address is wrong. |
| "not allowed to read" (403) | The technical user lacks the read role for that service (Settings → Roles), or has no access to that asset. |
| Certificate not trusted | A private cloud with its own CA: paste the CA certificate, or pin the gateway certificate. |
| Neither path style answers | The API address is not the gateway. Use `gateway.<region>.mindsphere.io`, or the private cloud's gateway. |
| Rate limit (429) often | Lower *Parallel requests*; ask for shorter ranges or fewer assets. |
| A machine has no recent values | Its gateway is offline (`get_connectivity` shows since when), or its data points are not mapped to the asset. |
| Aggregates empty | No data in that interval, or aggregates v4 is not offered (private cloud). Apply the recommended `iottsaggregates=v3`. |

## 8. Versions

- Built from Siemens' published specifications: Asset Management 3.19, IoT Time Series 3.8, IoT TS Aggregates 4.4 (and
  3.6), IoT TS Bulk 3.9, Event Management 3.17, Agent Management 3.6, Case Management 3.5, IoT File 3.7, and 21 more
  services for `call_api`.
- Works with the classic gateway (`gateway.<region>.mindsphere.io/api/...`) and Siemens' newer addresses
  (`api.<region>.siemens.app`).
