# Mosaic — Catalog Scaling & Service-Level Source Selection (design)

**Date:** 2026-11-30 · **Status:** approved, building · **Owner:** Ankur
**Trigger:** At UGX's multi-tenant pilot (23 tenants × ~23 endpoint groups ≈ 600+ API connections) the chat source catalog is capped at 100 and users must tick each endpoint group individually. Target architecture is **single-customer per Mosaic install**, but a single customer still easily reaches hundreds of sources (one ERP = many module endpoints), so this is a source-density problem, not a tenancy one.

## Terminology
- **Service = "catalog"**: an `api_service` row (e.g. "ERP", "FactoryOS — Plant 12"). Has a `base_url` + one credential.
- **Connection = "endpoint group"**: an `api_connection` under a service (e.g. ERP/purchase, ERP/sales), each a `base_path` the model can call any sub-path/method under.
- Users think in catalogs ("give me ERP"); today they must pick every endpoint group by hand.

## The problem, quantified

The full API catalog — **including inline field glosses** — is in the chat system prompt on **every turn** (`app/api/chat/route.ts`, `fullSystem = baseSystem + dbList + apiList + …`). Per connection:

| Part | Size |
|---|---|
| Base line (id + base_path + label + short desc) | ~120–180 chars ≈ **~40 tokens** |
| Semantic dictionary (`known fields:` — up to 40 fields × ~90 chars) | ~3,600 chars ≈ **~900 tokens** *(only when a dictionary is configured)* |

Scale:
- **At the cap (100 connections, dictionaried):** up to ~90k tokens of catalog, every turn.
- **Uncapped at 600:** ~540k tokens — **exceeds the context window**; the request wouldn't fit.
- A customer with one large ERP (say 60 module endpoints, dictionaried) is already ~54k tokens — binding on its own.

Three implications, by severity: (1) **context window** — a flat dictionaried catalog doesn't fit past a few dozen sources; (2) **cost/latency** — cached per chat, but first turns and cache misses pay full freight and latency tracks prompt size; (3) **selection accuracy** — a long flat list makes the model *worse* at picking the right source.

**The field glosses are ~95% of the cost. The flat-list-with-inline-hints design is the non-scaler — not the number 100.** Raising the cap is the wrong fix (makes every turn un-fittable, slower, dumber).

## Design

Four coupled changes; the first two are the critical scaling fixes.

### 1. Scope-aware, lazy-hint catalog (the big token win)
- **Unpinned (broad) catalog:** compact — one line per connection (id, base_path, label, ≤50-char desc), **grouped by service**, **no field glosses**. ~40 tokens each → 600 connections ≈ ~24k tokens, which fits comfortably.
- **Pinned sources:** keep the **full field glosses** for pinned connections only. The user has narrowed focus, so spend tokens where they matter.
- **On-demand hints:** add a lightweight `describe_source` path (extend the existing `check_data_sources`) so the model can pull a connection's field dictionary when it actually targets it — pre-call interpretation of opaque fields is preserved without paying for all 600 up front.

### 2. Raise / soften the cap
Once entries are ~40 tokens, lift `API_LIST_CAP` from 100 to a high bound (e.g. 500) with the existing `(+N more — ask to list)` overflow, and group the compact list by service so even 500 reads cleanly. The cap stops being a practical limit.

### 3. Service-level ("catalog") selection in the chat picker
- Group the picker by service; a single tick on **"ERP"** selects the whole catalog.
- **Expansion:** selecting a service expands client-side to all its connection ids in `pinnedSources` → `allowed_sources`, so nothing is ever missed and the pinnedNote lists them all. (Backend already allows a connection when its parent service id is in scope — verified in the isolation test — so passing the service id also works; client expansion is chosen so the pinnedNote and the model see every endpoint explicitly.)
- Indeterminate/partial state when some but not all of a service's groups are ticked.

### 4. Hierarchical catalog (follow-on, optional)
For the extreme end (thousands of endpoints), list services only in the always-on catalog and let the model drill into a service's connections on demand via `check_data_sources`. Not needed at the hundreds scale once (1) lands; captured here so the direction is coherent.

## Token math — before / after (600 connections, dictionaried)

| | Always-on catalog tokens |
|---|---|
| Today (cap 100, inline hints) | up to ~90k (and 500 connections invisible) |
| After change (compact, grouped, hints on pin/demand) | ~24k for all 600; full hints only for pinned (~900 tokens each, a handful) |

## Phasing
- **Phase 1 — catalog (critical):** compact + grouped + lazy hints in `app/api/chat/route.ts`; full hints for pinned sources; `describe_source`/`check_data_sources` for on-demand hints; raise the cap. Ship, verify token size + that a pinned source still gets its field semantics.
- **Phase 2 — picker:** service-level selection in `components/ChatPage.tsx` (group by service, select-all expands to connection ids, indeterminate state). Ship, verify one tick on a service scopes to all its endpoint groups.
- **Phase 3 (optional):** hierarchical always-on catalog for the thousands-of-endpoints case.

## Backward compatibility & risks
- Scope enforcement is unchanged (service id already resolves to its connections; connection ids still work).
- Risk: removing inline hints could cost pre-call field interpretation. Mitigated by keeping hints for pinned sources + the on-demand path. Validate that a diagnose on a dictionaried API still reads field meanings correctly.
- Prompt-cache: a smaller, more stable catalog improves cache hit rates, not hurts them.
- No schema/DB migration required.

## Acceptance criteria
- A single-customer install with 300+ connections loads chat with a catalog well under ~30k tokens.
- Pinning a service ("ERP") in one action scopes the chat to all its endpoint groups; none missed.
- A diagnose/RCA on a pinned, dictionaried API still interprets opaque field names correctly.
- No regression in source-scope enforcement (out-of-scope calls still blocked).
