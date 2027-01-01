# Maximo: pre-visit pack

For the Maximo administrator at the site. Each step takes minutes. Nothing is installed in Maximo. Mosaic connects
through Maximo's standard REST API with a dedicated user, and **reads** only, unless you later decide to allow writes.
Even then every write is approved by a person, and Mosaic never deletes.

The full guide is [Connect IBM Maximo](MAXIMO.md).

## 1. Information we need

| Item | Example | Where to find it |
|---|---|---|
| Maximo product and version | MAS 9.1 Manage, Maximo 7.6.1.3 | Manage → Help (?) → About |
| Manage address up to `/maximo`, reachable from the Mosaic server | `https://main.manage.example.com/maximo` | browser address bar in Manage |
| How users sign in | API keys available / native Maximo users / LDAP | your Maximo security set-up |
| Sites Mosaic may read | BEDFORD, NASHUA | Sites application |
| Certificate: public CA, company CA or self-signed, and its SHA-256 fingerprint | | browser certificate viewer on the Manage page |
| Work types used for failures (for MTBF and MTTR) | CM, EM | Work Order Tracking, Work Type field |
| Areas you want answered | work orders, assets, PMs, inventory, purchasing, labour, safety… | your choice |

## 2. Network

Allow HTTPS (TCP 443, or the port in the Manage address) **from the Mosaic server** to Manage. Nothing is needed in the
other direction.

## 3. Access for Mosaic

1. Security group `MOSAICRO`:
   - **Read** only on the applications for the areas you chose, at minimum Work Order Tracking, Assets,
     Locations, Preventive Maintenance, Service Requests and Inventory.
   - No Save, Insert, Delete, Change Status or workflow actions.
   - Sites: those listed above. Organisation: authorise it too (needed for vendors, contracts, labour, crafts,
     hazards, failure codes and GL).
   - If object structure security is on, grant Read on the matching `MXAPI…` structures.
2. User `MOSAIC_RO` in that group only. No access to Users, Security Groups, API Keys or Automation Scripts.
3. Sign-in, one of:
   - **API key** for `MOSAIC_RO` (MAS, and Maximo 7.6.1.2+): the **API Keys** application.
   - **Password** for `MOSAIC_RO` (7.6 without API keys; native Maximo or LDAP).

   Hand it to the Mosaic engineer in person or through your password manager, never by e-mail.

Not sure which applications to grant? That's fine. On the day, Mosaic's setup checks list exactly what the user can and
cannot read, and write the security-group recipe for you to apply.

## 4. Preflight from the Mosaic server (optional)

Run this on the Mosaic server. It needs no credentials and changes nothing. It shows whether Manage answers, and prints
the certificate fingerprint to compare with section 1:

```
host=main.manage.example.com; port=443
echo | openssl s_client -connect $host:$port -servername $host 2>/dev/null | openssl x509 -noout -subject -issuer -enddate -fingerprint -sha256
```

## 5. On the day

The Mosaic engineer enters the address and sign-in in Mosaic's form and runs the setup checks with you. You get the
commissioning record (checks, coverage by area and the security recipe; no credentials). About 20 minutes.
