# AVEVA PI: pre-visit pack

Send this to the site's PI administrator about a week before the visit. With these ready, connecting takes about
15 minutes on the day.

## What Mosaic needs

Mosaic reads the PI System through **PI Web API**, read-only. Nothing is installed on the PI servers and nothing in PI is
changed: the connector only sends GET requests.

## Please prepare

1. **PI Web API address**, e.g. `https://pisrv01.plant.local/piwebapi`. Check that it opens in a browser on the PI network
   and answers with a list of links.
2. **A dedicated read-only service account**, e.g. `PLANT\svc-mosaic-pi` (not piadmin):
   - PI Data Archive: a mapping to a PI identity with **Read only** on the points Mosaic may see.
   - AF: **Read** on the AF database, its elements and event frames.
3. **Basic sign-in enabled** on PI Web API for that account (kept over HTTPS): in PI System Explorer → PI Web API
   configuration → System Configuration → AuthenticationMethods, add `Basic` next to `Kerberos`, then restart PI Web API.
   If the site uses AVEVA Identity / OIDC instead, prepare a client ID and secret with the client-credentials grant.
4. **Firewall**: HTTPS (usually 443) from the Mosaic server to the PI Web API server.
5. **Certificate**: the SHA-256 fingerprint of PI Web API's certificate, so it can be compared on the day (PI Web API's
   default certificate is self-signed; that is fine, Mosaic pins it).
6. **Which Data Archive and AF database** hold the plant, if there are several.

## On the day

1. Mosaic → Settings → Data sources → Industrial connectors → AVEVA PI System → Connect.
2. Enter the address and account, read and compare the certificate, Run setup checks, Save.
3. Allow the connector's read tools. Optionally Rebuild the asset map to link PI equipment to Maximo or other systems.
4. Ask a few questions you already know the answers to (a tag's value now, yesterday's average, last month's downtime).

## What the AI sees

Tag names, values, units and quality, AF element names, attributes and event frames: only what the account may read.
The password stays encrypted in Mosaic and inside the connector; the AI never sees it. Every call is recorded in
Mosaic's audit log.
