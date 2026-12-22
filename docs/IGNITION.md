# Connect Ignition

For the site's Ignition engineer and the Mosaic administrator. Allow about 30 minutes per gateway.

The connector is **read-only**. It browses tags, reads live values, history and alarms, and cannot write a tag,
change configuration or run arbitrary scripts. Every request must present a token that the gateway checks.

```
Mosaic ── MCP (HTTP, bearer token) ──▶ ignition-mcp (small Node service) ── HTTPS + API token ──▶ Ignition gateway
                                                                                         /data/mosaic-connector/*  (module)
                                                                                         /system/webdev/mosaic/*   (Edge)
```

## 1. Choose the install path

| Gateway | Install | Notes |
|---|---|---|
| Ignition **8.3** (Standard) | Signed module `Mosaic-Connector-8.3.modl` | Gateway restart needed after install |
| Ignition **8.1.20 or later** (Standard) | Signed module `Mosaic-Connector-8.1.modl` | One file runs on Java 11 releases (8.1.20–8.1.32) and Java 17 releases (8.1.33+) |
| Ignition **8.1 before 8.1.20** | WebDev project (as for Edge) | Module not yet tested below 8.1.20 |
| Ignition **Edge** (8.1.33+ / 8.3) | WebDev project | Edge does not load third-party modules; it does run WebDev |

Both forms expose the same four read endpoints: `tags`, `read`, `hist` and `alarms`.

## 2. Create the access token (on the gateway server)

The gateway stores only a SHA-256 hash of the token, never the token itself.

1. Generate a random token, at least 32 characters, on a trusted machine. Keep it in your secrets store. It is
   entered once into the connector service (step 5).
2. Create the hash file in the gateway's **data** folder:
   - Linux: `/usr/local/bin/ignition/data/mosaic/token.sha256`
   - Windows: `C:\Program Files\Inductive Automation\Ignition\data\mosaic\token.sha256`

   ```bash
   # Linux; replace /path/to/token with the file holding the token
   printf %s "Mosaic:$(cat /path/to/token)" | sha256sum | cut -d' ' -f1 > data/mosaic/token.sha256
   chown ignition:ignition data/mosaic/token.sha256 && chmod 600 data/mosaic/token.sha256
   ```

3. The file **must be readable by the account Ignition runs as**. A root-owned 600 file makes every request fail with
   `401 unauthorized`.
4. **Rotating the token:** write a new hash and update the connector's token. Mosaic then reports `401` until both
   sides match, and says plainly which connection is affected.

## 3a. Install the module (8.1 / 8.3 Standard)

1. On the gateway web page, open the modules page:
   - **8.3:** Platform → System → Modules
   - **8.1:** Config → System → Modules (scroll to the bottom)
2. Click **Install or Upgrade a Module** and choose the `.modl` file for your version.
3. Accept the licence. Then check the certificate before trusting it:
   - Name: **UGX Systems Mosaic Connector / UGX Systems Pvt Ltd**
   - SHA-256 fingerprint: as given in the release notes for that build.

   *Pilot builds are self-signed. Customer releases are signed with a CA-issued code-signing certificate.*
4. **8.3: restart the gateway.** The module is staged but does not start until a restart.
5. Check the gateway log for: `Mosaic connector started: GET /data/mosaic-connector/{tags,read,hist,alarms}`
6. Test from the connector host:
   ```bash
   curl -s -H "X-Ignition-API-Token: Mosaic:$TOKEN" "https://GATEWAY:8043/data/mosaic-connector/tags?limit=3"
   ```
   The response is JSON that includes `"gateway": {"version": ..., "timezone": ...}`.
7. **Upgrades:** install the newer `.modl` the same way. A certificate you have already trusted is not asked again.

## 3b. Install the WebDev project (Edge, or 8.1 before 8.1.20)

1. Build the project from the connector source:
   ```bash
   python3 tools/ignition-connector/webdev/build.py out mosaic   # use the Edge project name on Edge, e.g. "Edge"
   ```
2. Copy `out/projects/<name>/com.inductiveautomation.webdev` into the gateway's `data/projects/<name>/`, owned by
   the Ignition account.
3. Pick up the change:
   - **8.1:** the gateway rescans project files about every 5 minutes, or restart it.
   - **8.3:** restart the gateway.
4. Endpoints: `https://GATEWAY:8043/system/webdev/<name>/{tags,read,hist,alarms}`.
5. Edge needs the WebDev feature, which is part of Edge from 8.1.33 onward.

## 4. HTTPS

- Use the gateway's HTTPS port, 8043 by default. If the gateway uses a private or self-signed certificate, give the
  connector the CA (or the certificate) as `ignition_ca.pem`, and the connection is pinned to it.
- Plain HTTP is refused unless `IGNITION_ALLOW_HTTP=1` is set. Use that only on an isolated plant network: the API
  token crosses the network in clear.

## 5. Connect it in Mosaic (Mosaic runs the bridge)

*Managed servers are part of Mosaic Enterprise: the installer enables them, using the `managed-mcp` compose profile and an `MCP_MANAGER_TOKEN` in `.env`. Each server Mosaic starts runs hardened, with no extra privileges, a read-only filesystem, and capped CPU and memory. Without managed servers, use section 6.*

1. Go to **Settings → Data sources → MCP servers → + Add managed server → Ignition (Inductive Automation)**.
2. Fill in the form:
   - **Name:** a clear label, e.g. "Pune plant (Ignition 8.1)".
   - **Gateway URL:** e.g. `https://ignition.plant.local:8043`.
   - **Gateway access token:** the token from step 2. It's stored encrypted and never shown again.
   - **Connector path:** leave blank for the signed module. For the WebDev project (Edge) enter `/system/webdev/<project>`.
   - **Gateway certificate (PEM):** for HTTPS with a private or self-signed certificate, paste the gateway's certificate or its CA. The connection is pinned to it.
   - **Allow plain HTTP:** `1` only on an isolated plant network, because the token then crosses the network unencrypted.
3. Click **Provision**. Mosaic then:
   - starts the connector service as a container next to itself;
   - generates the token Mosaic uses to talk to it (you never handle it);
   - registers the connection.
4. Click **Test**, then **Tool access**, and allow the read tools: `list_tags`, `read_tag_values`, `query_tag_history`,
   `query_tag_history_aggregated`, `check_tag_data_quality`, `query_alarms` and `query_alarm_journal`.
5. To change the URL, token or path later, click **Edit** on the connection. Mosaic restarts the service with the new
   settings and keeps everything else.

Optional: save asset maps (count, good count, state, reason and energy tags per machine) to enable `compute_oee`.
Without maps, Mosaic finds machines from tag patterns.

Use one managed connection per gateway.

## 6. Without managed servers (manual)

If this Mosaic install has no MCP manager ("Add managed server" is disabled), run the bridge yourself. Secrets are
files, never command-line arguments:

| File | Contents |
|---|---|
| `mcp_token` | The token Mosaic presents to this service (random, at least 16 characters) |
| `ignition_key` | The token from step 2 |
| `ignition_ca.pem` | The gateway's CA or certificate (HTTPS) |

```bash
docker run -d --name ignition-mcp-PLANT --network mosaic_mosaic-net --restart unless-stopped \
  --read-only --memory 512m --cap-drop ALL --security-opt no-new-privileges \
  -e IGNITION_URL=https://GATEWAY:8043 -e IGNITION_BASE_PATH=/data/mosaic-connector \
  -v /opt/mosaic/secrets-PLANT:/run/secrets:ro ghcr.io/ankurisb/mosaic-ignition-mcp:latest
```

Then go to **Settings → Data sources → MCP servers → Add custom connection**:
- URL: `http://ignition-mcp-PLANT:8811/mcp`
- Token: the `mcp_token` value

Allow the read tools as in step 5.4.

## 7. Several gateways (Gateway Network)

A central gateway can carry other gateways' tags through **remote tag providers**. One Mosaic connection to the central gateway then covers all of them, live values and history included. Alternatively, connect each gateway separately: Mosaic answers across connections.

Setting up a remote tag provider on Ignition 8.1:
1. **Central gateway:** Config → Networking → Gateway Network → Outgoing Connections → create a connection to the other gateway (host, port **8060**, SSL on).
2. **Approve on both sides:**
   - Under **Certificates**, approve the other gateway's certificate on both gateways.
   - Under **Incoming Connections**, approve the connection on the remote gateway.
   - The outgoing connection must show **Running**.
3. **Central gateway:** Config → Tags → Realtime → Create → **Remote Tag Provider**.
   - **Gateway:** the remote gateway's *system name*, as on its Overview page. It's a free-text field that only offers suggestions once the connection is running.
   - **Provider:** the remote gateway's own provider, usually **`default`**. Do **not** pick a provider that is itself remote: that mirrors your own tags back to you.
   - **History Access Mode:** GatewayNetwork.
   - Give the provider a short name, e.g. `siteb`.

The connector labels every provider as **local** (this gateway's own tags) or **remote (Gateway Network)**. Mosaic counts a site's machines from its local providers and reports mirrored ones separately.

## 8. How Mosaic reports durations and outages

- **Data gaps:** Ignition stamps a value with the time it *first read* it after a gateway restart, or after a device or licence outage. A "down since" right after a restart or outage is therefore only when data came back. The connector flags such durations, and Mosaic answers "at least N minutes" and names the gap. Periods of Bad data inside a duration are reported too.
- **Licence or trial expired:** the module still answers, but every value carries quality `Bad_TrialExpired`. The connector adds a licence warning, so Mosaic reports a licence problem, not machines offline. The WebDev route returns HTTP 402 instead.
- **Alarm durations:** a "machine down" alarm becomes active only after its on-delay, e.g. 10 minutes. Mosaic measures how long a machine has been down from the state change, not from the alarm.

## 9. Database and historian notes (seen in testing)

- **SQL Server datasources (8.1):** Ignition's SQL Server driver template adds the extra connection property
  `databaseName=test`, which **overrides the database in the connect URL**. The datasource faults, its history
  provider shows as "disabled or doesn't exist", and history piles up in store-and-forward. Set the extra properties
  to your real database, e.g. `databaseName=Historian;encrypt=true;trustServerCertificate=false`.
- **Historian database down:** Ignition returns *empty* history, not an error. The connector adds the gateway's
  database connection states, so Mosaic says "the history database is not healthy" instead of "no data".
- **Gaps:** Ignition fills buckets that have no stored samples with interpolated values. The connector returns
  those buckets as empty (null) and adds a warning.
- **Tested historians:** MySQL, Microsoft SQL Server 2022, PostgreSQL 16 (8.1 SQL Historian), 8.3 Core Historian
  and the Edge historian.

## 10. Load on the gateway

- History reads are paged (no more than 250k rows per request), and aggregates are computed inside Ignition.
- In testing, four concurrent heavy history readers left HMI tag-read latency at p50 1 ms and did not change value
  staleness.
- For very large sites, consider a dedicated gateway or a replica historian connection for analytics.

## 11. Troubleshooting

| Symptom | Cause |
|---|---|
| `401 unauthorized` | Hash file missing, wrong owner or permissions, or the token differs from the connector's `ignition_key` |
| `402 Trial Expired` | Gateway licence or trial has lapsed; Mosaic reports it as such |
| `503 Context state is: STARTING` | Gateway is restarting; retry in a minute |
| `404` on `/data/mosaic-connector/...` | Module not installed or not started (8.3 needs a restart); or `IGNITION_BASE_PATH` set while using WebDev |
| Module does not load on 8.1.x | Use the 8.1 module, built for Java 11 (8.1.20+). Below 8.1.20, use the WebDev project |
| History empty for a folder | Check the path exists: paths without `[provider]` are resolved in every provider, and a missing path returns 404 listing the real top-level folders |
| History empty while the database is down | Ignition returns empty history, not an error; the response lists the gateway's database connections and flags unhealthy ones |
| Remote provider shows the central gateway's own tags | Its Provider points at a remote provider on the other gateway. Set it to that gateway's own provider (usually `default`) |
| Gateway Network connection stays Faulted (`certificate_unknown`, then `403`) | Approve the certificate on both gateways, then approve the incoming connection |
| A tool is suddenly blocked in Mosaic after a connector upgrade | Mosaic's drift check holds changed tools until an admin re-reviews them (Settings → Data sources → MCP servers → **Tool access** on the connection) |
