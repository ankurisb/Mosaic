# Connect Litmus Edge

For the Mosaic administrator commissioning a site, with the site's Litmus Edge administrator. Allow 30–45 minutes per Litmus Edge, most of it on the Litmus side.

Mosaic reads Litmus Edge through **Litmus Automation's official MCP server**. Mosaic runs it for you as a locked-down container. The connection is **read-only**. Mosaic can:

- list DeviceHub devices and tags;
- read live values;
- read history from DataHub;
- read digital-twin models and system events.

It cannot create, change or delete devices, tags or twins. It cannot run containers or change configuration. The tools that could are blocked and never shown to the AI.

```
Mosaic ── MCP (private network) ──▶ litmus-mcp (official image, run by Mosaic)
           credentials added per request                 │
           by Mosaic, never stored in the container       ├── HTTPS 443  ──▶ Litmus Edge API (OAuth 2.0 client, Viewers group)
                                                          ├── TCP 8086   ──▶ DataHub history (read-only DB user)
                                                          └── TCP 4222   ──▶ live topics (optional token)
```

Validated against **Litmus Edge 4.4.3 LTS** (Docker edition). Other versions: see [Versions and limits](#8-versions-and-limits).

## 0. Before the site visit

Send the site the **[pre-visit pack](/docs/litmus-previsit)**. It holds:

- a questionnaire;
- the Litmus admin's to-do list;
- a preflight command to run on the Mosaic server.

Most failed commissioning visits come down to three things, and the pack settles them before anyone travels:

- a blocked port between IT and OT;
- an IP address the certificate does not cover;
- nobody on site with Litmus admin rights.

## 1. What you need

| Item | Used for | Who creates it |
|---|---|---|
| Litmus Edge address, e.g. `https://le-pune-01.plant.local` | everything | site |
| **OAuth 2.0 API client** in the **Viewers** group | devices, tags, live values, twins, events | Litmus admin |
| **DataHub DB user** with **READ** on `tsdata` | history | Litmus admin |
| Access token for live topics (optional) | live values pushed by Litmus Edge. Without it, Mosaic takes the current value as the latest point stored in DataHub (stored every 1–10 s, with its timestamp), and the live-topic tools are switched off | Litmus admin |
| TCP **443** open from the Mosaic server | everything | site IT/OT |
| TCP **8086** open from the Mosaic server | history | site IT/OT |
| TCP **4222** open from the Mosaic server (only with a token) | live topics | site IT/OT |
| The certificate's SHA-256 fingerprint, read on Litmus Edge or confirmed by its admin | certificate check | Litmus admin |

## 2. Create the credentials on Litmus Edge (Litmus admin)

Sign in to the Litmus Edge web UI as an administrator.

1. **API client.**
   1. Go to **System → Access Control → Tokens → Add API Credentials → OAuth 2.0 Client**.
   2. Name it `mosaic-readonly`.
   3. Add it to the **Viewers** group (built-in `default_viewers_group`, role *Viewer*) and to **no other group**.
   4. Copy the **client ID** and **client secret**. The secret is shown once.
2. **DataHub user.**
   1. Go to **DataHub → DB Users → Add**.
   2. Name it `mosaic_ro`. `admin`, `user` and `observer` are reserved.
   3. Give it **READ** on database **`tsdata`**, and nothing else.
   4. Set a strong password.
3. **Store history for each device Mosaic should analyse.**
   1. Go to **DeviceHub → Devices → (device) → Edit → Optional Settings**.
   2. Tick **Enable Data Store**.

   Without this, Mosaic sees live values but no history for that device.
4. **Firewall.** This applies to **appliance** installs (ISO / VM / hardware).
   1. Go to **System → Network → Firewall**.
   2. Allow TCP **8086**, and **4222** if used, from the Mosaic server's address. 443 is normally open already.

   The Docker edition has no firewall of its own; the host's network rules apply.
5. **Certificate fingerprint.**
   1. Open the certificate shown in the browser's address bar on Litmus Edge.
   2. Note its **SHA-256** fingerprint.

   You will compare it with what Mosaic reads in step 3. If the site uses a company CA, also export the **root CA certificate (PEM)**.

Give the credentials to the Mosaic administrator through the site's usual secure channel. Do not send them by chat or email. They are typed only into Mosaic's setup wizard, which stores them encrypted.

## 3. Run the setup wizard in Mosaic (Mosaic admin)

Go to **Settings → Data sources → MCP servers → + Add managed server → Litmus Edge**. The wizard has three steps. Every check runs from the Mosaic server and changes nothing on Litmus Edge.

**Step 1: Litmus Edge and certificate.**
- Enter a name for the connection (e.g. *Pune plant, Litmus Edge*) and the HTTPS URL.
- Press **Check address and certificate**.
- Mosaic reads the certificate and shows who it was issued to, its expiry and its SHA-256 fingerprint.
- Compare the fingerprint with the one from step 2.5. Only if they match, press **Use this certificate**.
- From then on Mosaic verifies Litmus Edge against exactly this certificate and **stops** if it ever changes.

If the URL is an IP address the certificate does not cover, the check names the certificate's own name. Press **Use the name …**. Mosaic then connects by that name and maps it to the IP, so no DNS change is needed. If the certificate is signed by a company CA and Litmus Edge does not send the full chain, paste the root CA under **Show certificate options**.

**Step 2: Credentials and checks.**
- Enter the API client ID and secret, and the DataHub user and password. Add the access token only if you want live topics.
- Press **Run all checks**:

| Check | What it proves | Typical fix |
|---|---|---|
| Address | the name resolves from the Mosaic server | add a DNS record, or use the IP plus *Name on the certificate* |
| Ports | 443 / 8086 / 4222 reachable | open them from the Mosaic server (step 2.4) |
| Certificate | name covered, fingerprint confirmed, verifies, not expiring | step 1 above |
| API client (read-only) | the token is issued, devices can be listed, and a change is **refused** | wrong secret → regenerate; change allowed → keep only the Viewers group |
| Version | Litmus Edge version is one Mosaic was validated on | see section 8 |
| DataHub history | the user can read `tsdata` and **cannot write** | READ only on `tsdata` |
| Live topics | token accepted over TLS | optional |
| Stored history | each device has history, and how far back | tick **Enable Data Store** (step 2.3) |

How the two "cannot change" checks work:
- The API client check reads the permissions Litmus Edge itself lists in the client's access token. It passes only if every one is a View permission (plus the account housekeeping scopes every Viewer gets: accept the EULA, change its own password). No change request is sent. On versions whose tokens list no permissions, it falls back to asking Litmus Edge to stop a device that does not exist; if that is answered without a permission decision the check shows **Check**.
- The DataHub check sends a write that is deliberately malformed, so nothing could be stored even if the user had write rights.

Items marked **Fix** must be resolved; items marked **Check** can be accepted, for example a device with no history that you don't need.

**Step 3: Connect.**
- Press **Provision & connect**. Mosaic starts Litmus's official MCP server next to itself:
  - no web UI and no published ports;
  - read-only file system, all Linux capabilities dropped;
  - trusts only this Litmus Edge's certificate.
- Mosaic pre-approves the 26 read-only tools.
- Press **Download commissioning report** for the site file. It lists every check, the certificate, the version and each device's history range, and contains no credentials.

## 4. Check it works

Ask in a chat with the connection enabled:
- *"Which devices are connected to Litmus Edge and are they all online?"*
- *"What is the current value of every tag on <device>?"*
- *"Show <tag> on <device> for the last hour: min, max, average."*

Answers should cite the Litmus tools used. Compare one value with the Litmus Edge UI (DeviceHub → device → Tags).

**For OEE and downtime:**
1. Press **Machine tags** on the connection.
2. Map, per machine, which tag is the part counter, the run state and the stop reason.

Mosaic then computes OEE from history and does not guess.

## 5. What Mosaic does and doesn't do

- **Read-only, three layers deep:**
  - the Viewers role on Litmus Edge;
  - the read-only DataHub user;
  - Mosaic's tool policy, which shows the AI only the 26 read tools.

  Tools that change devices, tags, twins, containers or the marketplace are blocked. The MCP server's own *server info / upgrade* tool is blocked too.
- **TLS is always verified.**
  - The official MCP server normally falls back to an unverified connection when verification fails, and reports it with a `tls_warning`.
  - Mosaic gives the server only the confirmed certificate to trust, and **refuses any answer that carries a `tls_warning`**.
  - Mosaic re-checks the certificate every 10 minutes.
- **Credentials:**
  - stored encrypted in Mosaic;
  - added by Mosaic to each request to the MCP server, on the private Docker network;
  - never written into the container, never shown again in the UI, never sent to the AI.
- Every call is in **Settings → Audit**.

## 6. Change or rotate credentials

1. Open the connection and choose **Edit**. The wizard opens with blank secret fields; blank keeps the stored value.
2. Enter the new secret, run the checks, then press **Update & restart**.

If Litmus Edge gets a new certificate, the connection stops with *"certificate has CHANGED"*. Run step 1 again, confirm the new fingerprint with the Litmus admin, and update.

## 7. Troubleshooting

| Message | Cause | Fix |
|---|---|---|
| *Could not reach Litmus Edge* | network / firewall / wrong URL | Ports check in the wizard |
| *certificate has CHANGED* | new or replaced certificate (or interception) | confirm the new fingerprint with the Litmus admin before accepting |
| *certificate is for … not …* | IP not in the certificate | set **Name on the certificate** |
| API client check *Fix: token refused* | wrong ID/secret, or client deleted | regenerate under System → Access Control → Tokens |
| *client can change Litmus Edge* | client is in a group with more than Viewer | remove it from every group except Viewers |
| DataHub *401* | wrong DataHub password | reset under DataHub → DB Users |
| No history for a device | Data Store not enabled, or retention expired | step 2.3; see retention below |
| *Litmus Edge did not verify (tls_warning)* | certificate trust broken mid-session | re-run the wizard's certificate step |

## 8. Versions and limits

- **Versions.**
  - Validated on **4.4.3 LTS**.
  - Other 4.x releases are expected to work; the wizard warns and the checks show what works.
  - **3.16 LTS is not validated.**
- **Litmus Edge Manager (LEM)** is not supported yet. Connect each Litmus Edge directly.
- **Retention.** DataHub keeps a limited window, set on Litmus Edge. For long trends, Mosaic should read the site's historian or warehouse, where the data usually also lives.
- **DataHub (8086) is plain HTTP on Litmus Edge.**
  - The DataHub password and the history crossing that link are not encrypted.
  - Keep the Mosaic server and Litmus Edge on a trusted network segment, and use a password not used anywhere else.
  - The wizard notes this as **Check**.
- **Air-gapped sites.** Mosaic needs the image `ghcr.io/litmusautomation/litmus-mcp-server` (pinned by digest). Bundle it with the Mosaic install (`docker save` / `docker load`); it must also be listed in `MCP_ALLOWED_IMAGES`.
