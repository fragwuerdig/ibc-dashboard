---
date: 2026-08-05
origin: docs/brainstorms/2026-08-05-ibc-indexer-requirements.md
type: feat
---

# feat: IBC indexer and API backend

## Summary

Add a TypeScript/Node backend under `server/` that ingests IBC packet activity from four Cosmos nodes into Postgres and serves the four endpoints the dashboard already calls. The API contract is fixed by the existing frontend and reproduced exactly. A Docker Compose stack brings up Postgres, migrations, the ingestion worker, and the API as one unit. Frontend changes are limited to adding Noble and the missing chain icons.

---

## Problem Frame

The original indexer and its database are lost (see origin: `docs/brainstorms/2026-08-05-ibc-indexer-requirements.md`). The frontend is intact and pins the contract. Every view renders empty because `https://ibc-api.luncgoblins.com` returns 502.

Node block stores prune continuously, so reachable history shrinks daily. Terra Classic currently reaches back to 2025-04-15 and that floor rises. Backfill is a one-shot opportunity.

---

## Key Technical Decisions

**Events alone are sufficient — no protobuf decoding.** Verified against `tc-rpc` on 2026-08-05: `recv_packet` carries `packet_sequence`, `packet_src_port`, `packet_src_channel`, `packet_dst_port`, `packet_dst_channel`, and `msg_index`; `fungible_token_packet` carries `denom` (already trace-pathed, e.g. `transfer/channel-72/uluna`), `amount`, `sender`, `receiver`; `message.sender` and `tx.fee_payer` carry the relayer address. No `cosmjs-types`, no telescope, no tx-byte decoding. Advances R8, R9.

**Raw `fetch` against the JSON-RPC endpoints, not `@cosmjs/tendermint-rpc`.** Since nothing needs proto decoding, a typed CometBFT client buys only response typing while adding a version-matching dependency across four nodes running CometBFT 0.38.17–0.38.22. Responses are validated with a schema validator at the boundary instead.

**Backfill enumerates via height-windowed `tx_search`.** Unbounded `tx_search` counts on Osmosis never returned across three 90-second attempts. Adding `tx.height >= X AND tx.height < Y` returns a 10k-height window in ~1.7s (521 recv packets). The window bound doubles as the resumable cursor, so this replaces the origin doc's unqualified "query the tx index" with a bounded form. Advances R15, R16.

**Block times batch through `/blockchain?minHeight&maxHeight`.** Returns 20 block metas with headers per call, so timestamps cost one request per 20 heights rather than one per height. Advances R16.

**Correlation joins legs to sends on `(src_port, src_channel, dst_port, dst_channel, sequence)`.** A recv leg lands on the destination chain and does not know the source chain ID, so the source chain is read from the matched send row rather than from a channel registry. Both write directions are symmetric: a new leg looks for an existing send, and a new send looks for existing legs. This is what makes ingestion order irrelevant. Advances R10, R17, AE5.

**A `daily_leg_counts` rollup serves both aggregate endpoints.** `/api/v1/amount_txs` has no time filter, so serving it from the legs table means a full scan of all history on every request. The rollup is keyed by day, chain, relayer, and leg type; `binned_txs` reads a 30-day slice and `amount_txs` sums all days. Advances R10a, R6, R7.

**Client updates are not legs.** `MsgUpdateClient` has no sequence and no channel pair, and `tx_type` is a closed union of `receive | acknowledge | timeout`. Counting it would require a contract change, which is out of scope. Legs are packet messages only.

**Ingestion is designed for the public RPC path.** Deployment is undecided, so the stricter constraint governs: retry with backoff, bounded per-chain concurrency, resumable cursors. Roughly one in three calls returned 502 during research and succeeded on retry. This design stays correct if the indexer is later colocated with the nodes.

**Terra Classic backfills first.** It is the only chain whose reachable window is actively eroding at the boundary that matters — 16 months of depth that no other source can replace. Osmosis is larger but its floor is more recent.

**One process, two roles.** The API server and the ingestion workers run from one Node process with a role flag, so a single-VPS deployment is one unit. The flag allows splitting later without restructuring.

**Compose runs the two roles as separate services from one image.** Ingestion is a long-running backfill that saturates CPU and network for hours; the API must stay responsive throughout. Separate services give them independent restart policies and resource limits, and let ingestion be stopped or restarted without an API outage. This also exercises the role flag in normal operation rather than leaving it untested until a future split.

**Migrations run as a one-shot service, not at application startup.** Two application services starting concurrently against an unmigrated database would race. A dedicated `migrate` service gated on Postgres health, which both application services then gate on, makes ordering explicit rather than emergent.

---

## High-Level Technical Design

### Component and data flow

```mermaid
flowchart TB
  subgraph nodes["Cosmos nodes (ingestion only)"]
    N1["tc-rpc"]; N2["osmo-rpc"]; N3["axelar-rpc"]; N4["noble-rpc"]
  end

  N1 & N2 & N3 & N4 --> RPC["Chain RPC client<br/>windowed tx_search · batched headers · retry"]
  RPC --> DEC["Event decoder<br/>events → legs + sends"]
  DEC --> PERS["Persistence + correlation"]

  PERS --> L[("relay_legs")]
  PERS --> S[("packet_sends")]
  PERS --> T[("transfers")]
  PERS --> D[("daily_leg_counts")]

  L & T & D --> API["HTTP API"]
  API --> FE["Dashboard"]

  ORCH["Backfill orchestrator<br/>+ live tailer"] -.drives.-> RPC
  CUR[("chain_cursors")] <-.-> ORCH
```

The dashboard reads only Postgres-backed tables. No request path reaches a node.

### Backfill windowing per chain

```mermaid
sequenceDiagram
  participant O as Orchestrator
  participant N as Node RPC
  participant P as Postgres

  O->>P: read cursor for chain
  loop until cursor reaches head
    O->>N: tx_search(action, height in [c, c+W))
    N-->>O: matching txs with events
    O->>N: blockchain(minHeight, maxHeight) per 20 heights
    N-->>O: headers with timestamps
    O->>P: bulk load legs + sends
    O->>P: batch derive transfers for touched keys
    O->>P: commit cursor = c + W
  end
  O->>O: switch chain to live tailing
```

Window size `W` adapts to observed density: widen when a window yields few results, narrow when it approaches the `per_page` pagination ceiling.

### Transfer row completion

```mermaid
stateDiagram-v2
  [*] --> SendOnly: send_packet decoded
  [*] --> LegOnly: recv/ack/timeout decoded first
  SendOnly --> Complete: terminal leg matched
  LegOnly --> Complete: send matched
  SendOnly --> Unresolvable: counterparty outside indexed window
  Complete --> [*]: served by /api/v1/transfers
  Unresolvable --> [*]: retained, never served
```

Only `Complete` rows are served (R11). `Unresolvable` rows are retained, not discarded (R12).

---

## Output Structure

```text
docker-compose.yml
server/
  Dockerfile
  .dockerignore
  package.json
  tsconfig.json
  src/
    config/chains.ts          # chain IDs, RPC URLs, backfill floor heights
    rpc/client.ts             # fetch wrapper, retry/backoff, rate limiting
    rpc/queries.ts            # windowed tx_search, batched blockchain headers
    rpc/schemas.ts            # response validation at the RPC boundary
    decode/events.ts          # events → legs + sends, grouped by msg_index
    decode/packet.ts          # packet_data_hex → denom/amount/sender/receiver
    db/pool.ts
    db/migrations/            # numbered .sql files
    db/migrate.ts             # migration runner
    db/legs.ts                # leg + send writes, bulk and single
    db/transfers.ts           # correlation: batch derive and incremental upsert
    db/rollups.ts             # daily_leg_counts maintenance and rebuild
    ingest/orchestrator.ts    # per-chain backfill loop, cursors, windowing
    ingest/tailer.ts          # live head following
    api/server.ts             # HTTP bootstrap
    api/routes/               # the four endpoints
    main.ts                   # role flag: api | ingest | both
  test/
    fixtures/                 # recorded node responses
    ...
```

The per-unit `**Files:**` lists are authoritative; this tree shows expected shape.

---

## Implementation Units

### U1. Backend workspace and chain configuration

**Goal:** A runnable, typed Node workspace inside the repo that does not disturb the Vite build.

**Requirements:** Foundation for all units.

**Dependencies:** none.

**Files:** `server/package.json`, `server/tsconfig.json`, `server/src/config/chains.ts`, `server/src/main.ts`, `server/.env.example`, `.gitignore`

**Approach:** Separate `server/` package with its own `package.json` and `tsconfig.json` so the frontend's `tsc -b && vite build` is untouched. Chain config carries chain ID, RPC base URL, and backfill floor height for each of the four chains, with floors from R14. Role flag on `main.ts` selects `api`, `ingest`, or `both`. Secrets and RPC URLs come from environment with the committed example file documenting them.

**Patterns to follow:** Chain IDs must match `CHAINS` keys in `src/lib/config.ts` exactly (R4).

**Test scenarios:**
- Chain config exposes all four chain IDs and each floor height matches R14.
- Role flag `api` starts no ingestion worker; `ingest` binds no HTTP port; `both` does both.
- Missing required environment variable fails at startup with a named error rather than at first use.

**Verification:** `server` builds and starts in each of the three roles.

---

### U2. Postgres schema and migrations

**Goal:** Tables, keys, and indexes that make every endpoint an indexed lookup.

**Requirements:** R9, R10, R10a, R13, R15.

**Dependencies:** U1.

**Files:** `server/src/db/pool.ts`, `server/src/db/migrate.ts`, `server/src/db/migrations/001_init.sql`, `server/test/db/migrate.test.ts`

**Approach:** Numbered plain-SQL migrations run by a small runner that records applied versions; no ORM or migration framework. Tables:

- `relay_legs` — chain, tx hash, `msg_index`, height, time, leg type, relayer, both port/channel pairs, sequence, raw event JSONB. Unique on `(chain_id, tx_hash, msg_index)` which is what makes re-ingestion idempotent (R17).
- `packet_sends` — source chain, both port/channel pairs, sequence, tx hash, `msg_index`, height, time, denom, amount, sender, receiver, raw JSONB. Unique on `(src_chain, src_channel, sequence)`.
- `transfers` — every `TransferResponse` field as a real column, primary key `(src_chain, src_channel, sequence)`.
- `daily_leg_counts` — `(day, chain_id, relayer, leg_type)` with a count.
- `chain_cursors` — chain, phase, last committed height.

Indexes sized to the query shapes: `transfers` on `completed DESC` plus `(from_chain, completed DESC)` and `(to_chain, completed DESC)`; `relay_legs` on `(time DESC)`, `(relayer, time DESC)`, `(chain_id, time DESC)`, and `(src_channel, dst_channel, sequence)` for correlation. Amounts stay `NUMERIC` and are serialized as strings (R8); sequences are `BIGINT`; times are `timestamptz`.

**Test scenarios:**
- Migration runner applies from empty, records versions, and is a no-op on second run.
- Inserting two legs with identical `(chain_id, tx_hash, msg_index)` violates the unique constraint.
- A `transfers` row round-trips every contract field including nulls in `from_tx`, `to_tx`, `result_tx`, and all three relayer columns.
- `EXPLAIN` on the transfers ordering query uses the `completed DESC` index rather than a sequential scan.

**Verification:** Schema applies cleanly to an empty database and the planner chooses indexes for each endpoint's query shape.

---

### U3. Chain RPC client

**Goal:** A resilient read layer over the four nodes with the two query shapes ingestion needs.

**Requirements:** R16, R19.

**Dependencies:** U1.

**Files:** `server/src/rpc/client.ts`, `server/src/rpc/queries.ts`, `server/src/rpc/schemas.ts`, `server/test/rpc/client.test.ts`, `server/test/rpc/queries.test.ts`, `server/test/fixtures/`

**Approach:** `fetch`-based JSON-RPC caller with retry and exponential backoff on 502/503/timeout, a per-chain concurrency cap, and a per-chain circuit that pauses that chain without affecting the others (R19). Two query builders: height-windowed `tx_search` taking action, height range, and page; and `/blockchain` header fetch taking a height range capped at 20. Responses are validated at the boundary so malformed or truncated payloads fail loudly rather than producing partial rows.

**Execution note:** Record fixtures from the live nodes first, then build against them — the response shapes carry details (hex-encoded packet data, `msg_index` placement) that hand-written mocks get wrong.

**Test scenarios:**
- A 502 followed by a success returns the successful payload; retry count is bounded and backoff grows.
- Sustained failures on one chain pause that chain and leave the other three progressing.
- Height-windowed `tx_search` builds the query string with both bounds and quotes the action correctly.
- A `/blockchain` request spanning more than 20 heights is split into multiple calls.
- A response missing `result` fails validation rather than returning undefined.
- Concurrency cap is respected: with a cap of N, at most N requests are in flight per chain.

**Verification:** Against recorded fixtures the client returns parsed, validated results; against a fault-injecting stub it retries and isolates per chain.

---

### U4. Event decoder

**Goal:** Turn a transaction's events into leg rows and send rows.

**Requirements:** R8, R9, R13.

**Dependencies:** U1.

**Files:** `server/src/decode/events.ts`, `server/src/decode/packet.ts`, `server/test/decode/events.test.ts`, `server/test/decode/packet.test.ts`

**Approach:** Group events by `msg_index` — one transaction carries `MsgUpdateClient` plus N packet messages, and every IBC event is tagged with its message index. For each packet message, `recv_packet` / `acknowledge_packet` / `timeout_packet` yields a leg; `send_packet` yields a send. Relayer comes from the `message` event with matching `msg_index`, falling back to `tx.fee_payer`. Denom and amount come from `fungible_token_packet` where present, otherwise from decoding `packet_data_hex` (hex-encoded JSON). Denom is passed through unmodified including trace paths and `cw20:` forms (R8). Client-update messages produce nothing. The full event group is retained as JSONB (R13).

**Execution note:** Build test-first from the recorded fixtures — decoding is where silent wrongness lives.

**Test scenarios:**
- A single-packet recv transaction yields exactly one leg with type `receive`, correct sequence, both port/channel pairs, and the fee payer as relayer.
- A batched transaction with `MsgUpdateClient` plus three `MsgRecvPacket` yields exactly three legs with distinct `msg_index` values and no leg for the client update.
- A transaction mixing recv and acknowledge messages yields legs of both types, each with its own sequence.
- `fungible_token_packet` absent: denom and amount are recovered from `packet_data_hex`.
- Trace-path denom `transfer/channel-72/uluna` survives unmodified; a `cw20:terra1...` denom survives unmodified.
- An 18-decimal `weth-wei` amount round-trips without precision loss.
- A failed transaction (non-zero `code`) produces no legs.
- A timeout transaction yields a leg with type `timeout`.

**Verification:** Every recorded fixture decodes to the expected legs and sends, with amounts and denoms byte-identical to the source events.

---

### U5. Persistence and correlation

**Goal:** Write legs and sends, and maintain transfers and rollups from both directions.

**Requirements:** R10, R10a, R10b, R11, R12, R13, R17, AE5.

**Dependencies:** U2, U4.

**Files:** `server/src/db/legs.ts`, `server/src/db/transfers.ts`, `server/src/db/rollups.ts`, `server/test/db/transfers.test.ts`, `server/test/db/rollups.test.ts`

**Approach:** Two write paths per R10b. Bulk path uses `COPY` into staging then merges, for backfill. Incremental path upserts single rows, for live tailing. Both converge on the same correlation step.

Correlation is symmetric: inserting a leg looks for a send matching `(src_port, src_channel, dst_port, dst_channel, sequence)` and upserts the transfer when found; inserting a send looks for existing legs on the same key and upserts likewise. Source chain is read from the matched send. A transfer is marked served-eligible only when it has a send and a terminal leg (R11); sends without a counterparty leg stay in `packet_sends` and never surface (R12).

`daily_leg_counts` is maintained incrementally on write and has a full-rebuild path used by backfill and by re-derivation.

**Technical design** — directional only, not a specification:

```text
onLeg(leg):
  insert leg (on conflict do nothing)
  send := findSend(leg.portChannelKey, leg.sequence)
  if send: upsertTransfer(send, leg)
  bumpRollup(leg.day, leg.chain, leg.relayer, leg.type)

onSend(send):
  insert send (on conflict do nothing)
  for leg in findLegs(send.portChannelKey, send.sequence):
    upsertTransfer(send, leg)
```

**Test scenarios:**
- Covers AE5. A recv leg written before its send produces a complete transfer once the send lands, identical to the reverse order.
- Covers R17. Re-running the same batch produces no duplicate legs and leaves transfer rows unchanged.
- Covers R11. A send with no terminal leg is absent from served transfers; adding an acknowledge leg makes it appear with `result_type: "acknowledged"`.
- Covers AE4 / R12. A Terra Classic send from 2025-08-01, before Osmosis coverage begins, remains in `packet_sends` and never appears in transfers.
- A timeout leg sets `result_type: "timedout"` and populates `relayer_timeout`, leaving `relayer_acknowledge` null.
- Batch derive over a fixture set produces rows identical to feeding the same legs one at a time (R10b).
- Rollup rebuild from scratch equals the incrementally maintained counts.
- A packet relayed by two different addresses across its recv and ack legs records both in their respective relayer columns.

**Verification:** Against a real Postgres instance, ordering permutations of the same fixture set converge to identical table contents.

---

### U6. Backfill orchestrator

**Goal:** Drive each chain from its floor height to head, resumably.

**Requirements:** R14, R15, R16, R19, R10b.

**Dependencies:** U3, U5.

**Files:** `server/src/ingest/orchestrator.ts`, `server/test/ingest/orchestrator.test.ts`

**Approach:** Per-chain loop over height windows from the configured floor (R14). For each window, enumerate the four message actions, fetch matching transactions, resolve block times in batches of 20, decode, bulk-write, batch-derive transfers for touched keys, then commit the cursor. Cursor commits only after the window's writes succeed, so a crash resumes at the last committed boundary (R15). Window size adapts to result density, narrowing before pagination depth becomes a problem. Chains run as independent tasks (R19). Terra Classic starts first.

**Test scenarios:**
- A crash mid-window resumes from the last committed cursor and reproduces identical rows.
- Window sizing widens on sparse results and narrows when a window approaches the pagination ceiling.
- A chain whose node is failing pauses without stalling the other three.
- Cursor is not advanced when a window's write fails.
- Reaching head transitions the chain to live tailing exactly once.
- Re-running a completed window is a no-op in the database.

**Verification:** A bounded backfill over a known height range on Terra Classic yields the expected leg count and completes with the cursor at the range end.

---

### U7. Live tailer

**Goal:** Follow each chain's head after backfill.

**Requirements:** R18, R19, R17.

**Dependencies:** U6.

**Files:** `server/src/ingest/tailer.ts`, `server/test/ingest/tailer.test.ts`

**Approach:** Poll head height per chain and process new heights through the same decode and correlation path as backfill, using the incremental write path. A gap between cursor and head larger than a small threshold — after downtime — re-enters the backfill loop for that range rather than tailing it (F2). Polling interval is per chain, since block times differ substantially across the four.

**Test scenarios:**
- New heights produce legs through the same decode path as backfill.
- A cursor far behind head routes to the backfill loop rather than tailing.
- A re-observed height produces no duplicate rows (R17).
- A node returning a lower head than the cursor does not move the cursor backward.

**Verification:** Running against a live node, new packets appear in the database within one polling interval.

---

### U8. HTTP API

**Goal:** Serve the four endpoints byte-compatibly with the frontend's expectations.

**Requirements:** R1, R2, R3, R4, R5, R6, R7, R8, R10a, F4, AE1, AE2, AE3, AE7.

**Dependencies:** U2.

**Files:** `server/src/api/server.ts`, `server/src/api/routes/transfers.ts`, `server/src/api/routes/relay-txs.ts`, `server/src/api/routes/binned-txs.ts`, `server/src/api/routes/amount-txs.ts`, `server/test/api/contract.test.ts`

**Approach:** Four `GET` routes returning bare JSON arrays. `relayers` splits on comma; present-but-empty means no filter (R2). Timestamps parse as Unix seconds with inclusive bounds (R3). Ordering is `completed DESC` for transfers and `time DESC` for legs, with the primary key as a tiebreaker so paging is stable (R5). `binned_txs` reads the rollup and zero-fills to exactly 30 buckets (R6). `amount_txs` sums the rollup across all days and serializes `count` as a string while `binned_txs` emits `tx_count` as a number (R7). CORS allows the dashboard origin.

A `/health` route reports process liveness and database reachability. It sits outside `/api/v1` so it is not mistaken for contract surface, and it is what the container healthcheck in U10 probes.

**Execution note:** Write the contract test first, asserting against the response shapes in `src/lib/queries.ts` — this is the unit where a subtle mismatch is invisible until the UI breaks.

**Test scenarios:**
- Covers AE1. `binned_txs?relayers=` returns 30 buckets aggregating all relayers, not an empty array.
- Covers AE1. `binned_txs` with no `relayers` param at all behaves identically to the empty form.
- Covers AE2. Two consecutive pages at the same filter set return disjoint rows with no gap.
- Covers AE3. A relayer active on 3 of 30 days yields 30 buckets, 27 with `tx_count: 0`.
- Covers AE7. A date range returns rows inclusive of both boundary seconds.
- Covers R7. `amount_txs` returns lowercase `receive`/`acknowledge`/`timeout` with `count` as a string; `binned_txs` returns `tx_count` as a number.
- Covers R1. Every response field name and nullability matches the declared interfaces; `from_tx`, `to_tx`, `result_tx`, and the relayer columns emit `null` rather than being absent.
- Covers R8. `amount` serializes as a base-unit string; an 18-decimal value is not truncated or expressed in scientific notation.
- Covers R4. `chain`, `fromChain`, and `toChain` filters match on chain ID and an unknown chain ID returns an empty array rather than an error.
- A `limit` beyond a sane ceiling is clamped rather than executed.
- Covers R10a. Transfers ordering query plan is index-backed and does not degrade with table size.
- `/health` returns success when the database is reachable and failure when the pool cannot connect.

**Verification:** The contract test suite passes against a seeded database, and the running dashboard renders every view populated.

---

### U9. Frontend Noble support and chain icons

**Goal:** Surface Noble and fix the dead icon references.

**Requirements:** R20, R21, AE6.

**Dependencies:** U8.

**Files:** `src/lib/config.ts`, `src/components/TransfersDataGrid.tsx`, `src/components/TransactionsDataGrid.tsx`, `public/chains/`

**Approach:** Add `noble-1` to `CHAINS` with its Mintscan explorer URL and to `SELECTABLE_CHAINS` in both grids. Add the four icon files under `public/chains/`, which does not currently exist — all four `CHAINS` entries reference missing files today. `API_URL` is unchanged: the hostname stays in place.

**Test scenarios:**
- Covers AE6. A row with `from_chain: "noble-1"` renders its chain cell and its explorer button opens the Mintscan Noble transaction URL.
- Both chain filter dropdowns list four chains.
- Every `CHAINS` entry's `icon` path resolves to a file that exists.

**Verification:** The dashboard renders Noble rows with working explorer links and no console errors.

---

### U10. Container image and Docker Compose stack

**Goal:** `docker compose up` brings up Postgres, applies migrations, starts backfill, and serves the API.

**Requirements:** R15, R18, R19; operationalizes the whole plan.

**Dependencies:** U1, U2. Fully exercised once U6 and U8 land.

**Files:** `docker-compose.yml`, `server/Dockerfile`, `server/.dockerignore`, `server/.env.example`, `README.md`

**Approach:** Multi-stage Dockerfile — a build stage compiling TypeScript, and a slim runtime stage carrying only production dependencies and compiled output, running as a non-root user. One image, four services:

- `postgres` — pinned major version, named volume for data, healthcheck via `pg_isready`. Not published to the host by default; a commented port mapping documents how to expose it for inspection.
- `migrate` — the same image with the migration entrypoint, `depends_on: postgres` with `condition: service_healthy`, `restart: "no"`. Runs to completion and exits.
- `indexer` — role `ingest`, `depends_on: migrate` with `condition: service_completed_successfully`, `restart: unless-stopped`.
- `api` — role `api`, same dependency gate, published port, healthcheck probing `/health`.

Configuration comes from a single `.env` consumed by compose, with `.env.example` committed and `.env` gitignored. The four RPC URLs default to the public hostnames; overriding them to localhost is the documented path for colocating with the nodes.

Backfill is long-running and stateful in the database only, so `indexer` restarts resume from the committed cursor (R15) with no manual intervention. Stopping `indexer` alone leaves the API serving whatever history has landed.

**Technical design** — directional only, not a specification:

```mermaid
flowchart LR
  PG[("postgres<br/>volume: pgdata")]
  MIG["migrate<br/>one-shot"]
  IDX["indexer<br/>role=ingest<br/>restart: unless-stopped"]
  API["api<br/>role=api<br/>port published"]

  PG -->|service_healthy| MIG
  MIG -->|service_completed_successfully| IDX
  MIG -->|service_completed_successfully| API
  IDX --> PG
  API --> PG
```

**Patterns to follow:** The repo has no existing container tooling, so this establishes the convention. Keep the frontend out of the stack — it builds to static assets and is deployed separately.

**Test scenarios:**
- `docker compose up` from a clean state reaches a healthy `api` with migrations applied and no manual step.
- `migrate` failing leaves `indexer` and `api` unstarted rather than running against an unmigrated database.
- Bringing the stack down and up again preserves database contents through the named volume.
- Killing `indexer` mid-backfill and restarting resumes from the committed cursor without duplicate rows.
- Stopping `indexer` leaves `api` healthy and serving.
- The API healthcheck reports unhealthy while Postgres is stopped and recovers when it returns.
- The runtime image contains no build toolchain and runs as a non-root user.
- A missing required variable in `.env` fails at startup with a named error.

**Verification:** From a clean checkout with `.env` populated, `docker compose up -d` yields a healthy stack, backfill progressing on Terra Classic first, and the dashboard rendering against the containerized API.

---

## Scope Boundaries

Carried from origin — out of scope:

- Changing the API contract, adding endpoints, or adding query params.
- New dashboard views, charts, or filters beyond adding Noble.
- A pending or in-flight transfer state.
- USD or historical price data.
- Extending any node's block store to deepen the backfill window.
- Indexing non-IBC activity, non-transfer packet types, or chains beyond the four.
- Authentication, rate limiting, and multi-tenancy.

### Deferred to Follow-Up Work

- Counting `MsgUpdateClient` in relayer activity. Requires reopening the contract; see Key Technical Decisions.
- A `VITE_API_URL` environment override for `API_URL`. Not needed while the hostname is retained.
- A channel registry mapping `(chain, channel)` to counterparty chain. Correlation via the send row makes it unnecessary now, but it would make orphaned sends attributable to a named counterparty.
- Surfacing unresolvable sends in any form.
- Adding the built frontend and a reverse proxy to the Compose stack. The stack covers the backend only; the dashboard builds to static assets and deploys separately.
- Production concerns beyond the stack running correctly: TLS termination, backups, log shipping, and metrics.

---

## Risks and Dependencies

**Correlation key collision.** Legs join sends on `(src_port, src_channel, dst_port, dst_channel, sequence)`. This is assumed unique across the four-chain set. *Mitigation:* assert uniqueness during backfill and fail loudly on collision rather than silently overwriting; the raw JSONB in R13 makes recovery a re-derive.

**Backfill duration on Osmosis.** ~17M heights at ~1.7s per 10k-height window is hours of enumeration before pagination and decode, times four message types. *Mitigation:* per-chain concurrency, adaptive windowing, and Terra Classic first so the eroding window is captured before the long tail.

**RPC flakiness.** ~1 in 3 calls returned 502 during research. *Mitigation:* U3's retry, backoff, and per-chain isolation. Colocating with the nodes would remove this entirely.

**Pagination depth in `tx_search`.** Deep pages degrade on high-volume chains. *Mitigation:* height windows keep result sets small enough that page depth stays shallow; window narrowing is triggered by result count.

**Perishable history.** Every day before backfill runs costs a day of reachable Terra Classic depth. *Mitigation:* backfill order, and the option to run U3/U4/U6 capture ahead of the API work.

**Dependencies:** a Postgres instance; continued reachability of all four nodes; Mintscan URL and icon asset for Noble.

---

## Open Questions

**Deferred to implementation**

- Window size defaults per chain — derived from measured density during first runs.
- Polling intervals per chain, and whether reorg depth beyond a few blocks warrants handling given the finality model.
- Whether `packet_sends` needs its own time index, which depends on whether orphan analysis is ever run.
- Exact `COPY` staging shape for the bulk path.
- Whether the rollup needs a chain dimension at read time or only for rebuilds.

**Blocked on a decision outside this plan**

- Which host the Compose stack runs on. The stack itself is host-agnostic and the plan assumes the stricter public-RPC posture, so this does not block implementation — but it determines backfill wall-clock time, and colocating with the nodes is a change to RPC URLs in `.env` rather than a code change.
- Whether Postgres runs in the stack long-term or moves to a managed instance. The `postgres` service is trivially removable by pointing the database URL elsewhere.

---

## Sources and Research

- Origin: `docs/brainstorms/2026-08-05-ibc-indexer-requirements.md`.
- Contract source: `src/lib/queries.ts`, `src/lib/config.ts`, `src/lib/utils.ts`, and the consuming components listed in the origin document.
- Node `/status` responses, 2026-08-05 — retention floors in R14.
- `tx_search` against `tc-rpc`, 2026-08-05 — event attribute inventory confirming no proto decoding is needed; Terra Classic volumes (11,322 transfers / 11,293 recvs / 215 timeouts).
- Height-windowed `tx_search` against `osmo-rpc`, 2026-08-05 — 10k-height window in ~1.7s versus unbounded counts that did not return in 90s.
- `/blockchain` against `osmo-rpc`, 2026-08-05 — 20 block headers with timestamps per call.
- [CometBFT v0.38 transaction indexing](https://docs.cometbft.com/v0.38/app-dev/indexing-transactions) — tx index query semantics.
- [ibc-go channel event definitions](https://github.com/cosmos/ibc-go/blob/main/modules/core/04-channel/types/events.go) — canonical packet event attribute names.
- [@cosmjs/tendermint-rpc](https://www.npmjs.com/package/@cosmjs/tendermint-rpc) — evaluated and not adopted; `Comet38Client` would be the entry point if proto decoding were ever needed.
