# Connect PTC Kepware

Mosaic reads **every machine onboarded in Kepware** (Kepware Server 6.x/7.x, KEPServerEX 6, Kepware Edge), whatever protocol Kepware uses to talk to it: Modbus TCP, Siemens S7, Allen-Bradley/Rockwell EtherNet/IP, Mitsubishi, Omron, BACnet, MTConnect, OPC DA and the rest of Kepware's driver library. Mosaic never talks to the machines. It reads Kepware's single tag namespace, so there is no protocol-specific set-up in Mosaic.

Mosaic uses two Kepware interfaces, both **read-only**:

| Interface | Default port | What Mosaic reads |
|---|---|---|
| OPC UA server | TCP 49320 | Live values, browse, history (through the OPC Foundation's official MCP server, pinned and read-only) |
| Configuration API (HTTPS) | TCP 57512 | Channels, devices and tags with driver, address and data type; device health; the event log |

The Configuration API is optional but recommended. Without it Mosaic reads values, but cannot list tags quickly, explain why a device stopped reporting, or catch the set-ups below that give wrong values with Good quality.

## 1. On the Kepware server

Send the site the [Kepware pre-visit pack](KEPWARE_PREVISIT.md) ahead of the visit.


1. **Create a read-only user.** Kepware Administration (tray icon) → Settings → User Manager:
   - Add a user group, e.g. *Mosaic Read Only*. Allow: I/O tag read, System tag read, Internal tag read, Browse namespace, View event log. Deny every write and every project-modification permission.
   - Add a user in that group, e.g. `mosaic-reader`, with a long password.
   - Never give Mosaic the **Administrator** account. After a silent (`/qn`) install its password is **blank**, and the Configuration API accepts it. Set a password on it.
2. **OPC UA endpoint.** OPC UA Configuration Manager → Server Endpoints: Kepware listens on `localhost` only after install. Add an endpoint on the network adapter Mosaic reaches, port 49320, with security **Basic256Sha256, Sign and Encrypt**. Untick *None*.
3. **No anonymous OPC UA.** Project properties → OPC UA → *Allow anonymous login* = **No** (the default). Kepware's built-in *Anonymous Clients* group can write tags.
4. **Configuration API.** Administration → Settings → Configuration API Service: *Enable* = Yes, HTTPS port 57512, *Allow insecure (HTTP)* = **No**. The service runs as its own Windows service.
5. **Firewall.** Open TCP 49320 and 57512 on the Kepware machine from the Mosaic server only.

## 2. In Mosaic

Settings → MCP servers → Add from catalogue → **PTC Kepware**.

1. Enter the OPC UA address (`opc.tcp://<kepware-host>:49320`), the Kepware username and password.
2. **Read server certificate** and compare the thumbprint with OPC UA Configuration Manager → Instance Certificates. Use it.
3. Enter the Configuration API address (`https://<kepware-host>:57512`). **Read certificate**, check it, use it. The same user is used unless you enter a different one.
4. **Run setup checks.** Each item says Pass, Check or Fix, with the menu to fix it in.
5. **Provision & connect.** The first connection is rejected by Kepware with *BadSecurityChecksFailed*: Kepware does not yet trust Mosaic's client certificate. On the Kepware server, OPC UA Configuration Manager → **Trusted Clients**, select the certificate named **OPC UA MCP Server** (application URI `urn:mcp-kepware-…:UA:McpServer`), **Trust**, then Reinitialize the runtime. Test the connection again.

## 3. What Mosaic checks before trusting values

Ask *"is the Kepware data healthy?"*, or Mosaic calls the health check itself when values look odd. It reports:

| Finding | Why it matters |
|---|---|
| **Device communication error** (`_System._Error` = true) | Kepware cannot reach the machine; its tags are Bad or stale. |
| **Modbus device in server mode** | A Modbus device whose ID is the Kepware machine itself (`127.0.0.1`, `localhost` or its own IP) makes Kepware act as a Modbus *server*: tags read **0 with Good quality** and the machine is never polled. |
| **Simulated device** | Kepware generates values, with Good quality. |
| **32-bit word order** | Float/Long tags on Modbus depend on *First word low*. A mismatch with the PLC gives a wrong number (21.5 read as 0.0) with Good quality. Mosaic flags impossible float magnitudes. |
| **Demo / time-limited licence** | The free demo stops drivers after 2 hours per start: values go Bad. That is a Kepware outage, not a machine stop. |
| **Anonymous OPC UA login** | Anyone on the network can read, and the Anonymous Clients group can write. |

## 4. Asking about machines

- *"List the Kepware tags for Press 01"*: inventory with node ids, drivers and addresses.
- *"What are the current values of all temperature tags?"*: inventory, then one ReadValues call.
- *"Why did Line 2 stop reporting last night?"*: device health and the event log.

Tag node ids follow Kepware's naming: `ns=2;s=<Channel>.<Device>[.<Group>].<Tag>`.

## 5. Device ID formats (for whoever onboards machines in Kepware)

| Driver | Device ID |
|---|---|
| Modbus TCP/IP Ethernet | `<192.168.1.20>.1` (IP in angle brackets, then the unit id) |
| Siemens TCP/IP Ethernet | `192.168.1.30` (bare IP). Set the model (S7-300/400/1200/1500); S7-200 does not accept DB addresses. |
| Allen-Bradley ControlLogix | `<192.168.1.40>,1,0` (IP, backplane, slot). Prefer Symbolic protocol mode. |

## 6. A second (backup) Kepware server

If the site runs two Kepware servers with the same project (for example a Media Level Redundancy pair, or a standby PC), enter the backup server in the same connection: **Backup Kepware server: OPC UA address**, its OPC UA certificate thumbprint, and optionally its Configuration API address and certificate. The login is the same as the primary's, so create the same read-only user on both servers and trust Mosaic's "OPC UA MCP Server" client certificate on both.

- Mosaic always tries the primary first. It switches to the backup only when the primary **cannot be reached** (no answer, connection refused, timeout). A changed certificate or a refused login on the primary never fails over: those need an administrator.
- While on the backup, answers say so ("BACKUP server …, primary unreachable"), and Mosaic skips the dead primary for a minute at a time instead of waiting on every call. It returns to the primary once the session is reopened (after a restart of the session or of Mosaic).
- The setup checks test the backup too: it answers, its certificates are the confirmed ones, the login works, and its project has the same number of channels as the primary's. A backup that presents the **same** certificate as the primary (a cloned PC) is flagged: give each server its own instance certificate.
- Two **separate** Kepware servers with different projects are two connections, not a primary and a backup.

## Security summary

- Mosaic never writes tags or changes the Kepware project. OPC UA write, method and configuration tools are blocked; the Configuration API client sends GET requests only and refuses user and licence administration paths.
- Both logins are stored encrypted on the Mosaic server and used by Mosaic itself; the AI never sees them.
- Both server certificates are pinned. If either changes, Mosaic stops and asks an administrator to confirm the new one.
- Every read is in Mosaic's audit trail, and Kepware's own security log records the session.

Validated against Kepware Server 7.1 (PTC) with Modbus TCP, Siemens S7 and Kepware's Simulator driver, December 2026.
