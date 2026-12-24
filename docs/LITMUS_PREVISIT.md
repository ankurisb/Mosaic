# Litmus Edge: pre-visit pack

Send this to the site at least a week before commissioning. It has three parts:

- A, the questionnaire: the site's IT/OT contact fills it in;
- B, the to-do list: the Litmus Edge administrator works through it;
- C, the preflight: the Mosaic administrator runs it on the Mosaic server.

When all three are green, the visit itself is the [setup wizard](/docs/litmus), about 15 minutes.

## A. Site questionnaire

| # | Question | Why we ask | Answer |
|---|---|---|---|
| 1 | How many Litmus Edge instances, and where (line, building)? | one connection per Litmus Edge | |
| 2 | Litmus Edge version on each (System → About)? | validated on 4.4.3 LTS; 3.16 LTS not validated | |
| 3 | Install type: appliance (ISO / VM / hardware) or Docker? | the appliance has its own firewall to open | |
| 4 | Address of each: DNS name and IP? | the certificate must cover the name Mosaic uses | |
| 5 | Certificate: Litmus default (self-signed) or company CA? If company CA, can you export the root CA (PEM)? | Mosaic verifies the certificate exactly | |
| 6 | Where will the Mosaic server sit, and what is its IP? Same network as Litmus Edge, or across an IT/OT firewall? | ports 443 and 8086 (and 4222) must be open from it | |
| 7 | Who on site has Litmus Edge admin rights and can be available? | credentials are created on site | |
| 8 | Which devices and machines should Mosaic analyse first? Is **Enable Data Store** ticked for them? | history exists only for those devices | |
| 9 | DataHub retention (how many days)? Is the same data also in a historian or warehouse? | long trends come from there | |
| 10 | For OEE: per machine, which tag is the part counter, run state and stop reason? | asset maps for OEE | |
| 11 | Is Litmus Edge Manager (LEM) used? | not supported yet; connect each Litmus Edge directly | |
| 12 | Is the Mosaic server air-gapped (no internet)? | the MCP image must be bundled | |

## B. Litmus Edge administrator's to-do list

Do these before the visit, or keep 20 minutes free during it. Full steps are in the [guide, section 2](/docs/litmus).

- [ ] **API client:** System → Access Control → Tokens → Add API Credentials → OAuth 2.0 Client, name `mosaic-readonly`, **Viewers group only**. Keep the ID and secret safe; the secret is shown once.
- [ ] **DataHub user:** DataHub → DB Users → `mosaic_ro`, **READ** on `tsdata` only, strong unique password.
- [ ] **Enable Data Store** on each device from question 8 (DeviceHub → device → Edit → Optional Settings).
- [ ] **Firewall (appliance only):** System → Network → Firewall, allow TCP 8086 (and 4222 if live topics are wanted) from the Mosaic server's IP.
- [ ] **Certificate:** note its SHA-256 fingerprint (from the browser's certificate viewer on Litmus Edge), and export the root CA if a company CA is used.
- [ ] Hand over credentials **only** through the site's secure channel, or type them into the Mosaic wizard yourself. Never by email or chat.

## C. Preflight from the Mosaic server

On the Mosaic server, run the command below. It needs no credentials and changes nothing. It checks name resolution, the three ports and the certificate, and prints the certificate's SHA-256 fingerprint so it can be compared with B.

```bash
bash tools/litmus-preflight.sh le-pune-01.plant.local          # or an IP
bash tools/litmus-preflight.sh 10.2.0.40 le-pune-01            # IP plus the name on the certificate
```

If Mosaic is not installed yet, copy `tools/litmus-preflight.sh` to the server on its own. It needs only `bash`, `openssl` and `timeout`.

Read the output:

| Line | Must be | If not |
|---|---|---|
| `address` | `ok` | DNS record, or use the IP plus the certificate name |
| `port 443` | `open` | firewall between the Mosaic server and Litmus Edge |
| `port 8086` | `open` | B: firewall (appliance) or site firewall; without it Mosaic has no history |
| `port 4222` | `open` or not needed | only for live topics |
| `certificate name` | `covers <name>` | pass the name on the certificate as the second argument |
| `certificate expiry` | more than 30 days | renew the certificate on Litmus Edge |
| `sha256` | equals the fingerprint from B | **stop**: find out why before connecting |

Send the output to the Mosaic administrator. It holds no secrets.
