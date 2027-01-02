# Connect Cognite Data Fusion

Cognite Data Fusion (CDF) is Cognite's industrial DataOps platform, and the foundation of Rockwell FactoryTalk
DataMosaix (see [DataMosaix](/docs/datamosaix)). Mosaic's connector reads a CDF project through the Cognite API:

- **Both ways of organising a project.** Classic (asset-centric: assets, time series, events, files, relationships) and
  the Cognite Core Data Model (assets and time series as data-model nodes). The connector detects which one the project
  uses; *Project organisation* under Advanced settings forces one.
- **Read-only by default.** Every request is checked against Cognite's published OpenAPI specification (480
  operations). Each operation is read or write according to the permission Cognite documents for it — so POST list,
  filter, search and aggregate calls are reads, and create, update, delete and data-point inserts are writes.
  Writes only run for operations an administrator lists, each still approved in Mosaic.
- **Values you can trust.** Data point status codes (Good / Uncertain / Bad) on every value; Bad values never averaged;
  Cognite's own time-weighted aggregates, in the plant's time zone; reads past Cognite's limits (100,000 raw / 10,000
  aggregated points per request, 1,000 items per list) paged, with `complete: false` and the reason when a read stops.

This connector is **beta**: built from Cognite's specification, tested against a simulator; to be confirmed on Cognite's
public Open Industrial Data projects and a customer project.

## 1. On the Cognite side

1. **An app for Mosaic** in Microsoft Entra ID (the project's identity provider): register it, create a client secret.
2. **A CDF group** (Access management) linked to the app, with READ on:
   - classic projects: `assetsAcl`, `timeSeriesAcl` (required); `eventsAcl`, `filesAcl`, `relationshipsAcl`, `datasetsAcl`;
   - data-model projects: `dataModelInstancesAcl`, `dataModelsAcl` (required);
   - `projectsAcl:LIST` and `groupsAcl:LIST` let the setup checks list the capabilities.
3. Note the **cluster** (`https://<cluster>.cognitedata.com`), **project**, **tenant ID**, **client ID** and secret.

Another OIDC provider works too (*Sign-in: Other OIDC provider*: token address, scopes or audience).

## 2. In Mosaic

Settings → Data sources → Industrial connectors → **Cognite Data Fusion** → Connect → cluster, project, tenant ID,
client ID, secret → **Run setup checks** (the same checks as for DataMosaix: address, certificate, sign-in with Entra
errors explained, project access, organisation, capabilities, live data, least privilege, response time) → Save → allow
the read tools → set the plant time zone.

## 3. Tools the AI uses

| Tool | Does |
|---|---|
| `connection_info` | cluster, project, organisation, capabilities, counts |
| `search_assets` / `browse_assets` / `get_asset` / `list_assets` | assets by text, tree, details with linked time series; the asset map |
| `search_timeseries` / `get_timeseries` | time series by text, asset subtree, unit, metadata |
| `get_current_values` | latest points of up to 100 series (or all of an asset), with status and age |
| `get_datapoints` | raw points, paged, with stats |
| `get_aggregates` | time-weighted average, min, max, count, sum, good/bad counts per interval, in a time zone |
| `search_events` | events by asset subtree, type, subtype, window, text; counts and total duration |
| `list_files` / `get_relationships` | documents linked to assets; relationships of any resource |
| `list_data_models` / `query_instances` | any data-model view, with filters |
| `list_endpoints` / `call_api` | every documented read endpoint (sequences, raw, 3D, documents, workflows …) |
| `call_api_write` | listed write operations only (none by default) |

## 4. Limits (configurable under Advanced settings)

| Limit | Default | Cognite's limit |
|---|---|---|
| Raw points per request | 10,000 | 100,000 |
| Aggregates per request | 10,000 | 10,000 |
| Raw points in one read | 20,000 asked / 100,000 cap | — |
| Items per list call | 1,000 | 1,000 |
| Time series per current-values call | 100 | 100 |
| Events in one search | 10,000 | — |
| Parallel requests / retries | 4 / 4 (Retry-After honoured; writes never retried after a network error) | project rate limits |

## 5. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| AADSTS7000215 | wrong client secret (copy the value, not its ID) |
| AADSTS700016 | client ID unknown in that tenant |
| AADSTS90002 | wrong tenant ID |
| 401 from the cluster | the project does not trust this tenant, or the cluster is wrong |
| 403 on a tool | the group lacks that capability, or is scoped to other data sets/spaces |
| Figures shifted by hours | set the plant time zone |
