# Connect Litmus Edge

For the site's Litmus Edge administrator and the Mosaic administrator. Allow about 30 minutes per Litmus Edge.

> **Draft (23 Dec 2026).** Written ahead of lab testing against Litmus Edge Developer Edition. Steps marked
> *(confirm in lab)* are taken from Litmus documentation and will be checked against a running Litmus Edge before
> this guide is published in the app.

Mosaic reads Litmus Edge through **Litmus Automation's official MCP server**, which Mosaic runs for you as a
locked-down container. The connection is **read-only**. It lists DeviceHub devices and tags, reads live values,
reads history from DataHub, and reads digital-twin models and system events. It cannot create, change or delete
devices, tags or twins, run containers, start packet captures or change configuration. Those tools are blocked
and never shown to the AI.

```
Mosaic ── MCP (Streamable HTTP, private network) ──▶ litmus-mcp (official image, Mosaic-managed)
            Litmus Edge credentials sent per request                    │
            as headers, never stored in the container                   ├── HTTPS  ──▶ Litmus Edge API (OAuth2 client)
                                                                        ├── 8086   ──▶ DataHub history (InfluxDB user)
                                                                        └── 4222   ──▶ DataHub live topics (NATS token, optional)
```

## 1. What you need

| Item | Used for | Where |
|---|---|---|
| Litmus Edge address, e.g. `https://10.0.4.20` | everything | your Litmus Edge |
| **OAuth2 API client** (client ID + secret), read-only role | devices, tags, live values, twins, events | Litmus Edge → System → Access Control *(confirm in lab)* |
| **DataHub user** (username + password), read-only | history (DataHub / InfluxDB) | Litmus Edge → DataHub *(confirm in lab)* |
| **NATS access token** (optional) | live topic values | Litmus Edge → System → Access Control → Tokens |
| Firewall: TCP **8086** open from Mosaic | history | Litmus Edge → System → Network → Firewall |
| Firewall: TCP **4222** open from Mosaic (only with a NATS token) | live topics | same |

Use **read-only** roles. Mosaic never needs write access, and a read-only role is a second guard behind Mosaic's
own tool policy.

## 2. Create the credentials on Litmus Edge

1. **API client:** create an OAuth2 client for Mosaic with a read-only role. Copy the client ID and secret; the
   secret is shown once. *(Exact menu and role names: confirm in lab.)*
2. **DataHub user:** create a user that can read the time-series database (default database `tsdata`).
3. **Firewall:** allow TCP 8086 (and 4222 if you use NATS) **from the Mosaic server's address only**, not from
   any address.
4. **Optional, NATS token:** System → Access Control → Tokens → create a token limited to reading topics.

## 3. Connect it in Mosaic

*Managed servers are part of Mosaic Enterprise and enabled by the installer.*

1. **Settings → Data sources → MCP servers → + Add managed server → Litmus Edge (Litmus official MCP server).**
2. Enter:
   - **Name:** e.g. "Chennai plant (Litmus Edge)".
   - **Litmus Edge URL:** `https://…` (HTTPS only).
   - **API client ID** and **API client secret.**
   - **DataHub username** and **password** (for history).
   - **NATS token** (optional, for live topics).
3. Click **Read Litmus Edge certificate**. Mosaic shows the certificate's fingerprint (SHA-256). Compare it with the
   one shown on Litmus Edge (System → Certificates *(confirm in lab)*), then click **Use this certificate**.
4. Click **Provision & connect.** Mosaic starts the official MCP server next to itself, hardened, with no published
   ports and its web chat UI disabled. It then applies the read-only tool policy and checks the connection.

Mosaic stores the credentials encrypted and adds them to each request it makes. The AI never sees them, and the
container keeps none of them.

**Certificate pinning.** Litmus's MCP server, by default, retries a rejected certificate *without* verification
and returns a warning. Mosaic does not rely on that. It checks the Litmus Edge certificate against the fingerprint
you confirmed before every session, and treats any certificate warning as a failure. If the certificate changes, for
example on renewal, Mosaic stops and asks an administrator to confirm the new one.

## 4. What the AI can ask

- **Devices and tags:** which devices exist, their drivers and connection status, which tags each has, and tag status.
- **Live values:** the current value of a tag, or of a DataHub topic if a NATS token is set.
- **History:** raw values and statistics for tags over a time range, from DataHub.
- **Digital twins:** models, instances, attributes, transformations and the hierarchy, read-only.
- **System events:** recent Litmus Edge events and their statistics.
- **OEE, downtime and fleet screens:** these work on Litmus history as on other sources, once asset maps (count,
  state, reason and energy tags per machine) are saved for the connection.

## 5. Tool policy (read-only preset)

**Allowed:** get_litmusedge_driver_list, get_devicehub_devices, get_device_connection_status,
get_devicehub_device_tags, get_current_value_of_devicehub_tag, get_tag_status, get_all_tags_status,
get_litmusedge_friendly_name, get_cloud_activation_status, list_nats_topics, get_current_value_from_topic,
get_multiple_values_from_topic, get_historical_data_from_influxdb, list_influxdb_measurements,
get_device_historical_data, query_tag_data, get_tag_statistics, get_system_events, get_system_event_stats,
list_digital_twin_models, list_digital_twin_instances, list_static_attributes, list_dynamic_attributes,
list_transformations, get_digital_twin_hierarchy, get_mcp_server_info.

**Blocked:** every tool that creates, changes or deletes (create_*, update_*, delete_*, set_*, save_*), runs
containers (run_docker_container_on_litmusedge), starts or stops packet captures, changes the server's
connection settings (update_environment_config, update_config), and the generic SDK tools (litmus_sdk_*).
Also blocked:
- Litmus Edge Manager (lem_*) and container listing, which are not needed for plant questions.
- Tools that read the server's or the device's configuration (get_current_environment_config,
  get_current_config), since they could echo connection settings.
- Network and firewall details (get_firewall_rules, get_network_interface_info, packet-capture status), which are
  security information rather than plant data.

If a new version of the server adds or changes tools, they stay blocked until an administrator reviews them
(**Tool access** on the connection).

## 6. Litmus Edge Developer Edition (evaluation)

The free Developer Edition is the full platform, but its session resets every two hours. A connection made to it
stops working when the session lapses: Mosaic reports a licence or trial problem, not "machines offline". Renew
the trial in Litmus Edge, then ask again. Do not use the Developer Edition for production answers.

## 7. Troubleshooting

| Symptom | Cause |
|---|---|
| "certificate has CHANGED" | Litmus Edge's certificate is not the one confirmed. Check with the Litmus Edge administrator, then confirm the new one (Edit → Read certificate) |
| 401 / "invalid client" | Wrong API client ID or secret, or the client was deleted |
| History questions fail, live values work | Port 8086 is blocked, or the DataHub user is wrong |
| Live topic values unavailable | No NATS token set, or port 4222 is blocked |
| Answers stop after about two hours (Developer Edition) | The evaluation session reset; renew it in Litmus Edge |
| A tool is suddenly blocked after an upgrade | Mosaic holds changed tools until an administrator reviews them (**Tool access**) |
