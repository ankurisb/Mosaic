# Siemens Insights Hub: pre-visit pack

Send this to the site's Insights Hub tenant administrator about a week before the visit. With these ready, connecting
takes about 15 minutes on the day.

## What Mosaic needs

Mosaic reads Insights Hub through its documented APIs. It is read-only: nothing is installed in Insights Hub, and
nothing there is changed unless the site later allows specific operations.

## Please prepare

1. **Where your Insights Hub runs:**
   - **Public cloud:** the region (eu1, eu2, us1 or cn1) and the tenant name (the first part of your Insights Hub
     address).
   - **Virtual or local private cloud:** the API gateway address, the token address, and the company CA certificate
     (PEM) if the gateway uses one.
2. **A technical user** with read roles only (Settings → Technical users), e.g. `mosaic-reader`. Its client ID and
   secret are entered on the day by the person who holds them; they are never emailed to Mosaic. Read roles needed:
   - **Asset Management and IoT Time Series** (required);
   - IoT TS Aggregates, Event Management, Agent Management, Case Management, IoT File (recommended).
3. **Asset access:** if assets are shared per user, give the technical user access to the assets Mosaic may answer
   about.
4. **Network:** HTTPS (port 443) from the Mosaic server to the API gateway and token address. If the plant uses a
   proxy, have its address ready (and a login, if it needs one).
5. **Which plants and lines matter first**, so the asset map and the first questions focus on them.

## On the day

1. Settings → Data sources → Industrial connectors → Siemens Insights Hub → Connect.
2. Fill in the region and tenant (or the private-cloud addresses), then the client ID and secret.
3. Run the setup checks. Apply any recommended settings, then fix anything marked Fix.
4. Save, allow the read tools, and download the commissioning record.
5. Ask three questions you already know the answers to (a current value, yesterday's average, last week's alarms), and
   compare the answers.

## What the AI sees

- Asset names, paths, types, units and values, events, gateway status, cases and file names.
- Never the client secret: it stays encrypted in Mosaic and inside the connector container.
- User management and the token services are blocked by default.
