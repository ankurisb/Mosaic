# Connect OPC UA

Mosaic reads any OPC UA server: a PLC with a built-in OPC UA server (Siemens S7-1500, Beckhoff, B&R, Mitsubishi iQ-R …), Kepware / KEPServerEX, an Ignition or other SCADA OPC UA server, or a historian with an OPC UA interface. It uses the **OPC Foundation's official OPC UA MCP server**, which Mosaic runs for you as a locked-down container.

Mosaic is **read-only** on OPC UA. It can browse, read live values and read history. It cannot write values, call methods, change history, create subscriptions or change the server's configuration: those tools are blocked and never shown to the AI.

## 1. What you need

- The server's address, `opc.tcp://host:port[/path]` (Kepware's default is port 49320; many PLCs use 4840).
- A login on the OPC UA server: **Anonymous**, or a **username and password**. Use a read-only account.
- Network access from the Mosaic server to that address and port.
- Someone who can **trust a client certificate** on the OPC UA server (step 4).
- Managed MCP servers enabled (Mosaic Enterprise installs have them on).

## 2. Add the connection

1. **Settings → Data sources → MCP servers → + Add managed server → OPC UA (OPC Foundation official MCP server).**
2. Enter the **OPC UA server address**.
3. **Security mode:** leave blank for the strongest the server offers. Choose `None` only on an isolated network.
4. **Login:** Anonymous, or Username with a username and password. Mosaic stores the login encrypted and opens the OPC UA session itself; the AI never sees it, and the MCP container never receives it.

## 3. Confirm the server's certificate

1. Click **Read server certificate**. Mosaic asks the server for its endpoints and shows its name, the security it offers and its certificate thumbprint (SHA-1).
2. Compare that thumbprint with the one shown on the OPC UA server (Kepware: OPC UA Configuration Manager → Instance Certificates; PLCs: the certificate page of the engineering tool).
3. If they match, click **Use this certificate**, then **Provision & connect**.

Mosaic connects only while the server presents **that** certificate. If it ever changes (a renewal, or a different machine answering at the same address), Mosaic stops and says so until an administrator confirms the new thumbprint here.

## 4. Trust Mosaic's client certificate on the OPC UA server

The first connection usually fails with *"the OPC UA server does not trust Mosaic's client certificate yet"*. That is normal OPC UA security. On the OPC UA server, find the rejected client certificate named **OPC UA MCP Server** (application URI `urn:mcp-opcua-…:UA:McpServer`, shown in the error) and trust it:

| Server | Where |
|---|---|
| Kepware / KEPServerEX | OPC UA Configuration Manager → Trusted Clients → select it → Trust |
| Siemens S7-1500 | TIA Portal → PLC properties → OPC UA → Server → Security → trusted clients (or allow auto-accept during commissioning) |
| Ignition | Config → OPC UA → Security → Server tab → Quarantined → Trust |
| Prosys / Unified Automation / other | the server's certificate manager: move it from *rejected* to *trusted* |

Then ask your question again: Mosaic retries the session automatically. The certificate is kept in the connector's own data volume, so you trust it **once**; it survives restarts and edits. Deleting the connection deletes it.

## 5. What the AI can ask

- **Browse** the address space and find tags ("what tags does Line 3 have?").
- **Live values** of many tags at once, with their status codes.
- **History**, if the server keeps any: raw values, and server-side aggregates (average, minimum, maximum, count …) per minute, hour or day. Long trends use the aggregates, not millions of raw samples.
- **Fleet screens**: one tag across many machines (e.g. `Plant/**/SpindleTemp`), which machines are rising, hottest, or stopped reporting.

**History is optional in OPC UA.** Most PLCs and plain Kepware keep **no** history; they serve live values only. Mosaic checks the server's history capability and says so plainly instead of guessing. For trends on such a site, connect the plant's historian too (Ignition, PI, a SQL historian, InfluxDB …).

Node IDs in answers look like `ns=2;s=Line3.Press7.Temp`. Values whose status is not *Good* are reported as such and not treated as measurements.

### Large fleets

The official OPC UA MCP server reads server-side aggregates **one tag per call**. A screen of 1,000 machines therefore makes about 1,000 small calls; at the default limit of 60 calls a minute that takes about 17 minutes (Mosaic screens in budgeted passes and resumes from cache, so the answer still arrives, but slowly). Each call is cheap for the OPC UA server (a few milliseconds), so for fleets of hundreds of machines an administrator can raise the connection's limit under **Tool access → Limits** (for example 600 calls a minute, 4 at a time) after checking with whoever owns the OPC UA server.

## 6. Security, in short

- The container runs with no Linux capabilities, a read-only file system, capped memory and CPU, on Mosaic's private network only, with a random bearer token only Mosaic holds.
- The image is pinned to an exact build (by digest) of `ghcr.io/opcfoundation/uanetstandard/mcpserver`.
- Pre-approved tools: Browse, BrowseNext, BrowseAll, TranslateBrowsePaths, QueryFirst/Next, Read, ReadValue(s), ReadNode, GetConnectionStatus and the history **read** tools. Everything else is blocked. If a new version of the server adds or changes tools, they stay blocked until an administrator reviews them (Tool access).
- Connect, Disconnect, discovery (FindServers), server registration and configuration tools are handled by Mosaic or disabled.

## 7. Troubleshooting

| Message | What to do |
|---|---|
| *certificate has CHANGED* | Read the certificate again, check it with the OPC UA server's administrator, and confirm the new thumbprint (Edit → Update & restart). |
| *does not trust Mosaic's client certificate* | Step 4. |
| *username or password was rejected* | Check the login (Edit → enter it again → Update & restart). |
| *did not accept a session within 25 s* | Usually step 4 on a first connection; otherwise the security mode or a firewall. |
| *Could not reach the OPC UA server* | Address, port, firewall, or the server is down. |
| *this server holds no history* | Expected for most PLCs and Kepware without a historian; connect the historian. |
