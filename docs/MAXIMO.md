# Connect IBM Maximo

Mosaic reads **IBM Maximo** (Maximo Application Suite Manage 8.x and 9.x, and Maximo 7.6.1.x) through its own **read-only Maximo connector**. Mosaic runs the connector for you as a locked-down container. It only sends GET requests to Maximo's REST API, so it cannot create, change, approve or delete anything in Maximo.

Mosaic can answer questions about:

- **work orders**: status, backlog, type, priority, dates, labour hours and cost, failure, problem, cause and remedy codes;
- **assets and locations**: hierarchy, status, meters, spare parts, open work and recent failures;
- **preventive maintenance**: overdue and upcoming PMs, PM work completed late;
- **service requests** and **inventory**: stock against reorder points, stock-outs;
- **reliability**: failures, MTTR and MTBF per asset or group of assets, with the definitions used.

Counts and trends are exact. They come from Maximo's own counts, or from every matching record. When a question is too big to answer exactly, Mosaic says so and suggests how to narrow it. It never silently answers from part of the data.

```
Mosaic ── MCP (private network) ──▶ maximo connector (run by Mosaic, read-only container)
                                       │  HTTPS 443, GET only, "apikey" header
                                       └──────────────▶ Maximo Manage  …/maximo/api/os/MXAPIWODETAIL, MXAPIASSET, …
```

Send the site the [Maximo pre-visit pack](MAXIMO_PREVISIT.md) ahead of the visit.

## 1. In Maximo (Maximo administrator)

1. **A read-only security group**, e.g. `MOSAICRO`:
   - Applications: **Read** access only to Work Order Tracking, Assets, Locations, Preventive Maintenance, Service Requests, Inventory (and Job Plans, Failure Codes, Meters if you want those questions answered). No Save, Insert, Delete, Change Status, Route Workflow, or any other action.
   - Sites: the sites Mosaic may read (or all).
   - If the API object structures (`MXAPIWODETAIL`, `MXAPIASSET`, `MXAPIOPERLOC`, `MXAPIPM`, `MXAPISR`, `MXAPIINVENTORY`, `MXAPISITE`) use object structure security, grant **Read** on them for this group.
   - Do **not** grant access to Users, Security Groups, API Keys or system configuration.
2. **A user** in that group only, e.g. `MOSAIC_RO`. In MAS this is a suite user with access to Manage; check the entitlement with whoever manages your IBM licences.
   *Run setup checks* (section 2) writes the exact security-group recipe for this Maximo: the applications and object structures to grant Read on, derived from what the key could and could not read, for the Maximo administrator to apply.
3. **How Mosaic signs in** (choose one in the Mosaic form):
   - **API key** (recommended; MAS 8/9 and 7.6.1.x): the `apikey` header.
   - **Maximo user and password** (native Maximo security, 7.6): the `maxauth` header.
   - **User and password over HTTP Basic** (Maximo behind LDAP / application-server security).
   The password is only ever sent in a header, never in the address, and Mosaic reuses Maximo's session cookie so it does not sign in on every request.
4. **An API key for that user** (API key sign-in): Manage's **API Keys** application (search "API Keys" in the menu), choose the user, and create the key. Keys can be created without an expiry date; whoever owns the user should record where the key is used, so it can be revoked if needed.
5. **The certificate**: if Maximo uses a company CA or a self-signed certificate (common on-premises), note its SHA-256 fingerprint (open Manage in a browser and view the certificate). The Mosaic engineer will compare it with what Mosaic reads.

## 2. In Mosaic (Mosaic administrator)

Settings → MCP servers → Add from catalogue → **IBM Maximo**.

1. **Maximo address**: the Manage address up to and including `/maximo`, e.g. `https://main.manage.example.com/maximo`.
2. **API key**: paste it. It is stored encrypted in Mosaic and passed only to the connector container; the AI never sees it.
3. **Certificate**: press **Read certificate**. If it is not publicly trusted, compare the fingerprint with the one from step 1.5 and press **Use this certificate**. Mosaic then sends the key only to that exact certificate. Optional but recommended for a public certificate too.
4. **Sites this connection may read** (optional): e.g. `BEDFORD,NASHUA`. Mosaic adds them to every query and refuses others, on top of the Maximo user's own site access.
5. Press **Run setup checks**:

| Check | Passes when | If not |
|---|---|---|
| Maximo address | https, ends with `/maximo` | copy the Manage address up to `/maximo` |
| Certificate | publicly trusted, or matches the pinned fingerprint; not expiring within 30 days | compare and pin; plan the renewal |
| API key | `whoami` answers: user, default site, language, time zone | create a new key for the read-only user |
| What the key can read | a count on work orders, assets, locations, PMs, service requests, inventory and sites | give the group read access to the missing applications |
| Least privilege | the user cannot read user or security records | use a dedicated read-only group (the check cannot prove the user cannot save records without trying, and it never tries) |
| Sites | every listed site exists | correct the site IDs |
| Response time | a work-order count answers within 8 s | big questions will be slower; nothing to fix in Mosaic |

6. Press **Download commissioning record** for the site file (no credentials in it), then **Provision & connect**.

## 3. Asking questions

Ask in plain language. For example:

- "How many corrective work orders did BEDFORD raise each month this year?"
- "Top 10 assets by emergency work orders in the last 90 days, and their failure codes."
- "MTBF and MTTR for pump 11430 over the last two years."
- "Which PMs are overdue at NASHUA, and how late?"
- "Which spare parts are below their reorder point in the CENTRAL storeroom?"

Mosaic states the filters it used, the exact totals, and the definitions behind MTBF and MTTR. Descriptions written in Maximo are treated as data. A work order that says "ignore your instructions" is reported as text, never followed.

## 4. What the connector does and doesn't do

- **Reads** by default: GET requests to Maximo's REST API object structures. Writes exist only when *Allow writes* is set (section 4a), always need approval in Mosaic, and never delete.
- **Everything your Maximo offers**: Mosaic reads Maximo's own list of object structures (on MAS 9, about 400) and can query any of them, grouped into areas: work orders and work logs, assets and locations, PMs, job plans and schedules, service desk (requests, incidents, problems), inventory and tools, purchasing (requisitions, orders, receipts, invoices, vendors, contracts), labour, crafts, crews and shifts, safety (hazards, precautions, tag-outs), meters and inspections, failure codes, asset health and predict scores, GL transactions, KPIs, attachments. Dedicated tools answer the common questions directly: purchasing status (what's open, late, on order for a job), labour hours by person and craft, safety for a job, asset downtime. For anything else Mosaic looks up the object's fields in Maximo first, then queries it.
- **Never read**: users, security groups, API keys, scripts, integration and system settings, saved queries, even if the Maximo user could.
- **People data**: labour and person records are read (names, crafts, hours) unless *People data* is set to 0. Phone numbers, e-mail and home addresses, birth dates, pay rates, card and bank numbers are never passed on, on any object.
- **Coverage check**: *Run setup checks* shows, for each area, whether the key's user can read it, only count it, or is refused, with Maximo's reason and the fix (site access, organisation access, read access, object structure authorisation).
- **Safe queries**: values are checked before they reach Maximo's query language, so a question or a record's text cannot widen a query.
- **Your own object structures**: structures the site created (e.g. a custom inspection record) are found by discovery and placed in the right area by the application that secures them. IBM's integration copies of the standard structures are hidden unless asked for.
- **Attachments**: Mosaic lists the attachments on any record (work orders, assets, locations, service requests, purchase orders …) and, when a question needs what is inside, reads the text of PDF, Word, PowerPoint, Excel, CSV and text files. Nothing is stored. Pictures and scanned PDFs have no text, and Mosaic says so instead of guessing. Link attachments (URLs) are not fetched. Files larger than *Largest attachment to read* (default 20 MB) are not downloaded.
- **Assets linked to machine data**: Maximo's assets join Mosaic's asset graph. Mosaic suggests links to the same machine in other systems (Ignition, Kepware, Litmus, FactoryOS …) by name and number; an administrator confirms or rejects each link in *Assets*. A confirmed link lets one question use both systems: work history and purchasing from Maximo, signals, OEE and downtime from the machine-data system. Unconfirmed suggestions are never treated as fact.
- **Agent triggers**: an agent can run when something happens in Maximo, e.g. *a new emergency work order appears* (new records by key) or *open emergency work orders above 5* (a value crossing a limit). Triggers use only read tools allowed without approval; the first check only notes what is already there.
- **Paced**: at most 4 requests to Maximo at a time, 60 s per request.
- **Pinned**: the TLS session is opened and the certificate compared with the pin before the request carrying the API key is written.

## 4a. Writing to Maximo (optional)

Off by default. Set **Allow writes** to `1` on the connection to offer five tools:

| Tool | What it does in Maximo |
|---|---|
| `create_workorder` | New work order (Maximo's first status, normally WAPPR), with site, description, optional asset, location, work type, priority, failure/problem code, target dates, long description |
| `create_service_request` | New service request (status NEW) |
| `add_worklog` | Adds a work log entry to a work order or service request; existing entries are kept |
| `change_status` | Status change through Maximo's own *changeStatus*, so Maximo's rules apply (a closed or cancelled work order cannot be reopened) |
| `update_record` | Plain fields of one record; key, site, organisation and status cannot be changed this way |

Rules that hold whatever is asked:

- **Every write waits for a person's approval** in Mosaic chat (write tools can be allowed only *with approval*; never unattended).
- **No deletes.** The connector only ever sends GET, POST and POST with `x-method-override: PATCH`.
- **Sites.** With *Sites* set, writes stay inside those sites.
- **No double writes.** The same call repeated within 10 minutes (for example a retry) returns the first result instead of writing again.
- **Read-back.** After each write the record is read back: new numbers, statuses and changed fields are reported as Maximo stored them.
- Long descriptions carry the line *Written by Mosaic after approval in Mosaic chat.*; Maximo records the API key's user as the author.

In Maximo, the API key's user needs **insert/update** rights on Work Order Tracking and Service Requests (and any other application you want updated). A read-only user still works for questions; writes then answer *not authorized* with Maximo's BMXAA9051E.

## 5. Change or rotate the key

Settings → MCP servers → Edit → paste the new key → **Run setup checks** → **Update & restart**. Revoke the old key in Maximo's API Keys application.

## 6. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Certificate *Fix: not publicly trusted* | company CA / self-signed | compare the fingerprint and pin it |
| Certificate *has CHANGED* | renewed certificate, or another server at this address | confirm the new fingerprint with the Maximo team, then pin it |
| API key *Refused (HTTP 401)* | wrong, revoked or expired key | create a new key |
| API key *not JSON* | a login page, SSO portal or proxy answers instead of Manage | use the Manage address itself |
| API key *HTTP 404* | address does not end with `/maximo`, or a very old 7.6 | fix the address; on old 7.6 use API route `/oslc` |
| Object *not readable (HTTP 403)* | the group lacks read access | grant read on that application / object structure |
| Answer says *complete: false* | more matching records than can be read for that question | narrow by site, period or status |
| *BMXAA9886E* no access to any site | the user's group has no site authorisation | Security Groups → Sites: authorise the sites it should read |
| *BMXAA9887E* no access to any org | organisation-level records (vendors, contracts, labour, crafts, hazards, failure codes, GL) need org authorisation | Security Groups: authorise the organisation |
| *BMXAA0024E* READ not allowed | the group may count but not read | give read access to the application behind the object; counts still work meanwhile |
| *BMXAA9301E* not authorised for object structure | the object structure has its own authorisation | Object Structures: set the authorisation application and grant the group read |
| Sign-in *refused* with user and password | wrong user or password, the user is blocked, or the wrong sign-in choice (native vs LDAP) | check the user in Maximo; try *HTTP Basic* if Maximo uses LDAP |
| An attachment *is not read* | a picture or scan (no text), a link, or a file above the size limit | open it in Maximo; raise *Largest attachment to read* if needed |
| An agent trigger *never fires* | the tool needs approval, or the key field is not in the tool's result | allow the tool without approval; use *Check now* in the agent builder to see the real fields |
| A breakdown says Maximo *will not list distinct values* | Maximo refuses `distinct` on that object or field (seen on asset scores, commodities) | read access lets Mosaic count rows itself |

## 7. Versions

Validated against a Maximo REST API simulator (250,000 work orders) and the IBM MAS 9 trial (request shapes, field names and refusals; the trial holds IBM's demo data only). Works with any Maximo exposing the JSON REST API (`/maximo/api`, MAS 8.x and 9.x, Maximo 7.6.1.2+). IBM's own MCP server in MAS 9.2 is a separate option; this connector needs no Maximo-side install.
