# Ignition connector (read-only) — signed module / WebDev project + MCP server

Connects Mosaic to Ignition **8.1, 8.3 and Edge** gateways without giving Mosaic (or anyone holding its credentials)
any way to write a tag or change the gateway.

**Installing it:** the setup guide lives inside Mosaic: **Docs → Connect Ignition** (`/docs/ignition`, source
`docs/IGNITION.md`), linked from Settings → Data sources → MCP servers. This README covers the design.

```
Mosaic ──MCP (HTTP, bearer)──▶ ignition-mcp.mjs ──HTTPS (pinned cert, API key)──▶ Ignition WebDev project "mosaic"
                                                                                    tags · read · hist   (GET only)
```

## Why not the stock options
* **Ignition's own REST API (8.3)** has no live tag values or tag history, and its read endpoints need the key's
  security level to be granted gateway read access.
* **Inductive Automation's MCP module** was an early-access preview and is retired; MCP returns with the
  *Catalyst Agent* module in Ignition 2027.
* **Community `ignition-mcp` (PyPI)** needs the API key granted gateway **read and write** plus a bridge that exposes
  `system.db.*` and project file I/O — far more than a read-only copilot should hold.

## What the WebDev project exposes (`webdev/`)
| Endpoint | Does |
|---|---|
| `tags?path=` | browse atomic tags (recursive), type, unit, history flag, live value |
| `read?paths=` | current value / quality / timestamp |
| `hist?paths=&start=&end=&mode=raw\|agg&max_points=&interval_s=&agg=` | raw history cut at `max_points` with an exact continuation; or server-side buckets |
| `hist?...&mode=scan[&max_gap_s=]` | data-quality scan inside the gateway: Bad/Uncertain periods and gaps from every sample's quality (6 h windows, 100 s budget, continuation) |

Every endpoint: **HTTPS only** (`require-https`), **GET only**, and token-checked inside the script — SHA-256 of
the presented `X-Ignition-API-Token` header is compared (constant time) with `data/mosaic/token.sha256` on the
gateway. WebDev's own *require-auth* only accepts a gateway user/password, which a service connector should not hold.

Build: `python3 webdev/build.py <out> mosaic` → `projects/mosaic/...`; copy under the gateway's `data/` (owner =
the ignition user, uid 2003 in the official image) and restart the gateway (8.3 no longer rescans files).
Every endpoint file must **start** with `def doGet(request, session):` — otherwise WebDev wraps the whole file in a
`doGet` of its own and the endpoint silently returns an empty 200 (`build.py` asserts this).

## MCP server (`ignition-mcp.mjs`, Node built-ins only)
Tools: `list_tags`, `read_tag_values`, `query_tag_history`, `query_tag_history_aggregated`, `check_tag_data_quality`. Secrets come from files
(`/run/secrets/mcp_token`, `ignition_key`, `ignition_ca.pem`), never argv/env. Run:
```
docker run -d --name mosaic-ignition-mcp --network mosaic_mosaic-net --network-alias ignition-mcp \
  --user 1000:1000 --read-only --memory 512m --cap-drop ALL --security-opt no-new-privileges \
  -v $PWD/ignition-mcp.mjs:/app/ignition-mcp.mjs:ro -v ~/ign/secrets:/run/secrets:ro node:22-alpine node /app/ignition-mcp.mjs
```
Register in Mosaic as an MCP server `http://ignition-mcp:8811/mcp` (transport http, token = mcp_token), approve the
five read tools, and save asset maps (count/good/state/reason/energy tag paths) for `compute_oee`.

## Ignition behaviour this connector protects against (measured on 8.3.11, Core Historian)
* **One unbounded history query can take the gateway down.** Raw `queryTagHistory` of three 1-second tags over 30
  days (~7.8M rows) exhausted the default 1 GB heap (`OutOfMemoryError`) and the wrapper restarted the gateway.
  `hist` sizes each page from the observed point density (probe 10 min → 1 h → 6 h → 1 d → 7 d) and never loads more
  than 250k rows per request.
* **Time-weighted `Average` returns 0.0 for every bucket** once the window holds a few million raw points (2.6M:
  zeros; 0.6M: correct). `SimpleAverage`, `Maximum` are correct. `hist` detects all-zero buckets on non-zero data,
  falls back to `SimpleAverage` and says so in `warnings`. The MCP default aggregation is `SimpleAverage`.
* **Time-weighted `Average` is wrong in the last bucket** when the data stops before the window end (an energy
  counter's last-hour "average" came out below that hour's minimum).
* **No de-duplication**: storing the same timestamps twice keeps both rows (re-running a backfill doubles data).
* **`PctBad` / `PctGood` aggregates do not reflect stored sample quality**: ~0 % for hours where every sample is Bad, 100 % for every day of a 30-day query. The connector drops them and offers `check_tag_data_quality`, which scanned 2.57M samples in 9 s and found the exact Bad period and gap.
* Tall-format history quality comes back as legacy ints (192 = Good); mapped to Good / Uncertain / Bad.

Measured: paging all 2,592,000 points of one 1-second tag for 30 days through the connector — exact count, no gaps
or duplicates, 26 pages of 100k, 61 s, peak gateway memory 1.7 GB (no OOM).
