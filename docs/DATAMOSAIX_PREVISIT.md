# Rockwell FactoryTalk DataMosaix: pre-visit pack

Send this to the site's DataMosaix project administrator about a week before the visit. With these ready, connecting
takes about 15 minutes.

## Please prepare
1. **Cluster and project** of the DataMosaix project (shown in FactoryTalk Hub / the Management Console).
2. **Credentials for Mosaic**: Management Console → Extractor Info (or applications) → Add → "Save and Create
   Credentials". The client ID and secret are typed in on the day by the person who holds them, never emailed.
3. **Read-only capabilities** for those credentials: assets and time series (or data model instances and data models)
   required; events, files, relationships and data sets recommended. Scope them to the data sets Mosaic should see.
4. **Network**: HTTPS (443) from the Mosaic server to `<cluster>.cognitedata.com` and `datamosaix-prod.us.auth0.com`;
   the proxy address if there is one (and its CA certificate if it inspects TLS).
5. **The plant's time zone**, and which lines or areas matter first.

## On the day
1. Settings → Data sources → Industrial connectors → Rockwell FactoryTalk DataMosaix → Connect.
2. Cluster, project, client ID and secret; run the setup checks; fix anything marked Fix.
3. Save, allow the read tools, set the plant time zone, download the commissioning record.
4. Ask three questions you know the answers to (a current value, yesterday's average, last week's downtime) and compare.
