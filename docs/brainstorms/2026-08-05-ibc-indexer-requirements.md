---
date: 2026-08-05
topic: ibc-indexer
---

# IBC Indexer — Requirements

## Summary

Build a TypeScript/Node IBC indexer inside this repo: a crawler that ingests IBC packet activity from four Cosmos nodes into Postgres, plus an HTTP API that serves the four endpoints the existing frontend already calls. The API contract is fixed by the frontend and must be reproduced exactly. Success is the dashboard working as it did, with history.

## Problem Frame

The dashboard's backend — a Tendermint indexer that scraped Terra Classic, Osmosis, Axelar, and Noble into Postgres and served an API at `https://ibc-api.luncgoblins.com` — is lost. No source, no database, no remnants in this repo's git history. The host still resolves but returns 502, so every view in the dashboard renders empty.

The frontend survived intact, and it pins the contract precisely. Response shapes are declared in `src/lib/queries.ts`, and the consuming components encode semantics the type declarations alone don't carry — how `relayers` encodes "all", which fields feed explorer links, how pagination accumulates. The contract is recoverable by reading the client, not guessable.

The rebuild has a deadline that isn't a business deadline. All four nodes prune by block retention, so the reachable history window slides forward continuously. Terra Classic currently reaches back to 2025-04-15; that floor rises every day. Whatever the backfill fails to capture before the block store rolls past it is unrecoverable from these nodes.

## Key Decisions

**A packet lifecycle is the core object; both dashboard views are projections of it.** A relay transaction is one *leg* of a packet's lifecycle — `TransactionResponse` is a leg record. A transfer is a *whole* lifecycle — `TransferResponse` is a send plus its terminal leg, with relayer addresses denormalized from the legs. `binned_txs` and `amount_txs` are aggregates over legs. The entire backend reduces to: capture legs, capture sends, correlate.

**Correlation happens at write time, into a materialized transfers table.** Legs and sends land as decoded; a transfer row keyed by `(src_chain, src_channel, sequence)` is written progressively as each leg arrives. Reads stay single-table indexed lookups.

The rejected alternative — correlating at query time with a JOIN — was what the original indexer did, and it degraded as history grew. The cause is structural: with correlation in the query, `completed` and `result_type` are properties of the joined result rather than columns of any base table, so the planner must build the join and determine each packet's terminal leg before it can sort and limit. Read cost scales with total history instead of page size. Materializing makes `completed` a real column, so a paged read is a btree scan that stops at the limit and costs the same at 6 months of history as at 6 years. The join still happens; it moves from O(requests × history) to O(packets), performed once each.

**The transfers table has two write paths, chosen by phase.** Backfill bulk-loads legs and sends, then derives transfers in one batch pass — millions of individual upserts would dominate backfill time. Live tailing upserts per leg, since rows arrive one at a time and freshness matters. The batch derive path is the same code as the re-derive below, so it is exercised continuously rather than only in recovery.

**Raw decoded event payloads are persisted alongside parsed columns.** Upserted correlation puts the joining logic in application code, where IBC edge cases will produce silently wrong rows. Keeping the decoded event as JSONB on leg and send rows makes a correlation bug a re-derive rather than a re-crawl. This costs one column and buys the only affordable insurance against a perishable, one-shot backfill.

**Postgres is the sole read path.** No request ever touches an RPC node. Node RPC is ingestion-only and offline.

**Node tx indexes are used during backfill only.** All four nodes report `tx_index: on`, so backfill locates IBC-bearing heights by querying the node's own index rather than fetching every block in the retention window. This avoids ~26M block fetches. It is a one-time, offline discovery mechanism and never serves a request.

**Backfill takes everything each node holds, accepting asymmetric depth.** No attempt is made to extend any node's block store first.

**Noble is indexed and surfaced.** `noble-1` gets added to `CHAINS` and to the chain filters in both grids.

### Packet lifecycle and its two projections

```mermaid
flowchart LR
  subgraph src["Source chain"]
    S["send_packet<br/>(user initiates)"]
    A["acknowledge_packet<br/>— or —<br/>timeout_packet"]
  end
  subgraph dst["Destination chain"]
    R["recv_packet<br/>+ write_acknowledgement"]
  end

  S --> R --> A

  S -.-> T["transfers row<br/>key: src_chain, src_channel, sequence"]
  R -.-> T
  A -.-> T
  R -.-> L["relay_legs rows<br/>one per relay tx"]
  A -.-> L

  L --> E1["/api/v1/relay_txs"]
  L --> E2["/api/v1/binned_txs"]
  L --> E3["/api/v1/amount_txs"]
  T --> E4["/api/v1/transfers"]
```

The send is not a relay leg — it is user-initiated and carries no relayer. Only `recv`, `acknowledge`, and `timeout` are legs, which is why `amount_txs` has exactly those three types.

## Recovered API Contract

Base URL is `https://ibc-api.luncgoblins.com`, set in `src/lib/config.ts`. All four endpoints are `GET` and return a bare JSON array.

| Endpoint | Query params | Response element |
|---|---|---|
| `/api/v1/transfers` | `limit`, `page`, `timestampStart`, `timestampEnd`, `fromChain`, `toChain` | `TransferResponse` |
| `/api/v1/relay_txs` | `limit`, `page`, `timestampStart`, `timestampEnd`, `chain`, `relayers` | `TransactionResponse` |
| `/api/v1/binned_txs` | `relayers` | `{ day: string, tx_count: number }` |
| `/api/v1/amount_txs` | `relayers` | `{ type: string, count: string }` |

`TransferResponse` fields: `result_type` (`"acknowledged" \| "timedout"`), `from_tx`, `to_tx`, `result_tx` (all nullable), `from_chain`, `to_chain`, `seq`, `initiated`, `completed`, `relayer_receive`, `relayer_timeout`, `relayer_acknowledge` (nullable), `amount`, `denom`, `src_channel`, `dest_channel`.

`TransactionResponse` fields: `tx_type` (`"timeout" \| "receive" \| "acknowledge"`), `relayer`, `src_port`, `src_channel`, `dest_port`, `dest_channel`, `sequence`, `time`, `tx`, `chain_id`.

## Requirements

**API contract fidelity**

R1. All four endpoints return exactly the field names, types, and nullability declared in `src/lib/queries.ts`. Field renames, added wrapper objects, and changed null-vs-absent behavior all break the frontend.

R2. The `relayers` param is a comma-joined list of bech32 relayer addresses. A present-but-empty value means no relayer filter. `RELAYERS.all.addresses` is `[]`, and `[]` is truthy in JavaScript, so the frontend sends the literal `relayers=` for "All Relayers" — treating that as "match nothing" empties three of four endpoints.

R3. `timestampStart` and `timestampEnd` are Unix timestamps in **seconds**, computed browser-side from local-midnight boundaries by `dateRangeToTimestamps` in `src/lib/utils.ts`. Both bounds are inclusive.

R4. `chain`, `fromChain`, `toChain`, and the emitted `chain_id` / `from_chain` / `to_chain` values are chain IDs: `columbus-5`, `osmosis-1`, `axelar-dojo-1`, `noble-1`. These strings are rendered directly into table cells and used as `CHAINS` lookup keys for explorer links in `src/components/NavigateExplorerButton.tsx`.

R5. Result ordering is deterministic and stable across pages at a fixed filter set. Both grids accumulate pages with `setTransactions(prev => [...prev, ...data])`, so any reordering between page fetches duplicates or drops rows client-side. Default order is newest-first.

R6. `/api/v1/binned_txs` returns 30 daily buckets covering the trailing 30 days, with zero-count days present rather than omitted. `src/components/BinnedTransactions.tsx` indexes `bins[i]` for `i < 30` when computing axis ticks.

R7. `/api/v1/amount_txs` returns `type` values in lowercase (`receive`, `acknowledge`, `timeout`) and `count` as a **string**; `/api/v1/binned_txs` returns `tx_count` as a **number**. The frontend capitalizes the first character of `type` for display and parses `count` with `parseInt`.

R8. `amount` is a base-unit integer serialized as a string. `denom` is emitted as recorded on the packet, including full IBC trace paths and `cw20:terra1...` forms; `baseDenom` in `src/lib/utils.ts` takes the last `/`-delimited segment for icon lookup.

**Data model and correlation**

R9. Relay legs are stored append-only, one row per relay transaction, carrying chain, tx hash, block time, leg type, relayer address, port/channel pair, and sequence. This row is the shape `/api/v1/relay_txs` returns.

R10. Transfers are stored one row per packet lifecycle, keyed by `(src_chain, src_channel, sequence)`. Ingestion order across chains must not affect the final row.

R10a. Paged reads of `/api/v1/transfers` cost the same at any history size. The sort key and every filter predicate resolve against columns of the transfers table itself, with no join required to order or limit.

R10b. Backfill derives transfers in batch after bulk-loading legs and sends; live tailing upserts per leg. Both paths produce identical rows for the same input.

R11. A transfer row is served only once it has a send and a terminal leg. `result_type` admits only `acknowledged` and `timedout`, and the UI renders a green or amber dot with no third state, so incomplete lifecycles have no representation in the response.

R12. Sends whose counterparty leg falls outside the indexed window are retained in the sends table but excluded from `/api/v1/transfers`. They are unresolvable, not lost.

R13. Leg and send rows persist the decoded IBC event payload as JSONB alongside parsed columns, so correlation can be re-derived without re-crawling.

**Ingestion and backfill**

R14. Backfill covers each node's full retained window: `columbus-5` from height 22883439 (2025-04-15), `osmosis-1` from 50875141 (2025-12-18), `axelar-dojo-1` from 26141942 (2026-03-26), `noble-1` from 50609080 (2026-05-11).

R15. Backfill is resumable and chunked, with a durable per-chain cursor. A crash, a node restart, or a redeploy resumes from the last committed chunk rather than restarting the chain.

R16. Backfill locates IBC-bearing heights via the node's tx index, then fetches and decodes those transactions. Block-time lookups are batched per height rather than issued per transaction, since `tx_search` results carry height but not timestamp.

R17. Ingestion is idempotent. Re-processing a height or transaction produces no duplicate legs and no altered transfer state.

R18. A live tailer follows each chain's head after backfill completes and writes through the same decode and correlation path as backfill.

R19. Backfill and live tailing run per chain independently. One chain's node being down or slow does not stall the others.

**Frontend changes**

R20. `noble-1` is added to `CHAINS` in `src/lib/config.ts` with its Mintscan explorer URL, and to `SELECTABLE_CHAINS` in both `src/components/TransfersDataGrid.tsx` and `src/components/TransactionsDataGrid.tsx`.

R21. Chain icons referenced by `CHAINS` are added under `public/chains/`. The directory does not currently exist, so all four entries point at missing files.

## Key Flows

F1. **Backfill a chain.** **Trigger:** operator starts the indexer for a chain with no cursor. Read the node's earliest retained height, enumerate IBC-bearing heights from its tx index in ascending chunks, fetch and decode transactions in each chunk, resolve block times per height, write legs and sends, upsert affected transfer rows, commit the cursor at the chunk boundary. Repeat to chain head, then hand off to F2.

F2. **Tail a chain.** **Trigger:** backfill cursor reaches head. Poll for new blocks, decode IBC transactions through the same path as F1, write legs and sends, upsert transfers, advance the cursor. A gap between the cursor and head — after downtime — is closed by re-entering F1 for that range.

F3. **Complete a transfer.** **Trigger:** a `recv`, `acknowledge`, or `timeout` leg is decoded on any chain. Derive the packet key, upsert the transfer row filling that leg's columns and relayer, and set `result_type` and `completed` when the leg is terminal. The row becomes visible to `/api/v1/transfers` once a send and a terminal leg are both present.

F4. **Serve a filtered page.** **Trigger:** the frontend requests a page with a filter set. Translate `relayers`, chain, and timestamp params into indexed predicates, apply the deterministic sort, apply limit and offset, and return the array. No RPC call occurs.

## Acceptance Examples

AE1. **Covers R2.** The user selects "All Relayers" and the frontend issues `/api/v1/binned_txs?relayers=`. The response contains 30 buckets aggregating every relayer, not an empty array.

AE2. **Covers R2, R5.** With relayer `luncgoblins` selected, `/api/v1/relay_txs?relayers=terra1hfhr...,osmo1k5pp...,axelar1k5pp...&page=0&limit=100` followed by the same request at `page=1` returns 200 rows with no overlap and no gap.

AE3. **Covers R6.** A relayer with activity on only 3 of the last 30 days still yields 30 buckets, 27 of them with `tx_count: 0`, and the bar chart renders a full 30-day axis.

AE4. **Covers R11, R12.** A Terra Classic → Osmosis transfer sent on 2025-08-01 — inside Terra Classic's window, before Osmosis coverage begins on 2025-12-18 — never appears in `/api/v1/transfers`, and its send row is retained.

AE5. **Covers R10, R17.** Osmosis backfill writes a `recv` leg for packet `(columbus-5, channel-1, 4211)` before Terra Classic backfill reaches the corresponding send. Once the send lands, the transfer row is complete and identical to what sequential ingestion would have produced.

AE6. **Covers R4, R20.** A transfer with `from_chain: "noble-1"` renders its chain cell as `noble-1` and its explorer button opens the Noble transaction on Mintscan rather than logging a missing-URL error.

AE7. **Covers R3.** A date range picked as 2026-07-01 to 2026-07-31 sends second-precision bounds and returns every transfer concluded within those local-midnight boundaries, inclusive of both endpoints.

## Success Criteria

- Every view in the dashboard renders populated data with no frontend change beyond R20 and R21.
- Table page loads and chart loads complete fast enough to feel instant on the default filter set, with no RPC call on the request path.
- Backfill of all four chains completes and reaches live tailing without manual intervention beyond restarts.
- Re-running correlation over stored history reproduces the transfers table without re-crawling any node.

## Scope Boundaries

Out of scope:

- Changing the API contract, adding endpoints, or adding query params.
- New dashboard views, new charts, or new filters beyond adding Noble to the existing ones.
- A pending or in-flight transfer state. The contract has no room for it.
- USD or historical price data.
- Extending any node's block store to deepen the backfill window.
- Indexing non-IBC activity, IBC packet types other than fungible token transfers, or chains beyond the four.
- Authentication, rate limiting, and multi-tenancy.

## Dependencies / Assumptions

- All four nodes are operator-controlled and reachable: `tc-rpc`, `osmo-rpc`, `axelar-rpc`, `noble-rpc` under `luncgoblins.com`. All report `tx_index: on`.
- Node retention windows are as measured on 2026-08-05 and rise continuously. Every day before backfill starts costs a day of reachable Terra Classic history.
- Newest-first ordering is inferred from the dashboard's UX, not observable from the frontend code — the grids only append pages and never assert an order. If the original API sorted differently, only presentation is affected.
- Transfers history is bounded by the shallowest counterparty chain, so the Transfers view is meaningfully deep only back to 2025-12-18 while the Transactions view reaches ~16 months on Terra Classic. Accepted; the gap closes as time passes.
- `denom` values on Axelar-routed assets (`weth-wei`, `wbnb-wei`, `wbtc-satoshi`) arrive as trace paths and must survive to the response unmodified for `coinConfigForDenom` to resolve icons.
- Deployment target and Postgres hosting are unestablished.
- The original indexer correlated packets with a continuous JOIN at query time and saw database load grow heavily with history. This is operator recollection of the lost system, not a measurement that can be reproduced, but it is direct evidence against query-time correlation.

## Outstanding Questions

**Resolve before planning**

- Where does this run, and where does Postgres live? Sizing the backfill and choosing a chunking strategy depends on whether the indexer sits next to the nodes or elsewhere.
- Does `https://ibc-api.luncgoblins.com` stay the public base URL, and is the DNS/TLS path still under your control? `API_URL` is hardcoded in `src/lib/config.ts` with no environment override.

**Deferred to planning**

- Whether the API server and the indexer worker are one process or two.
- Decoding strategy for transaction bytes and packet data — which proto tooling, and how much is needed given events carry most of the required fields.
- Index and partitioning strategy for the legs table, which is the largest and the one three endpoints read.
- How far ahead of the cursor the live tailer polls, and reorg handling depth.
- Whether `initiated` and `completed` are stored as timestamps or as block heights with a join.

## Sources / Research

- `src/lib/queries.ts` — response type declarations and query param construction for all four endpoints.
- `src/lib/config.ts` — `API_URL`, `CHAINS`, `DENOMS`, `RELAYERS` including the relayer address sets that drive the `relayers` param.
- `src/lib/utils.ts` — `dateRangeToTimestamps` (seconds, local midnight), `baseDenom`, `coinConfigForDenom`.
- `src/components/TransfersDataGrid.tsx`, `src/components/TransactionsDataGrid.tsx` — pagination accumulation, filter wiring, `SELECTABLE_CHAINS`.
- `src/components/BinnedTransactions.tsx` — the 30-bucket assumption.
- `src/components/TransactionTypesPies.tsx` — lowercase `type` values and string `count`.
- `src/components/NavigateExplorerButton.tsx` — chain ID used as `CHAINS` lookup key.
- Node `/status` responses captured 2026-08-05, source of the retention windows in R14.
