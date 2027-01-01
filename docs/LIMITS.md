# Data source limits

Mosaic applies its own guardrails to every data source: databases, warehouses and lakehouses, APIs and MCP servers. They control how hard Mosaic pushes a source and how much of it the AI sees. They are **Mosaic's limits, not the source's**: a Fabric capacity, a Snowflake warehouse or an OT historian has its own limits, and these settings exist to stay well inside them.

Set them in **Settings → Data sources → Limits** (admin). A database connection can override the ones marked **per source** under **Limits for this source** in its own settings.

Which value applies, last wins: **built-in default → environment variable → global setting → connection override**. Every value is held to its allowed range, so a typo can't switch a guardrail off. Changes apply within a minute, with no restart, and each save is written to the audit log with the old and new values.

| Limit | Default | Range | Per source | What it does |
|---|---|---|---|---|
| Queries at once per source | 3 | 1–32 | yes | Queries Mosaic runs on one source at the same time; the rest queue. Chat, agents, digests, dashboards and Describe all share it. Env: `API_SOURCE_CONCURRENCY`. |
| Query timeout | 30 s | 5–600 | yes | How long one query may run. |
| Connect timeout (Entra) | 15 s | 5–120 | yes | Fabric, Synapse, Azure SQL: token plus connection. A cold capacity is slow to answer. |
| Rows returned to the AI | 200 | 10–5,000 | yes | Rows the AI reads directly. Results with more are flagged, so it aggregates or pulls a file instead. |
| Rows pulled into a data file | 100,000 | 1,000–2,000,000 | yes | Rows for analysis in code. |
| Tables read per source | 40 | 5–2,000 | yes | Tables and views read from the schema for the AI and Describe. |
| Columns read per table | 30 | 5–1,000 | yes | Later columns are not seen by the AI. |
| Schema re-read interval | 24 h | 1–720 | no | How long a read schema is reused. "Refresh schema" always reads now. |
| Describe: tables sampled | 24 | 1–200 | no | Tables whose first rows are shown to the AI when drafting. |
| Describe: columns per AI call | 60 | 10–300 | no | Batch size for wide schemas. |
| Describe: AI calls at once | 3 | 1–10 | no | Batches drafted in parallel. |
| Asset map: assets read per table | 1,000 | 100–100,000 | no | Distinct rows read from each asset table. |

## Choosing values

- **Queries at once.** Raise it for a large warehouse or capacity that several people query at once. Lower it to 1 or 2 for a small Fabric capacity (trial, F2–F8) or a production OT database. If queries start failing with "too many requests" or capacity messages, lower it.
- **Tables and columns.** Raise them for a gold layer wider than the defaults (common in lakehouses). More tables and columns cost more AI context per question, so prefer a per-source override over a global one.
- **Rows to the AI.** Keep it modest. The AI answers better by aggregating in SQL than by reading raw rows, and every row costs tokens.

Today, API and MCP sources use the global "queries at once" value; only database connections have their own overrides.
