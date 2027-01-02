# Connect Rockwell FactoryTalk DataMosaix

FactoryTalk DataMosaix is Rockwell Automation's industrial DataOps platform. It uses Cognite Data Fusion (CDF) as its
foundation: data from FactoryTalk, PI, OPC UA and database extractors lands in a CDF project on a Cognite cluster, and
users and credentials are managed in FactoryTalk Hub and the DataMosaix Management Console.

Mosaic reads DataMosaix through the Cognite API with its own connector (shared with the Cognite Data Fusion card):
- **Read-only by default.** Changes are possible only for the operations an administrator lists, each still approved in Mosaic.
- **Every documented endpoint.** Requests are checked against Cognite's published OpenAPI specification (480 operations), and each is classified read or write from the permission Cognite documents for it.

This connector is **beta**. It was built from Cognite's specification and tested against a simulator (including DataMosaix's
FactoryTalk Hub sign-in) and Cognite's public projects. It will be confirmed on a DataMosaix project at the first site.

Settings → Data sources → Industrial connectors → **Rockwell FactoryTalk DataMosaix** → Connect. Send the
[pre-visit pack](/docs/datamosaix-previsit) first. The connector itself is described in [Cognite Data Fusion](/docs/cognite).

## 1. On the DataMosaix side (project administrator)

1. **Credentials for Mosaic.** FactoryTalk Hub → DataMosaix tile → Management Console → **Extractor Info** (or the
   applications page your version shows) → **Add** → a name such as `mosaic-reader` → **Save and Create Credentials**.
   Copy the **client ID** and **client secret**; the secret is shown once.
2. **Read-only access.** Give the credentials' group READ on:
   - assets, time series (or, for data-model projects, data model instances and data models) — **required**;
   - events, files, relationships, data sets — recommended.

   Scope the group to the data sets Mosaic may answer about, if not all.
3. **Cluster and project.** Note the cluster (chosen when the project was created, e.g. `westeurope-1`,
   `az-eastus-1`, `aw-was-gp-001`, `az-pnq-gp-001`) and the project name.

Mosaic signs in at FactoryTalk Hub's sign-in service (`https://datamosaix-prod.us.auth0.com/oauth/token`,
audience `https://cognitedata.com`) — the same one DataMosaix extractors use — and renews its token itself.

## 2. Network

The Mosaic server needs HTTPS (port 443) to `<cluster>.cognitedata.com` and `datamosaix-prod.us.auth0.com`. Behind a
proxy, fill in *HTTPS proxy*. If the proxy inspects TLS, paste its CA certificate under Advanced settings.

## 3. In Mosaic

1. Connect → cluster, project, client ID and secret.
2. **Run setup checks**:

| Check | What it confirms |
|---|---|
| Cognite address | the cluster address and a valid project name |
| Certificate | publicly trusted (or the proxy's CA / a pin) |
| Sign-in | a token from FactoryTalk Hub; a wrong secret or audience is named |
| Project access | the cluster accepts the token and the credentials belong to this project |
| How the project is organised | classic (assets, time series, events, files) or data model, with counts |
| What the client may read | each capability; missing ones named, with data-set scoping shown |
| Live data | the newest data point of a real time series |
| Least privilege | any write capabilities flagged |
| Response time | one day of hourly averages |

3. **Save**. Tools start **not allowed**: allow the read tools in *Tool access*. `call_api_write` stays blocked unless
   you list write operations (Advanced settings).
4. Set the **plant time zone** (Advanced settings) so daily and monthly figures follow the plant's days.
5. Download the commissioning record (no secrets).

## 4. What Mosaic can answer

| Question | From |
|---|---|
| "What is Line 1 filler speed now?" | latest data points with status and age |
| "Average and peak main-incomer kW per day in December (plant time)?" | Cognite's time-weighted daily aggregates |
| "Why was Line 1 down on 12 December, and for how long?" | downtime events (FactoryTalk Metrics) with subtype and duration |
| "Which compressor stopped reporting?" | latest data points and communication-loss alarms |
| "Which documents are attached to the filler?" | files linked to the asset |
| "Which work order covered the bearing failure?" | events, files and relationships |
| Anything else in the project | data-model views (`query_instances`) or any documented read endpoint (`call_api`) |

## 5. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Sign-in refused (401/403) | Wrong client ID/secret — re-create the credentials in the Management Console. "Service not found" means the audience is wrong (use https://cognitedata.com). |
| "no access to project" | The project name is wrong, or the credentials belong to another project. |
| Missing capability (403) | Add READ for that capability to the credentials' group. |
| Certificate not trusted | A proxy inspects TLS: paste its CA certificate. |
| Daily figures shifted by hours | Set the plant time zone. |
