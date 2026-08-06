---
title: "feat: Add relaying fees capture, API, and dashboard"
type: feat
date: 2026-08-06
origin: docs/brainstorms/2026-08-06-relaying-fees-requirements.md
---

# feat: Add relaying fees capture, API, and dashboard

## Summary

Capture the gas each relayer pays per transaction, store it as a first-class transaction record alongside the legs already indexed, and serve it through two new endpoints into a "Relaying Fees" dashboard tab. Historical fees are recovered by a second ingestion phase that replays the same height windows under its own cursor, reusing the existing walk machinery rather than duplicating it.

## Problem Frame

Relaying costs real money in gas and nothing records it. The dashboard operator relays Terra Classic and its counterparties without compensation and needs a durable, checkable answer to "how much has this cost you" — for a funding case whose readers are Terra Classic voters, not engineers.

The data is reachable but discarded. `processWindow` in `server/src/ingest/orchestrator.ts` already fetches whole transactions, and every one carries a `tx` event with a `fee` attribute. `decodeTx` reads packet events out of that payload and drops the rest, so the fee was in memory and never persisted. Live capture is therefore a small extension; historical recovery means paying the download again.

Two properties shape the design. Fees are per transaction while legs are per message — `server/test/fixtures/osmosis-1.ack.batched.json` is one transaction carrying several acknowledgements under one fee — so a fee column on `relay_legs` would multiply-count spend. And the reachable window slides forward daily as nodes prune, so the enrichment pass is a race whose losses are permanent.

---

## Requirements

Requirements trace to `docs/brainstorms/2026-08-06-relaying-fees-requirements.md`; origin IDs are cited where the mapping is not one-to-one.

**Capture**

- R1. A relayer transaction's fee, gas wanted, gas used, and payer are recorded once per transaction, independent of how many legs it carries. (origin R1, R2)
- R2. A transaction counts as relayer spend when it carries a packet leg or a client update. A transaction whose only IBC content is a user-initiated transfer does not. (origin R1)
- R3. Fee parsing handles multi-coin fees, zero fees, and an absent or empty fee value without dropping the transaction. (origin R3)
- R4. The payer resolves on all four chains, including Osmosis, which emits no `fee_payer` attribute. (origin R4)
- R5. Live tailing records fees from the moment it ships. (origin R5)

**Historical recovery**

- R6. A separate ingestion phase recovers fees across each chain's reachable history by replaying height windows, and resumes from its committed position after a stop. (origin R6, R7)
- R7. The fee phase reuses the existing cursor, window-sizing, bisection, and gap-recording behaviour rather than reimplementing it. (origin R8)
- R8. The fee phase runs without disturbing the leg phase's cursor or the existing `/status` output.

**Pricing**

- R9. USD values derive from a server-side price cache refreshed on a timer. No browser request reaches a price provider, and no API request reaches one synchronously.
- R10. A stale or unavailable price leaves native amounts intact and marks the USD figure unavailable rather than rendering a wrong or zero total.

**API**

- R11. An endpoint returns fee totals grouped by chain and denomination, filtered by relayer set and time range, with native amount and USD equivalent. (origin R9, R16, R17)
- R12. An endpoint returns 30 days of daily USD fee totals, filtered by relayer set, zero-filled. (origin R10)
- R13. Both endpoints are served from a rollup, not by scanning transaction history per request. (origin R11)
- R14. Relayer filtering uses the existing comma-joined address encoding, where present-but-empty means no filter. (origin R12)

**Dashboard**

- R15. A "Relaying Fees" tab appears in the navigation and carries the same relayer selector as the Transactions tab. (origin R13, R14)
- R16. The page shows a USD summary across all chains and denominations for the current selection, captioned with its valuation date. (origin R15, R19)
- R17. The page shows a per-chain breakdown with native amount per denomination and its USD equivalent, including chains with no spend. (origin R16)
- R18. The page shows daily USD spend over the last 30 days as a chart. (origin R17)
- R19. Native amounts are always visible and never replaced by USD alone. (origin R18)
- R20. The page states that the figure covers successful relay activity. (origin R22)
- R21. Amounts render via the existing denomination metadata, falling back to the raw denomination string when absent. (origin R20)

**Configuration**

- R22. The LuncGoblins relayer entry carries its Noble address, `noble1k5pp46xyhu4w9sa6dlzjs5yaw9py078derr7cv`. (origin R21)

---

## Key Technical Decisions

**Fee lives on a new transaction table, not on `relay_legs`.** A fee is a property of a transaction. `relay_legs` is keyed `(chain_id, tx_hash, msg_index)`, so a fee column would repeat per message and any `SUM` would overcount by the batching factor. A `relay_txs` table keyed `(chain_id, tx_hash)` makes the grain explicit and lets legs reference it.

**Fee coins are stored as a JSON array on the transaction row; the rollup expands them.** Multi-coin fees are legal and rare. A child table would add a join to every rebuild for a case that is almost always a single coin. Expansion happens at rollup-build time, which is already the only place denomination grouping matters.

**Qualification happens at decode time, not at query time.** The ingester searches four IBC actions, one of which is `MsgTransfer` — user sends, not relaying. The decoder decides whether a transaction is relayer spend and only qualifying transactions produce a fee record. Deferring this to the read path would leave a table whose `SUM` is wrong by default.

**Client updates are added to the searched actions.** Relayers pay to keep light clients fresh even with no packets to deliver. Sampling a 2000-block Osmosis window: 205 transactions carry a client update, 218 carry a packet message, and 18 are update-only — about 8% of relayer transactions, invisible today. Adding the action roughly doubles search pagination during enrichment for that 8%.

**Failed transactions are out of reach and the page says so.** A lost race still costs a fee. No failed transaction appeared in any sample — neither action-filtered nor an unfiltered height-range search — so recovering them would mean per-height block fetches, the cost the whole ingestion design avoids. The figure is labelled as covering successful relay activity.

**The window walk is extracted so both phases share it.** `backfillChain` currently interleaves coverage probing, cursor management, window sizing, bisection, and gap recording with the leg-specific `processWindow`. The fee phase needs all of the former and none of the latter. Extracting the walk and injecting the per-window processor avoids a second copy of the bisection logic, which is the subtlest code in the ingester.

**Prices are cached in Postgres and refreshed by a background timer.** The existing architecture holds that no request touches an external service on the read path. A price provider is an external service. CoinGecko's free tier answers all denominations in one unauthenticated call, verified returning LUNC, OSMO, AXL, USDC, and USTC together.

**Terra Classic's price id is `terra-luna`, not `terra-luna-2`.** `terra-luna` is Luna Classic; `terra-luna-2` is the post-fork chain. Getting this wrong silently inflates the headline by orders of magnitude.

---

## High-Level Technical Design

Two ingestion phases over one shared walk, writing to separate tables under separate cursors:

```mermaid
flowchart TB
  RPC["Chain RPC<br/>tx_search over height windows"]
  WALK["shared window walk<br/>cursor · sizing · bisection · gaps"]
  RPC --> WALK

  WALK -->|phase: backfill| LP["leg processor"]
  WALK -->|phase: fees| FP["fee processor"]

  LP --> LEGS[("relay_legs<br/>packet_sends<br/>transfers")]
  FP --> RTX[("relay_txs")]
  RTX --> ROLL[("daily_relay_fees")]
  PRICE["price poller"] --> PX[("denom_prices")]

  ROLL --> API["fee endpoints"]
  PX --> API
  API --> UI["Relaying Fees tab"]
```

Whether a fetched transaction counts as relayer spend:

```mermaid
flowchart TB
  T["fetched transaction"] --> C{"carries a packet leg<br/>or a client update?"}
  C -->|no| SKIP["not relayer spend<br/>(user transfer)"]
  C -->|yes| REC["record fee once<br/>per transaction"]
```

---

## Implementation Units

### U1. Decode transaction-level fee, gas, and payer

**Goal:** Turn an `RpcTx` into an optional fee record, deciding whether the transaction is relayer spend.
**Requirements:** R1, R2, R3, R4
**Dependencies:** none
**Files:** `server/src/decode/events.ts`, `server/src/rpc/queries.ts`, `server/test/decode/fees.test.ts`
**Approach:** Add a `DecodedFee` shape alongside `DecodedLeg`/`DecodedSend` and return it from `decodeTx`. Qualification is "produced at least one leg, or the transaction contains a client-update message". Parse the `tx` event's `fee` attribute as a coin list; fall back to the `acc_seq` prefix for the payer where `fee_payer` is absent. Add the client-update action to `IBC_ACTIONS`.
**Patterns to follow:** the existing `findFeePayer` and `signersByMsgIndex` helpers in the same file; coin-string parsing mirrors how `readTokenPayload` handles denomination and amount separation.
**Test scenarios:**
- A single-leg acknowledgement on Axelar yields one fee record of `4495uaxl` with the fixture's payer.
- Covers AE1. The batched Osmosis acknowledgement fixture yields exactly one fee record of `50432uosmo` despite carrying several legs.
- Covers AE3. The Osmosis fixture, which has no `fee_payer`, resolves its payer from the `acc_seq` prefix.
- Covers AE2. The Noble acknowledgement fixture, whose `fee` is an empty string, yields a record with zero fee rather than being dropped.
- The Noble receive fixture's `0uusdc` yields a zero-amount record with denomination preserved.
- A synthetic multi-coin fee string yields two coins with correct denominations and amounts.
- A transaction whose only IBC content is a transfer send yields no fee record.
- A transaction carrying only a client update yields a fee record.
- A transaction with a non-zero result code yields no fee record, matching existing leg behaviour.

### U2. Schema for transaction fees, rollup, and prices

**Goal:** Add the tables the rest of the work writes to.
**Requirements:** R1, R9, R13
**Dependencies:** none
**Files:** `server/src/db/migrations/006_relay_fees.sql`
**Approach:** `relay_txs` keyed `(chain_id, tx_hash)` holding height, time, payer, fee coins as JSONB, gas wanted, and gas used. `daily_relay_fees` keyed `(day, chain_id, payer, denom)` holding summed amount and transaction count. `denom_prices` keyed by denomination holding USD value and fetch time. Index `daily_relay_fees` on payer and on day, mirroring `daily_leg_counts`.
**Patterns to follow:** `server/src/db/migrations/001_init.sql` — the same comment style explaining why each index exists, and `NUMERIC(78,0)` for on-chain amounts.
**Test scenarios:** `Test expectation: none -- schema only; correctness is exercised by U3 and U7.`

### U3. Persist fees and maintain the rollup

**Goal:** Write fee records and bump the daily rollup idempotently.
**Requirements:** R1, R5, R13
**Dependencies:** U1, U2
**Files:** `server/src/db/fees.ts`, `server/src/db/rollups.ts`, `server/src/ingest/orchestrator.ts`, `server/test/db/fees.test.ts`
**Approach:** Chunked multi-row insert with `ON CONFLICT DO NOTHING RETURNING`, so only genuinely inserted rows bump the rollup — the property that makes replaying a height safe. Rollup bumping expands the fee JSON per denomination. Wire the fee write into `processWindow` inside the existing transaction so a window commits atomically. Add a rebuild function recomputing `daily_relay_fees` from `relay_txs`.
**Patterns to follow:** `insertLegs` and `bumpRollups` in `server/src/db/legs.ts` and `server/src/db/rollups.ts` — including `rebuildRollups`, whose equality with the incremental result is the rollup's correctness argument.
**Test scenarios:**
- Inserting a batch of fee records returns only the rows that were new.
- Replaying the same window twice leaves rollup totals unchanged.
- A transaction with a two-coin fee produces two rollup rows for the same day, chain, and payer.
- A zero-amount fee produces a rollup row with zero amount and a transaction count of one, not an absent row.
- The rebuild function reproduces the incrementally maintained totals exactly.
- Fees from two payers on the same chain and day stay in separate rollup rows.

### U4. Extract the shared window walk

**Goal:** Separate the walk from the leg-specific processing so a second phase can reuse it.
**Requirements:** R7
**Dependencies:** U3 — both restructure `server/src/ingest/orchestrator.ts`, so landing the fee write first avoids a conflicting refactor
**Files:** `server/src/ingest/orchestrator.ts`, `server/test/ingest/orchestrator.test.ts`
**Approach:** Parameterise the walk by cursor phase and by a per-window processor function. Coverage probing, floor resolution, window sizing, bisection on source failure, gap recording, and progress sampling stay in the walk. The existing leg behaviour becomes one processor passed in. No behavioural change intended.
**Execution note:** Characterization-first — the bisection and gap-recording paths are the subtlest code in the ingester, so lock current behaviour with tests before restructuring.
**Patterns to follow:** the existing `BackfillDeps` injection shape, which already parameterises client construction for tests.
**Test scenarios:**
- The leg phase produces identical cursor advancement and gap records before and after extraction, over a stubbed transport.
- A source failure mid-window still bisects to the isolation floor and records only the unreadable sub-range.
- A database failure still propagates rather than being recorded as a gap.
- Window sizing still widens on sparse results and narrows on dense ones.
- A processor that writes nothing still advances the cursor across quiet windows.

### U5. Fee enrichment phase

**Goal:** Recover fees across each chain's reachable history under its own cursor.
**Requirements:** R6, R7, R8
**Dependencies:** U3, U4
**Files:** `server/src/ingest/fees.ts`, `server/src/ingest/pipeline.ts`, `server/src/config/env.ts`, `server/test/ingest/fees.test.ts`
**Approach:** A fee-only window processor that fetches the same actions, decodes fees, and writes them without touching legs, sends, or transfers. Runs under cursor phase `fees` so it resumes independently. Supervised per chain alongside the leg phase, with the same restart-with-backoff behaviour. Gate it behind a config flag so the pass can be paused without stopping ingestion.
**Patterns to follow:** `superviseChain` in `server/src/ingest/pipeline.ts` for per-chain supervision and backoff; `readCursor`/`writeCursor` phase keying.
**Test scenarios:**
- The fee phase advances only its own cursor, leaving the leg cursor untouched.
- Stopping and restarting mid-range resumes at the committed boundary without reprocessing completed windows.
- Covers AE5. An interrupted run leaves no unrecorded hole between the committed cursor and the resumed position.
- A window whose transactions are already recorded produces no rollup change.
- A failing chain restarts on its own without stalling the others.
- `/status` output is unchanged by the presence of a second cursor phase.

### U6. Price cache and poller

**Goal:** Keep current USD prices in Postgres for the denominations fees are paid in.
**Requirements:** R9, R10
**Dependencies:** U2
**Files:** `server/src/prices/coingecko.ts`, `server/src/prices/poller.ts`, `server/src/config/denoms.ts`, `server/src/main.ts`, `server/test/prices/coingecko.test.ts`
**Approach:** A denomination-to-provider-id map in config, a fetch that requests all ids in one call, and a timer that refreshes on an interval and writes to `denom_prices`. A failed fetch logs and leaves the previous values in place rather than clearing them. The provider base URL and interval are configurable.
**Patterns to follow:** `server/src/config/env.ts` for typed config with named startup errors; `server/src/rpc/schemas.ts` for zod-validated external responses.
**Test scenarios:**
- A well-formed response writes one row per denomination with the fetch timestamp.
- A response missing one requested id leaves that denomination's previous row untouched.
- A non-200 response leaves all previous rows intact and does not throw out of the timer.
- A malformed response body fails schema validation rather than writing garbage.
- The Terra Classic mapping resolves to the Luna Classic identifier, not the post-fork one.
- A second refresh updates values and timestamps in place rather than inserting duplicates.

### U7. Fee endpoints

**Goal:** Serve totals and the daily series from the rollup.
**Requirements:** R11, R12, R13, R14
**Dependencies:** U2, U6
**Files:** `server/src/api/routes.ts`, `server/src/api/server.ts`, `server/test/api/fees.test.ts`
**Approach:** Two handlers registered in the existing route map. Totals group by chain and denomination with an optional time range; the daily series generates 30 days and left-joins the rollup so quiet days are zero. Both join `denom_prices` for the USD column and return the price timestamp so the UI can caption it. A missing price yields a null USD rather than zero.
**Patterns to follow:** `getBinnedTxs` in `server/src/api/routes.ts` for the zero-filled day series; `parseRelayers` for the present-but-empty convention; the existing string-versus-number typing discipline in the contract tests.
**Test scenarios:**
- Totals for a known rollup fixture return one row per chain and denomination with correct native sums.
- Totals with a relayer filter exclude other payers.
- An empty `relayers` parameter behaves as no filter, matching the existing endpoints.
- A time range excludes rollup days outside it.
- The daily series returns exactly 30 entries with zeros on days that have no spend.
- A denomination with no cached price returns a null USD and a non-null native amount.
- On-chain amounts serialize as strings, matching the existing contract's treatment of large numbers.
- An unknown relayer address returns an empty result rather than an error.

### U8. Relaying Fees dashboard tab

**Goal:** Present the summary, per-chain breakdown, and daily chart.
**Requirements:** R15, R16, R17, R18, R19, R20, R21, R22
**Dependencies:** U7
**Files:** `src/lib/queries.ts`, `src/lib/config.ts`, `src/providers/NavProvider.tsx`, `src/components/AppContent.tsx`, `src/components/views/RelayFeesView.tsx`, `src/components/FeeSummaryCard.tsx`, `src/components/FeesByChain.tsx`, `src/components/BinnedFees.tsx`
**Approach:** Add fetchers and response types beside the existing ones. Register the nav entry and route. The view composes the relayer selector, a summary card, a per-chain breakdown, and the daily chart. Native amounts lead in the breakdown with USD as secondary text; the summary carries its valuation date and the successful-relay-activity note. Chains with no spend render at zero rather than being omitted.
**Patterns to follow:** `src/components/views/RelayTxsView.tsx` for layout and selector placement; `src/components/BinnedTransactions.tsx` for the nivo bar configuration, theming, and tick formatting; `InfoTooltip` for the coverage note.
**Test scenarios:** `Test expectation: none -- the frontend has no test harness and this plan does not introduce one. Verified manually per the checks below.`
**Verification:** With the stack running, the tab renders for both relayer selections; native and USD both appear; the valuation caption shows the price timestamp; the daily chart shows 30 buckets. Covers AE4 — a chain with no spend for the selection shows zero rather than disappearing, since the totals endpoint returns no row for it and the view fills from the chain list.

---

## Scope Boundaries

- ICS-29 incentive fees and any relayer-revenue view.
- A leaderboard of discovered fee payers; the curated selector is the whole relayer set.
- Historical price series and any valued-at-time-of-spend figure. Native amounts and timestamps are stored, so this can be added later without re-crawling.
- Failed-transaction fees. Unreachable through the transaction index on these endpoints.
- Deepening Terra Classic history by repointing the RPC endpoint at the deeper backend.

### Deferred to Follow-Up Work

- Backfilling `relay_txs` for gas-efficiency analysis beyond fees. The columns are captured; no view consumes them yet.
- Self-verification of the fee phase against known legs per window, which would let it distinguish a pruned backend from a genuinely quiet range.

---

## Risks and Dependencies

- **The enrichment pass has a deadline.** Node floors rise daily; whatever the fee phase does not reach is unrecoverable. Sequencing U1 through U5 before the presentation work is deliberate — capture first, display later.
- **Enrichment cost.** Roughly 2M relayer transactions across the four chains, extrapolated from 2000-block samples, with client-update actions roughly doubling search pagination. Expect a long-running pass; the config flag exists so it can be paused.
- **CoinGecko free tier has unpublished rate limits.** One call per refresh for all denominations keeps well within them, but a sustained failure degrades USD to unavailable rather than breaking the page.
- **The USD totals will be small.** A Terra Classic relay costs roughly $0.0009 at current prices. Native LUNC is the figure that carries weight with the intended audience, which is why R19 keeps it primary.
- **U4 is a refactor of the ingester's most delicate code.** Characterization tests before restructuring are the mitigation.

---

## Open Questions

- Price refresh interval. A few minutes is ample for a figure captioned with its valuation date; the exact value is a config default to pick during implementation.
- Whether the per-chain breakdown groups by chain with denominations nested, or presents a flat chain-denomination table. Both satisfy R17; pick against the real data once totals exist.

---

## Sources and Research

Measured against the live endpoints on 2026-08-06.

- Fee attributes confirmed in `server/test/fixtures/`: `18452874uluna` (Terra Classic), `27680uosmo` (Osmosis), `4495uaxl` (Axelar), and both `0uusdc` and an empty string (Noble). Osmosis carries `fee` and `acc_seq` but no `fee_payer`.
- Osmosis 2000-block window at height 67,900,000: 205 transactions carrying a client update, 218 carrying a packet message, 18 update-only.
- Relay transaction density per 2000 blocks: Osmosis 189, Noble 55, Axelar 25 — the basis for the ~2M total estimate.
- No failed transaction appeared in action-filtered or unfiltered height-range searches on Osmosis.
- CoinGecko's unauthenticated `simple/price` returns `terra-luna`, `osmosis`, `axelar`, `usd-coin`, and `terrausd` in one call.

Code the implementation follows:

- `server/src/ingest/orchestrator.ts` — the window walk, bisection, and the transaction boundary a window commits under.
- `server/src/db/legs.ts` and `server/src/db/rollups.ts` — the insert-returning pattern that makes rollups idempotent.
- `server/src/decode/events.ts` — event decoding, signer resolution, and the existing fee-payer helper.
- `server/src/api/routes.ts` — endpoint shape, relayer filtering, and the zero-filled day series.
- `src/components/BinnedTransactions.tsx` and `src/components/views/RelayTxsView.tsx` — chart configuration and view composition the fees tab mirrors.
