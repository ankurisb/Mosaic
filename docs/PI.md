# Connect AVEVA PI System

For the site's PI administrator and the Mosaic administrator. Allow about 30 minutes: 15 on the PI side, 15 in Mosaic.

Mosaic connects to an **AVEVA PI System** (formerly OSIsoft PI) through **PI Web API**, PI's standard REST interface,
with Mosaic's own PI connector. Mosaic runs the connector for you as a locked-down container, and everything is set up
from a form in Mosaic. **Nothing is installed on the PI servers**: you need PI Web API (most PI sites already run it for
PI Vision) and a read-only service account.

It is **read-only by construction**: the connector only sends GET requests, and PI Web API needs POST, PUT, PATCH or
DELETE to change anything.

```
Mosaic ── MCP (private network, token Mosaic generates) ──▶ PI connector (container Mosaic runs)
                                                               │  HTTPS, certificate pinned
                                                               │  sign-in: Basic (service account), bearer, or OIDC
                                                               └──────────▶ PI Web API …/piwebapi
                                                                              ├── PI Data Archive (tags, history)
                                                                              └── AF server (assets, event frames)
```

> **Status: beta.** The connector is built and tested against the PI Web API specification (2018 SP1 and later) and a
> simulator of it: every value, summary and event-frame total is checked against known answers, along with paging,
> bad-quality data, wrong credentials, Windows-only servers and certificate changes. The first live PI System it
> connects to confirms it; the setup checks below are designed to surface any difference on day one.

Send the site the [PI pre-visit pack](PI_PREVISIT.md) ahead of the visit.

## 1. What Mosaic can answer

| Kind of question | How Mosaic answers it |
|---|---|
| "What is P-204's flow now?", "Which compressors are running?" | Current values, with units, timestamp, quality and age. A stale value says how old it is. |
| "Average steam flow on Boiler 1 last week", "daily maximum drum pressure this month" | PI-computed summaries: time-weighted averages, minimum, maximum, totals, standard deviation, range, percent good, per hour, day or week. These are PI's own numbers, not an average of a sample. |
| "Show the drum level for the last two days", "trend P-204 flow since Monday" | Recorded history (every archived value, paged) or interpolated / plot values for charts. |
| "Is the STR-204 differential pressure sensor working?" | Flat lines, gaps and bad-quality periods show up in summaries (zero range, low percent good) and in history. |
| "What equipment is in the Water Treatment area?", "every pump and its attributes" | The AF asset hierarchy: elements, templates, attributes and the PI point behind each. |
| "How much downtime did the pumps have in November, by reason?" | AF event frames: counts and hours per element, template or an attribute such as Reason; frames still open count to now. |
| "Which tags belong to Boiler 2?", "find the feed pump flow tag" | Point search by name pattern and descriptor. |

**Quality is never hidden.** A value PI marks bad (I/O Timeout, Shutdown, Comm Fail, Bad Input, Calc Failed …) comes back
as that state, not as a number. It is excluded from averages, and summaries report percent good so a figure covering
only part of the period says so.

**Nothing is silently cut.** A history read that reaches its limit says it is partial and why, and Mosaic switches to a
summary or a shorter range.

## 2. On the PI side (PI administrator)

### 2.1 Service account

Create a dedicated domain account, for example `PLANT\svc-mosaic-pi`. Never use `piadmin` or an administrator.

- **PI Data Archive**: map the account (PI System Management Tools → Security → Mappings & Trusts → Mappings) to a PI
  identity that has **Read** (and no Write) on the points Mosaic should see. Often the existing `PI Users` or a new
  `PI Mosaic Readers` identity. Give it read access to the point security and data security of those points.
- **AF**: in PI System Explorer, give the same account **Read** on the AF database (Database → Security) and on its
  elements and event frames. No Write, no Admin.

### 2.2 PI Web API sign-in

The connector signs in with **Basic** (user and password, always over HTTPS), a **bearer token**, or **OIDC client
credentials** (AVEVA Identity or the site's identity provider, with the token renewed automatically).

Many PI Web API servers are set to Windows sign-in (Kerberos) only. To add Basic for the service account:

1. Open PI System Explorer connected to the PI Web API configuration database (or run the PI Web API Admin utility).
2. Go to **Configuration** → **System Configuration** and edit **AuthenticationMethods**: add `Basic` and keep `Kerberos`
   for everyone else.
3. Restart the PI Web API service.

HTTPS stays mandatory, so the password is only sent encrypted. The setup checks recognise a Windows-only server and say
exactly this.

### 2.3 Network and certificate

- Allow HTTPS (usually port 443) from the Mosaic server to the PI Web API server.
- PI Web API installs with a **self-signed certificate** by default. Mosaic pins it: you compare its SHA-256 fingerprint
  once, and Mosaic refuses to send credentials if it ever changes. A company-CA or public certificate works too.
- Note the PI Web API address, for example `https://pisrv01.plant.local/piwebapi`. Opened in a browser on the PI network,
  it answers with a list of links.

## 3. In Mosaic

**Settings → Data sources → Industrial connectors → AVEVA PI System → Connect** (or Browse → "PI").

| Field | What to enter |
|---|---|
| PI Web API address | `https://<server>/piwebapi` |
| Sign-in | Basic for a service account; bearer or OIDC if the site uses them |
| Service account / Password | `PLANT\svc-mosaic-pi` and its password (stored encrypted, never shown to the AI) |
| Certificate fingerprint | Press **Read certificate**, compare the fingerprint with the server, then **Use this certificate** |
| Default PI Data Archive | Only if there are several: tags given by name go there |
| Default AF database | Only if there are several, e.g. `\\AFSRV01\Gurugram Plant`; copy the path the checks list |
| Request timeout | Leave blank (60 s) unless PI is slow |

Then press **Run setup checks**:

| Check | Passes when | Usual fix when it does not |
|---|---|---|
| PI Web API address | https, ends with /piwebapi | Copy the address from a browser on the PI network |
| Certificate | Publicly trusted, or pinned | Read, compare and pin the certificate |
| Sign-in | PI Web API accepts the account and names it | Wrong password; Basic not enabled (2.2); account locked |
| PI Web API version | Reported | — |
| PI Data Archives | Visible and connected; the default exists | Missing PI mapping; PI Web API cannot reach the archive |
| AF databases | Visible; the default exists | AF Read permission; path typed differently |
| What the account can read | A point, its current value and AF elements can be read | PI mapping or AF security |
| Least privilege | The account is not an administrator | Use a dedicated read-only account |
| Response time | A one-day summary answers quickly | Slow or busy server: larger questions take longer |

**Download commissioning record** saves the result (no credentials) for the site's change log. Then **Save**. Mosaic
starts the connector, reads its tools and asks you to allow them: **Allow all read tools** (every PI tool is read-only).

## 4. Tools the AI uses

| Tool | What it does |
|---|---|
| list_servers | PI Data Archives and AF databases, and the defaults |
| search_points | Points by name pattern and descriptor |
| browse_assets | One level of the AF hierarchy, with attributes, units and their PI points (and values on request) |
| find_assets | Elements anywhere in the hierarchy by name, template or category |
| list_assets | Every element, for Mosaic's asset map (links PI equipment to the same equipment in Maximo or Ignition) |
| get_current_values | Snapshot values of up to 100 tags or attributes, with quality and age |
| get_history | Recorded, interpolated or plot values of up to 20 tags, paged and never silently cut |
| get_summary | PI-computed summaries of up to 50 tags, for the period or per interval |
| search_event_frames | Event frames by period, element, template, category or name, with totals grouped as asked |

Tags can be given as a name (default Data Archive), a full path `\\PISRV01\FIC101.PV`, or an AF attribute
`\\AFSRV01\Plant\Boiler House\BLR-1|Steam Flow`. The AI never sees PI's internal ids.

## 5. Asset map

With `list_assets` allowed, **Asset Explorer → Rebuild / Sync** adds every AF element to Mosaic's asset map, with its
area as location and its template as type. Equipment with the same name or tag in other systems (Maximo, Ignition,
a FactoryOS database) is suggested as the same asset, for you to confirm. Chat then answers across systems, for
example PI's pump flow next to Maximo's open work orders on that pump.

## 6. Limits

| Limit | Value | Why |
|---|---|---|
| Recorded values per tag per call | 50,000 by default, up to 200,000 | Larger ranges are answered with summaries |
| Values per PI Web API request | 10,000 | Stays well under PI Web API's default cap (150,000) |
| Tags per call | 100 current, 20 history, 50 summary | Keeps each answer readable and PI unloaded |
| Parallel requests to PI | 4 | PI Web API and the archive answer bursts with timeouts |
| Event frames counted per search | 5,000 | Totals say when they cover only the first 5,000 |

Mosaic's own limits (queries at once per source, timeouts) are in **Settings → Data sources → Limits**.

## 7. Changes, rotation and updates

- **Password change**: Edit the connection, type the new password (other fields can stay blank), Run setup checks, Save.
- **Certificate renewal**: after PI Web API's certificate is renewed, Mosaic refuses to send credentials until you read,
  compare and confirm the new fingerprint (Edit → Read certificate).
- **Mosaic upgrade**: the connector follows Mosaic's version. After an upgrade, Edit → **Update & restart**.

## 8. Troubleshooting

| You see | Meaning | What to do |
|---|---|---|
| "refused the sign-in … Basic" | Wrong password, or Basic not enabled | Check the account; add Basic to AuthenticationMethods (2.2) |
| "only offers Windows sign-in (Negotiate)" | Kerberos-only PI Web API | Add Basic (2.2) |
| "certificate has CHANGED … credentials were not sent" | The server presents a different certificate | Confirm a deliberate renewal; otherwise investigate |
| "could not reach the PI Data Archive" | PI Web API is up but the archive is not | Check the Data Archive service and the network between the servers |
| "may not read this" (403) | PI or AF security | Add Read for the account's mapping / AF identity |
| "Several AF databases" / "Several PI Data Archives" | No default set | Set the default in the connection, or name the path in the question |
| "too many values in one call" | PI Web API's item cap | Mosaic retries smaller; use a summary or a shorter range |
| Empty history for a tag that exists | No archived values in that range, or the tag is newer | Check the tag in PI Vision or PI DataLink |

## 9. Versions

PI Web API 2018 SP1 and later (2019, 2021, 2023), with PI Data Archive and AF Server 2018 and later. Kerberos and NTLM
sign-in are not used by the connector; Basic over HTTPS, bearer tokens and OIDC client credentials are.
