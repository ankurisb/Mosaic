# Industrial connectors: deployment guide

How Mosaic connects to a customer's plant-floor and industrial data platforms: where each one can run, what the
customer prepares before the visit, and what Mosaic's form does on the day. Each connector has its own setup guide and
pre-visit pack (Settings → Data sources → Industrial connectors → Guide).

## 1. Where each platform runs, and how Mosaic reaches it

| Platform | Public cloud | Customer's cloud account (VPC) | Customer's data centre / plant | How Mosaic reaches it |
|---|---|---|---|---|
| Siemens Insights Hub | Yes (Siemens-managed: eu1, eu2, us1, cn1) | Yes (virtual private cloud) | Yes (local private cloud, on OpenShift/Rancher) | HTTPS to the API gateway + token address; proxy supported |
| AVEVA PI System | AVEVA CONNECT (not covered yet) | — | Yes (PI Web API) | HTTPS to PI Web API inside the plant network |
| IBM Maximo | MAS SaaS | MAS on the customer's OpenShift | Maximo 7.6.1 / MAS on premises | HTTPS to the Manage API with an API key |
| PTC Kepware | — | — | Yes | OPC UA + Configuration API inside the plant network |
| Litmus Edge | — | — | Yes (edge device / VM) | HTTPS to Litmus Edge |
| Ignition | — | Yes | Yes | HTTPS to the gateway module or WebDev project |
| OPC UA | — | — | Yes | opc.tcp to any OPC UA server |
| Microsoft Fabric | Yes (Microsoft) | — | — | SQL analytics endpoint, signed in as an Entra app |
| Rockwell FactoryTalk DataMosaix | Yes (Rockwell SaaS on Cognite clusters) | — | — | HTTPS to `<cluster>.cognitedata.com`, signed in through FactoryTalk Hub (DataMosaix credentials) |
| Cognite Data Fusion | Yes (Cognite clusters) | Dedicated clusters | — | HTTPS to `<cluster>.cognitedata.com`, signed in as an Entra (or other OIDC) app |
| Rockwell FactoryTalk Historian | — | — | Yes | Its main edition runs on AVEVA PI, so the PI connector applies when PI Web API is installed and licensed (to be confirmed at a Rockwell site). Historian SE's own WebAPI is not supported by Rockwell for third-party software. |

**What this means for the deployment:**

- **Mosaic runs on premises by default.** For plant-floor systems (PI, Kepware, Litmus, OPC UA, Ignition) it sits on
  the same network, and nothing leaves the plant.
- **Cloud platforms need an outbound HTTPS path** from the Mosaic server (Insights Hub public cloud, MAS SaaS, Fabric).
  That is one firewall rule, or the plant's proxy: every cloud connector supports an HTTPS proxy, or goes through the
  one the Mosaic server already uses.
- **Private clouds keep everything inside.** A customer on Insights Hub local private cloud or Maximo on its own
  OpenShift can keep Mosaic and the platform both inside its own network. Private clouds usually use the company's own
  CA: paste it in the form, or pin the server certificate.
- **Air-gapped sites.** Use the plant-floor connectors. Connector images are bundled with the Mosaic install
  (`docker save` / `docker load`) and listed in `MCP_ALLOWED_IMAGES`.

## 2. What the customer prepares (before the visit)

Send the pre-visit pack a week ahead. In every case the customer provides three things.

**1. A dedicated account that can only read.** This is the single most important item. Mosaic never asks for an
administrator account.

| Platform | Account |
|---|---|
| Insights Hub | A technical user with read roles (Asset Management, IoT Time Series required; Aggregates, Events, Agents, Cases, Files recommended) |
| PI | A service account mapped to a read-only PI identity, AF Read, Basic sign-in enabled over HTTPS |
| Maximo | A user with read-only security groups and an API key (write scopes only if the site wants Mosaic to create work orders) |
| Kepware | A user in a read-only group; the Configuration API enabled |
| Litmus | An API token with read scopes |
| Fabric | An Entra app registration with Viewer on the workspace |
| DataMosaix | Credentials from the DataMosaix Management Console, in a group with READ capabilities |
| Cognite | An Entra app in a CDF group with READ capabilities |

**2. Network.** HTTPS (or opc.tcp for OPC UA) from the Mosaic server to the system, and the proxy address if the site
uses one.

**3. Certificates.** For a self-signed or company-CA certificate, either the CA certificate or the fingerprint, so it
can be compared on the day.

**Also helpful:** which plants, lines or areas matter first.

Some platforms need a switch turned on by their owner first:

- PI Web API needs Basic added to its authentication methods.
- Kepware's Configuration API is off by default.
- Some Insights Hub features (per-asset access control) are enabled by Siemens support on request.

The pre-visit packs name each of these.

## 3. What Mosaic does on the day

Every connector is set up from one form, with the same steps.

1. **Fill in the form.** Cloud platforms need only the region/tenant and the account (Insights Hub fills in its
   addresses). Plant-floor systems need their address.
2. **Confirm the certificate** when it is not publicly trusted. The credentials are then only ever sent to that
   certificate.
3. **Run setup checks.** Reachability, certificate and expiry, sign-in, what the account can read per service, the
   data model, live data, anything that would allow changes, and response time. Each item is Pass, Check or Fix, with
   what to do. When a platform's layout differs from the default (an older API version in a private cloud, a different
   address style), the checks say so and offer to apply the right setting.
4. **Save.** Mosaic runs the connector as a locked-down container (read-only filesystem, no privileges, memory limit,
   only on Mosaic's network). It starts with **every tool not allowed**.
5. **Allow the tools** the site is comfortable with. Read tools are usually allowed at once; any write tool needs
   explicit approval, per call if wanted.
6. **Download the commissioning record** (no secrets in it) for the site file.

With the preparation done, this takes about 15 minutes. Without it, the setup checks name exactly what is missing (for
example "signs in, but lacks the time-series read role"), so the customer's IT knows what to change.

## 4. After go-live

- **Limits** (rows, timeouts, parallel requests) are set per connection or globally in Settings → Data sources → Limits,
  without code changes.
- **Rotating a secret.** Edit the connection, paste the new one, save; then revoke the old one.
- **A renewed pinned certificate** stops the connector until the new one is confirmed. A pasted company CA avoids this.
- **Updates.** Connector images update with each Mosaic release (same version number). Tool changes on a connector are
  detected and held for an administrator's approval before the AI can use them.
