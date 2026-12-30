# Maximo: pre-visit pack

For the Maximo administrator at the site. Each step takes minutes. Mosaic only **reads** Maximo: it never creates, changes or deletes records.

## 1. Information we need

| Item | Example | Where to find it |
|---|---|---|
| Maximo product and version | MAS 9.0 Manage, Maximo 7.6.1.3 | Manage → Help (?) → About |
| Manage address up to `/maximo`, reachable from the Mosaic server | `https://main.manage.example.com/maximo` | browser address bar in Manage |
| Sites Mosaic may read | BEDFORD, NASHUA | Sites application |
| Certificate: public CA, company CA or self-signed, and its SHA-256 fingerprint | | browser certificate viewer on the Manage page |
| Work types used for failures (for MTBF/MTTR) | CM, EM | Work Order Tracking, Work Type field |

## 2. Network

Allow HTTPS (TCP 443, or the port in the Manage address) **from the Mosaic server** to Manage. Nothing is needed the other way.

## 3. Read-only access

1. Security group `MOSAICRO`: **Read** only on Work Order Tracking, Assets, Locations, Preventive Maintenance, Service Requests, Inventory (plus Job Plans, Failure Codes, Meters if wanted). No Save, Insert, Delete, Change Status or workflow actions. Sites: those listed above. If object structure security is on, grant Read on `MXAPIWODETAIL`, `MXAPIASSET`, `MXAPIOPERLOC`, `MXAPIPM`, `MXAPISR`, `MXAPIINVENTORY`, `MXAPISITE`.
2. User `MOSAIC_RO` in that group only. No access to Users, Security Groups or API Keys.
3. API key for `MOSAIC_RO` in the **API Keys** application. Hand it to the Mosaic engineer in person or through your password manager, never by email.

## 4. Preflight from the Mosaic server (optional)

Run this on the Mosaic server. It needs no credentials and changes nothing. It shows whether Manage answers and prints the certificate fingerprint to compare with step 1:

```
host=main.manage.example.com; port=443
echo | openssl s_client -connect $host:$port -servername $host 2>/dev/null | openssl x509 -noout -subject -issuer -enddate -fingerprint -sha256
```

## 5. On the day

The Mosaic engineer enters the address and key in Mosaic, runs the setup checks with you, and gives you the commissioning record. About 20 minutes.
