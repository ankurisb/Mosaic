# Kepware: pre-visit pack

For whoever looks after the Kepware server at the site. Do these before the Mosaic visit; each takes minutes. Mosaic only **reads** from Kepware: it never writes tags or changes the project.

## 1. Information we need

| Item | Example | Where to find it |
|---|---|---|
| Kepware product and version | Kepware Server 7.1, KEPServerEX 6.14 | Kepware Configuration → Help → About |
| Kepware server address (name or IP) reachable from the Mosaic server | `kep01.plant.local` / `10.1.20.15` | |
| Machines in Kepware: channel, device, driver | `Press.Line1`, Modbus TCP/IP Ethernet | Kepware Configuration, project tree |
| Licences active for every driver in use | not "Time limited" | Kepware Configuration → Help → License Utility |
| Server time zone | IST (UTC+05:30) | Windows clock |

## 2. Network (firewall on the Kepware server)

Allow from the **Mosaic server only**:

| Port | Protocol | Use |
|---|---|---|
| TCP 49320 | OPC UA (opc.tcp) | values, browse |
| TCP 57512 | HTTPS | Configuration API: tag list, device health, event log |

Plain HTTP (57412) is not used and should stay disabled.

## 3. Read-only user

Kepware Administration (tray icon) → Settings → **User Manager**:

1. Add a user group, e.g. *Mosaic Read Only*. Allow only:
   - I/O tag read, System tag read, Internal tag read
   - Browse namespace
   - View event log
   - Configuration API: read (project) permissions only

   Deny every write, every project modification, and user/licence management.
2. Add a user in that group, e.g. `mosaic-reader`, with a password of at least 14 characters. Give the password to the Mosaic engineer in person or through your password manager, never by email.
3. Make sure the built-in **Administrator** account has a password. After a silent install it is blank, and the Configuration API accepts it.

## 4. OPC UA endpoint

OPC UA Configuration Manager (Kepware tray icon):

1. **Server Endpoints**: add an endpoint on the network adapter the Mosaic server reaches, port 49320. Security: **Basic256Sha256, Sign and Encrypt**. Untick *None*.
2. Project properties → OPC UA → *Allow anonymous login* = **No**.
3. Reinitialize the runtime.
4. Note the server certificate thumbprint (OPC UA Configuration Manager → Instance Certificates → View). The Mosaic engineer will compare it with what Mosaic reads.

## 5. Configuration API

Kepware Administration → Settings → **Configuration API Service**:

- Enable: Yes
- HTTPS: Yes, port 57512
- Allow insecure (HTTP): **No**

Note the certificate shown there (View certificate) for the same comparison.

## 6. On the day

1. The Mosaic engineer adds the connection in Mosaic and runs **Setup checks**. Every item should read Pass, or Check with an agreed reason.
2. Mosaic's first connection is rejected by Kepware until you trust it: OPC UA Configuration Manager → **Trusted Clients** → select the certificate named **OPC UA MCP Server** (`urn:mcp-kepware-…:UA:McpServer`) → **Trust** → Reinitialize. This is expected.
3. Mosaic reads a few known tags. Compare one value per machine with the HMI or PLC, including at least one 32-bit value (Float/Long) on each Modbus device: a wrong word order gives a wrong number with Good quality.
4. The engineer downloads the **commissioning record** from the setup checks for the site file.

## Things that make values wrong while Kepware shows Good

| Set-up | Effect |
|---|---|
| Modbus device ID is the Kepware machine itself (127.0.0.1, localhost, its own IP) | Kepware serves its own memory: tags read 0 |
| 32-bit word order does not match the PLC | wrong number (21.5 reads 0.0) |
| Device set to Simulated | generated values |
| Demo licence | drivers stop after 2 hours |

Mosaic checks all four, but it is quicker to fix them before the visit.
