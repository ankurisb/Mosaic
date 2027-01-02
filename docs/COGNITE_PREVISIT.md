# Cognite Data Fusion: pre-visit pack

Send this to the site's CDF project administrator about a week before the visit.

## Please prepare
1. **Cluster and project** (`https://<cluster>.cognitedata.com`, project name).
2. **An Entra app for Mosaic** with a client secret (typed in on the day by its holder, never emailed), and its tenant ID
   and client ID.
3. **A CDF group** for that app with READ only: assets and time series (classic) or data model instances and data
   models (Core Data Model) required; events, files, relationships, data sets recommended; `projectsAcl:LIST` and
   `groupsAcl:LIST` so the checks can list capabilities.
4. **Network**: HTTPS (443) to `<cluster>.cognitedata.com` and `login.microsoftonline.com`; proxy address if any.
5. **The plant's time zone**, and which areas matter first.
