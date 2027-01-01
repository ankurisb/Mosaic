# Connect Microsoft Fabric

Mosaic reads a Fabric **lakehouse** or **warehouse** through its SQL analytics endpoint, signed in as a Microsoft Entra **service principal** (an app login). It only reads: the app gets the **Viewer** role on the workspaces you choose, and Mosaic's own guard blocks anything but queries. The same steps work for **Azure SQL Database** and **Azure Synapse** (dedicated SQL pool).

You need: a Fabric admin (for one tenant setting, often already on) and someone who can register apps in Entra and manage the workspace's access. About 10 minutes.

## 1. Register an app in Entra

1. Entra admin center → **App registrations** → **New registration**.
2. Name it, e.g. `Mosaic Fabric reader`. Supported account types: **this organisation only**. No redirect URI.
3. From the app's **Overview**, note the **Application (client) ID** and **Directory (tenant) ID**.
4. Leave the client secret for step 5, so it can go straight into Mosaic (its value is shown only once).

## 2. Allow service principals to use Fabric

Fabric admin portal → **Tenant settings** → **Developer settings** → **Service principals can call Fabric public APIs**: **Enabled**.

- If it is already enabled for the whole organisation, nothing to change.
- To limit it, create an Entra **security group** containing only this app (e.g. `Mosaic Fabric service principals`) and apply the setting to **specific security groups**. Check no other app relies on the organisation-wide setting first.
- *Service principals can create workspaces, connections, and deployment pipelines* is **not** needed; leave it off.

## 3. Give the app Viewer access

For each workspace Mosaic should read: workspace → **Manage access** → **Add people or groups** → the app → **Viewer** → **Add**.

Viewer can read every lakehouse and warehouse in that workspace through SQL, and cannot change anything. Do not add the app to workspaces Mosaic should not see (for example one that holds credentials or staging data).

## 4. Find the SQL connection string

Open the lakehouse (or warehouse) → **Settings** → **SQL analytics endpoint** → **SQL connection string**. It looks like:

```
<26 characters>-<26 characters>.datawarehouse.fabric.microsoft.com
```

The first part identifies your tenant and the second the **workspace**, so every lakehouse in a workspace shares the same host; the **database name** is the lakehouse or warehouse name (e.g. `lh_gold`). One Mosaic connection = one lakehouse or warehouse.

The Mosaic server must reach that host on **TCP 1433**, and `login.microsoftonline.com` / `api.fabric.microsoft.com` on **443**.

## 5. Create the secret and connect

1. Entra → the app → **Certificates & secrets** → **New client secret** (e.g. 180 days) → **Add**. Copy the **Value** (not the Secret ID).
2. Mosaic → **Settings → Data sources → Browse → Microsoft Fabric / Synapse**. The form opens with **Microsoft Entra service principal** sign-in and **read-only** on.
3. Fill in: Host (the connection string), Port 1433, Database name (the lakehouse/warehouse), Client ID, Client secret, Tenant ID, and a description of what the lakehouse holds (it helps Mosaic route questions).
4. Click **Run setup checks**, fix anything marked **Fix**, then **Save**.

## 6. Teach Mosaic what the lakehouse holds

A connection alone lets Mosaic query the lakehouse when a question names it. To have questions like *"how much downtime did P-204 have?"* go there without naming it, do three things once:

1. **Describe.** Settings → Data sources → Databases → the connection → **Describe** → **Analyze with AI**. Mosaic samples the tables (dimension tables such as `dim_asset` first) and proposes a meaning, role and unit for each column. Review the proposals and **Save**; correct anything wrong, such as a unit.
2. **Rebuild the asset map.** **Asset Explorer** (in the left menu) → **Rebuild / Sync**. Identifier columns (for example the asset code in `dim_asset`) become assets Mosaic can find by name, and links to the same equipment in other systems (Maximo, Ignition) show up as suggestions to confirm.
3. **Write a description** on the connection, in a sentence or two: the plant or customer, the main assets and what the tables cover, and anything to leave out. Example: *"FactoryOS gold layer for the CES demo plant: P-204 feed pump and STR-204 strainer, downtime, OEE by day/hour/shift, telemetry, and checksheets (strainer cleaning, job permits). Tables or rows flagged as test (cs_zz_test_*, qa_is_test) are not real."*

Run Describe again after the lakehouse gains tables; Mosaic flags schema changes on its own.

## Find it later

**Settings → Data sources → Industrial connectors → Microsoft Fabric** lists every Fabric, Synapse and Azure SQL connection signed in with Entra. Click the card to see the SQL endpoint, lakehouse, workspace, client and tenant IDs (the secret stays hidden), read-only state and description; **Run setup checks** runs the checks below on the saved connection, and **Edit settings** opens its form.

## What the setup checks tell you

| Check | Passes when | Common causes when it fails |
|---|---|---|
| Address | Host is a Fabric (or Azure SQL / Synapse) SQL endpoint | Pasted the web address (app.fabric.microsoft.com) instead of the SQL connection string |
| Network | The host resolves and port 1433 answers | Outbound firewall or proxy blocks 1433 |
| Sign-in (Entra) | Entra issues a token for the app | Wrong or expired secret (AADSTS7000215 / 7000222), wrong tenant (AADSTS90002), app not in tenant (AADSTS700016), Conditional Access (AADSTS53003) |
| Lakehouse / warehouse access | Fabric accepts the app for that item | App not added to the workspace, tenant setting off, wrong item name (case does not matter), a mistyped workspace part of the connection string (the connection is closed before sign-in), capacity paused or trial ended |
| Tables | Tables are visible | 0 tables: the SQL endpoint has not synced new Delta tables yet (open the SQL analytics endpoint once), or the item is empty |
| Read-only access | The app has no write permissions | The app has Contributor, Member or Admin: change it to Viewer |
| Workspaces | The app sees only the workspaces you intended | Access granted more widely than needed |
| Response time | A count on a table answers in under 15 s | Capacity is small, busy or throttled |

**Download check record** saves the result as a markdown file (no credentials) for your change log.

## Operating notes

- **Secret expiry.** Entra secrets expire. Put the expiry date in your calendar; when it is close, create a new secret, paste it into the connection (other fields can stay blank) and run the checks again. An expired secret shows as **AADSTS7000222** in the checks and in chat.
- **Time zones in the data.** Check what time zone the pipeline writes. Columns named for one zone can hold another (in one lakehouse, `*_ist` columns held Pacific time), and Mosaic reports what the value and its label say.
- **Paused capacity / ended trial.** Queries fail with a capacity message; Mosaic says so instead of returning empty results. Resume the capacity or move the workspace to an active one.
- **Throttling.** Trial and small capacities throttle under load (Fabric answers *too many requests*). Mosaic limits parallel queries per connection; heavy dashboards may take longer.
- **New tables not visible.** The SQL analytics endpoint syncs lakehouse Delta tables in the background, usually within a minute; right after a load, a new table may be missing for a short time.
- **Lakehouse SQL is read-only anyway.** A lakehouse SQL endpoint cannot be written through SQL; a warehouse can, which is why Viewer and Mosaic's read-only guard both matter.
- **Several lakehouses.** Add one connection per lakehouse or warehouse; give each a clear description so Mosaic picks the right one. Data from different workspaces is never combined unless you ask a question that spans both.
- **Rotate or remove access** by deleting the app's secret or removing it from the workspace; Mosaic's next query will say access was refused.
