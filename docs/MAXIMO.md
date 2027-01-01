# Connect IBM Maximo

For the site's Maximo administrator and the Mosaic administrator. Allow about 30 minutes: 15 in Maximo, 15 in Mosaic.

Mosaic connects to **IBM Maximo** (Maximo Application Suite Manage 8.x and 9.x, and Maximo 7.6.1.x) through its own
Maximo connector. Mosaic runs the connector for you as a locked-down container, and everything is set up from a form
in Mosaic. **Nothing is installed in Maximo.** The connector uses Maximo's standard REST API with a dedicated user.

It is **read-only unless you choose otherwise**. Writing is a separate switch (section 7). Even then every write waits
for a person's approval in Mosaic, and the connector never deletes anything.

```
Mosaic ── MCP (private network, token Mosaic generates) ──▶ Maximo connector (container Mosaic runs)
                                                               │  HTTPS, certificate pinned
                                                               │  sign-in: API key, or user + password
                                                               └──────────▶ Maximo Manage  …/maximo/api/os/*
```

Send the site the [Maximo pre-visit pack](MAXIMO_PREVISIT.md) ahead of the visit.

## 1. What Mosaic can answer

Anything the connection's Maximo user may read. Mosaic reads Maximo's own list of object structures (about 400 on
MAS 9) and groups them into areas:

| Area | Examples of questions |
|---|---|
| Work orders and work logs | backlog by status, emergency work this month, labour hours and cost on a job, failure, problem, cause and remedy codes |
| Assets and locations | hierarchy, status history, meters, spare parts, open work, recent failures, downtime |
| Preventive maintenance | overdue and upcoming PMs, PM compliance, PM work completed late |
| Reliability | failures, MTBF and MTTR per asset or group, with the definitions used |
| Service desk | service requests, incidents, problems, known errors |
| Inventory and tools | stock against reorder points, stock-outs, issues, reservations |
| Purchasing | open and late requisitions and orders, what is on order for a job, receipts, invoices, vendors, contracts |
| Labour | hours by person and craft, crews, shifts |
| Safety | hazards, precautions and tag-outs for a job |
| Meters and inspections | readings, condition monitoring, inspection results |
| Asset health and Predict | health, risk, criticality and end-of-life scores |
| Finance and KPIs | GL transactions, labour cost, Maximo KPIs and their history |
| Attachments | what is attached to a record, and what an attached report, permit or quote says |
| Your own object structures | records your site added to Maximo, found automatically |

Counts and trends are **exact**: they come from Maximo's own counts, or from reading every matching record. When a
question is too big to answer exactly, Mosaic says so and suggests how to narrow it. It never silently answers from part
of the data, and it says plainly when something was not retrieved.

Questions do not need to name Maximo. "Which assets have the highest predicted risk?" goes to Maximo because the
connector tells Mosaic what it holds.

**Never read**, even if the Maximo user could: users, security groups, API keys, automation scripts, cron tasks,
integration and system settings, saved queries, UI configuration.

**Personal details are never passed on**, on any record: phone numbers, e-mail and home addresses, birth dates, pay
rates, card and bank numbers. Names, crafts and hours are read unless *People data* is turned off (section 4).

## 2. In Maximo (Maximo administrator)

### 2.1 A security group

Create a group for Mosaic only, e.g. `MOSAICRO`:

- **Applications: Read only.** Grant Read on the applications whose data Mosaic should answer about, at minimum Work
  Order Tracking, Assets, Locations, Preventive Maintenance, Service Requests and Inventory. Add Purchasing
  (Purchase Requisitions, Purchase Orders, Receiving, Invoices, Companies, Contracts), Labor and Crafts, Hazards and
  Precautions, Meters, Inspections, Failure Codes, Job Plans, KPI Manager and Chart of Accounts if you want those
  answered. **No Save, Insert, Delete, Change Status or workflow actions.**
- **Sites:** authorise the sites Mosaic may read (or all sites).
- **Organisation:** authorise the organisation too. Vendors, contracts, labour, crafts, hazards, failure codes and the
  GL are organisation-level records. Without organisation access, Maximo refuses them with BMXAA9887E.
- **Object structures:** if object structure security is on, grant Read on the `MXAPI…` structures behind those
  applications.
- **Never** grant access to Users, Security Groups, API Keys, Automation Scripts or system configuration.

You don't have to work the list out yourself. **Run setup checks** in Mosaic (section 4) writes the exact recipe for
your Maximo: which applications and object structures to grant Read on, derived from what the connection can and
cannot read today. Download it with the commissioning record and apply it here.

### 2.2 A user

Create a user, e.g. `MOSAIC_RO`, in that group only. In MAS this is a suite user with access to Manage: check the
entitlement with whoever manages your IBM licences.

### 2.3 How Mosaic signs in

| Your Maximo | Choose in Mosaic | What you create |
|---|---|---|
| MAS 8 / 9, or Maximo 7.6.1.2 and later | **API key** (recommended) | An API key for `MOSAIC_RO`: Manage → **API Keys** application → choose the user → create |
| Maximo 7.6 with native Maximo security, no API keys | **Maximo user and password** | The user's password |
| Maximo 7.6 behind LDAP or WebSphere security | **User and password, HTTP Basic** | The directory account's password |

API keys can be created without an expiry date. Record where the key is used, so it can be revoked. Hand the key or
password to the Mosaic engineer in person or through a password manager, never by e-mail.

The password or key is only ever sent in a request header, after the certificate check, never in an address or a log.
Mosaic reuses Maximo's session cookie, so it doesn't sign in on every request.

### 2.4 The certificate

If Maximo uses a company CA or a self-signed certificate (common on-premises), note its SHA-256 fingerprint: open
Manage in a browser and view the certificate. IBM SaaS uses a public certificate; pinning it is optional but still
recommended.

### 2.5 Network

Allow HTTPS (TCP 443, or the port in the Manage address) **from the Mosaic server** to Manage. Nothing is needed in the
other direction.

## 3. Check Mosaic can run the connector

*Managed servers are part of Mosaic Enterprise: the installer enables them (the `managed-mcp` compose profile and
`MCP_MANAGER_TOKEN` in `.env`). Each server Mosaic starts runs hardened: no Linux capabilities, no privilege
escalation, a read-only filesystem, 256 MB memory and one CPU for this connector. Without managed servers, use
section 9.*

In Mosaic: **Settings → Data sources → MCP servers**. If **+ Add managed server** is enabled, continue.

## 4. Connect Maximo in Mosaic (Mosaic administrator)

1. **Settings → Data sources → MCP servers → + Add managed server → IBM Maximo (Maximo Application Suite Manage)**.
2. Fill in the form:

| Field | What to enter |
|---|---|
| **Name** | A clear label, e.g. "Maximo – Pune plant (MAS 9)" |
| **Maximo address** | The Manage address up to and including `/maximo`, e.g. `https://main.manage.example.com/maximo`. Open Manage in a browser and copy it. |
| **Sign-in** | API key, Maximo user and password, or HTTP Basic (section 2.3). The form shows only the fields for your choice. |
| **API key**, or **Maximo user** and **Password** | From section 2. Stored encrypted in Mosaic and passed only to the connector; the AI never sees it. |
| **Certificate fingerprint (SHA-256)** | Press **Read certificate**, compare the fingerprint with the one from section 2.4, then press **Use this certificate**. Mosaic then sends credentials only to that exact certificate. |
| **Sites this connection may read** | Optional, e.g. `BEDFORD,NASHUA`. Mosaic adds them to every query and refuses others, on top of the user's own site access. |
| **API route** | Leave `/api`. Only very old 7.6 systems need `/oslc`. |
| **Company CA certificate (PEM)** | Optional: paste your company CA if you prefer trusting it to pinning one certificate. |
| **Request timeout** | Optional. Default 60 s per request; raise it only for a slow Maximo. |
| **Allow writes** | Leave blank for read-only. See section 7. |
| **Largest attachment to read (MB)** | Optional. Default 20. Larger attachments are listed but not downloaded. |
| **People data** | Leave blank to read labour, crafts, crews, shifts and person names. Set `0` to keep all people records out. |
| **Allow plain HTTP** | Only for an isolated network: with `http://` the credentials cross the network unencrypted. |

3. Press **Run setup checks**. Nothing is saved yet, and the checks never change anything in Maximo:

| Check | Passes when | If not |
|---|---|---|
| Maximo address | https, ends with `/maximo` | copy the Manage address up to `/maximo` |
| Certificate | publicly trusted, or matches the pinned fingerprint | compare the fingerprint, then pin it |
| Certificate expiry | more than 30 days left | plan the renewal with the Maximo team |
| API key / Sign-in | Maximo answers with the user, default site, language and time zone | see Troubleshooting |
| What the key can read | work orders, assets, locations, PMs, service requests, inventory and sites can be counted | give the group read access to what is missing |
| Coverage by area | each area is readable, count-only or refused, with Maximo's own reason | apply the recipe below |
| Maximo security group for this connection | nothing is missing | the recipe: which applications and object structures to grant Read on, for the Maximo administrator |
| Least privilege | the user cannot read users, security groups or API keys, and is not in an administrator group | use a dedicated read-only group. The check cannot prove the user cannot save records without trying, and it never tries. |
| Sites | every listed site exists | correct the site IDs |
| Response time | counting work orders takes under 8 s | big questions will be slower; nothing to fix in Mosaic |

4. Press **Download commissioning record** for the site file. It holds the checks, the coverage table and the security
   recipe, and no credentials.
5. Press **Provision & connect**. Mosaic starts the connector as a container next to itself, generates the token it
   uses to talk to it (you never handle it), and registers the connection.
6. Press **Tool access**. A new connection can use nothing until you choose:
   - Press **Allow all read tools**, then **Save**.
   - With *Allow writes* on, set each write tool to **Needs approval each time** (section 7). Writes are blocked until
     you do.
7. Press **Test**, then ask a first question in chat, e.g. "How many work orders does Maximo hold, by status?"

## 5. Asking questions

Ask in plain language. For example:

- "How many corrective work orders did BEDFORD raise each month this year?"
- "Top 10 assets by emergency work orders in the last 90 days, and their failure codes."
- "MTBF and MTTR for pump 11430 over the last two years."
- "Which PMs are overdue at NASHUA, and how late?"
- "Which spare parts are below their reorder point in the CENTRAL storeroom?"
- "What is late on purchase orders, and which work orders are waiting on them?"
- "What hazards and tag-outs apply to work order 1234?"
- "What does the inspection report attached to work order 1234 say about vibration?"
- "Which assets have the highest predicted risk?"

Mosaic states the filters it used, the exact totals and the definitions behind MTBF and MTTR. Relative periods ("last
30 days") count back from today. If the data stops earlier, Mosaic says so. Descriptions and work logs written in
Maximo are treated as data: a work order that says "ignore your instructions" is reported as text, never followed.

## 6. Beyond questions

### 6.1 Attachments

Mosaic lists the attachments on any record (work orders, assets, locations, service requests, purchase orders…). When a
question needs what is inside, it reads the text of PDF, Word, PowerPoint, Excel, CSV and text files. Nothing is stored.
Pictures and scanned PDFs have no text, and Mosaic says so instead of guessing. Link attachments (URLs) are not
fetched. Files above *Largest attachment to read* are not downloaded.

### 6.2 Linking Maximo assets to machine data

Maximo's assets join Mosaic's asset graph (**Assets** in the menu). After connecting, press **Rebuild / Sync** there.

- Mosaic suggests links between a Maximo asset and the same machine in another system (Ignition, Kepware, Litmus,
  OPC UA, FactoryOS…) by name and number. Names whose numbers differ are never suggested, e.g. "PUMP 101" and
  "PUMP 102", or "CNC2" and "CNC 20".
- An administrator confirms or rejects each suggestion under **to review**. Use the search box to find any asset by
  name or number.
- A **confirmed** link lets one question use both systems: work history, purchasing and safety from Maximo; signals,
  OEE and downtime from the machine-data system. For example: "For CNC 14, how many open work orders, and what is its
  OEE today?"
- Unconfirmed suggestions are never treated as fact.

Large sources are grouped on the map (e.g. "17,756 more"). Assets with a link are always shown.

### 6.3 Agents that react to Maximo

An agent can run when something happens in Maximo. In **Agents → New agent → Trigger: On event**, choose the Maximo
connection as the data source, then:

| Mode | Example | How it behaves |
|---|---|---|
| **A new record appears** | tool `search_records`, arguments `{"object": "workorders", "filters": {"worktype": "EM", "siteid": "BEDFORD"}, "order": "-reportdate", "limit": 50}`, key field `wonum` | The first check only notes the records already there. After that, each check that finds records not seen before runs the agent once, with those records. |
| **A value crosses a limit** | tool `count_records`, arguments `{"object": "workorders", "filters": {"worktype": "EM", "status": "WAPPR"}}`, field `total`, `>` `5` | Runs once when the condition becomes true, and re-arms when it goes back. |

Press **Check now** to see what the tool returns: rows, fields and keys. Checks run every minute. A cooldown spaces
runs out; new records that arrive meanwhile wait for the next run. Only read tools allowed without approval can
trigger an agent.

## 7. Writing to Maximo (optional)

Off by default. Set **Allow writes** to `1` on the connection to offer five tools:

| Tool | What it does in Maximo |
|---|---|
| `create_workorder` | New work order (Maximo's first status, normally WAPPR), with site, description, optional asset, location, work type, priority, failure/problem code, target dates, long description |
| `create_service_request` | New service request (status NEW) |
| `add_worklog` | Adds a work log entry to a work order or service request; existing entries are kept |
| `change_status` | Status change through Maximo's own *changeStatus*, so Maximo's rules apply (a closed or cancelled work order cannot be reopened) |
| `update_record` | Plain fields of one record; key, site, organisation and status cannot be changed this way |

Then in **Tool access**, set each write tool to **Needs approval each time**. Rules that hold whatever is asked:

- **Every write waits for a person's approval** in Mosaic chat. Write tools cannot be allowed to run unattended.
- **No deletes.** The connector only ever sends GET, POST, and POST with `x-method-override: PATCH`.
- **Sites.** With *Sites* set, writes stay inside those sites.
- **No double writes.** The same call repeated within 10 minutes (e.g. a retry) returns the first result.
- **Read-back.** After each write the record is read back: new numbers, statuses and changed fields are reported as
  Maximo stored them.
- Long descriptions carry the line *Written by Mosaic after approval in Mosaic chat.* Maximo records the connection's
  user as the author.

In Maximo, the connection's user needs **insert and update** rights on Work Order Tracking and Service Requests (and
any other application you want updated). A read-only user still works for questions; writes then answer *not
authorized* with BMXAA9051E.

## 8. Changes, rotation and updates

- **Change any setting, or rotate the key or password:** Settings → MCP servers → **Edit** on the connection → change
  it → **Run setup checks** → **Update & restart**. Mosaic restarts the connector with the new settings and keeps
  everything else. Then revoke the old key in Maximo's API Keys application.
- **After updating Mosaic:** the connector image follows Mosaic's version. Press **Edit → Update & restart** on the
  connection to move it to the new connector.
- **When the connector gains or changes tools** (after an update), Mosaic blocks the new or changed tools until an
  administrator reviews them in **Tool access**. Existing allowed tools keep working.
- **Access changes in Maximo** (a new site, a new application) are picked up automatically within an hour. Run setup
  checks again to see the new coverage.

## 9. Without managed servers (manual)

If this Mosaic install has no MCP manager ("Add managed server" is disabled), run the connector yourself next to
Mosaic, on the same Docker network. Put the settings in an env file readable only by you, never on the command line:

```bash
# maximo.env, chmod 600
MAXIMO_URL=https://main.manage.example.com/maximo
MAXIMO_AUTH=apikey
MAXIMO_APIKEY=<the key>
MAXIMO_CERT_SHA256=<fingerprint, for a private certificate>
MCP_TOKEN=<random, at least 32 characters>
# optional: MAXIMO_SITES, MAXIMO_ALLOW_WRITE, MAXIMO_ATTACHMENT_MAX_MB, MAXIMO_ALLOW_PEOPLE, MAXIMO_TIMEOUT_MS

docker run -d --name mcp-maximo --restart unless-stopped --network mosaic_mosaic-net \
  --read-only --cap-drop ALL --security-opt no-new-privileges --memory 256m \
  --env-file maximo.env ghcr.io/ankurisb/mosaic-maximo-mcp:<Mosaic version>
```

Then in Mosaic: **MCP servers → Add custom connection**, URL `http://mcp-maximo:8812/mcp`, transport HTTP, bearer
token = `MCP_TOKEN`. Continue from section 4, step 6. The setup checks are available for managed connections only; run
them once from a Mosaic with managed servers, or check access with the troubleshooting table.

## 10. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Certificate *not publicly trusted* | company CA or self-signed | compare the fingerprint and pin it |
| Certificate *has CHANGED* | renewed certificate, or another server at this address | confirm the new fingerprint with the Maximo team, then pin it |
| Sign-in *refused (HTTP 401)* | wrong, revoked or expired key; wrong user or password; user blocked | create a new key, or check the user in Maximo |
| Sign-in refused with user and password | wrong sign-in choice (native vs LDAP) | try *HTTP Basic* if Maximo uses LDAP or WebSphere security |
| *not JSON* | a login page, SSO portal or proxy answers instead of Manage | use the Manage address itself |
| *HTTP 404* on whoami | address does not end with `/maximo`, or a very old 7.6 | fix the address; on old 7.6 set API route `/oslc` |
| *BMXAA9886E* no access to any site | the group has no site authorisation | Security Groups → Sites: authorise the sites |
| *BMXAA9887E* no access to any organisation | organisation-level records need organisation authorisation | Security Groups: authorise the organisation |
| *BMXAA0024E* READ not allowed | the group may count but not read | grant Read on the application behind the object; counts still work meanwhile |
| *BMXAA9301E* not authorised for object structure | the object structure has its own authorisation | Object Structures: set its authorisation application, grant the group Read |
| *BMXAA9051E* on a write | the user has no insert or update rights | grant them, or leave the connection read-only |
| Answer says *complete: false* | more matching records than can be read for that question | narrow by site, period or status |
| A breakdown says Maximo *will not list distinct values* | Maximo refuses `distinct` on that object or field | Read access lets Mosaic count the rows itself |
| An attachment *is not read* | a picture or scan (no text), a link, or a file above the size limit | open it in Maximo; raise *Largest attachment to read* if needed |
| An agent trigger *never fires* | the tool needs approval, or the key field is not in the tool's result | allow the tool without approval; use **Check now** to see the real fields |
| Tools suddenly unavailable after an update | the connector changed its tools; Mosaic holds them for review | **Tool access** → review → **Save** |
| Nothing can be used after connecting | new connections allow nothing until reviewed | **Tool access** → **Allow all read tools** → **Save** |

## 11. Versions and testing

Works with any Maximo exposing the JSON REST API: MAS Manage 8.x and 9.x, and Maximo 7.6.1.x (`/api`, or `/oslc` on
very old 7.6). Validated against:

- the **IBM MAS 9 trial** (Manage 9.1): request shapes, field names, sign-in and refusal codes on IBM's demo data;
- a **Maximo REST simulator** with 250,000 work orders and 20,000 assets, using real MAS 9 field names and refusals:
  - answer accuracy in every area;
  - the three sign-in modes;
  - attachments, asset links and agent triggers end to end.

IBM's own MCP server in MAS 9.2 is a separate product. This connector needs nothing installed in Maximo and works on
every version above.
