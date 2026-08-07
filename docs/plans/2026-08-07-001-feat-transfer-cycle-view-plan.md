---
title: "feat: Add the packet transfer cycle view"
type: feat
date: 2026-08-07
origin: docs/brainstorms/2026-08-07-transfer-cycle-view-requirements.md
---

# feat: Add the packet transfer cycle view

## Summary

Give every packet a page of its own at a shareable URL, reached from the arrow icon in both grids, showing each hop of its life — transfer, receive, acknowledge or timeout — with chain, signer, fee, channel, sequence, explorer link, and curated relayer identity. Hops the indexer does not hold render as explicit states rather than vanishing, which makes in-flight packets visible for the first time. The sender's own transfer fee, currently decoded and discarded, is captured into a table of its own so it can never reach a relaying-fee total, and history is recovered by re-deriving from the archive.

## Problem Frame

A packet lives across two chains and up to four transactions, and nothing joins them for a reader. The arrow icon opens one explorer at one transaction; the counterparty hop sits on another chain, under another hash, in another explorer, with no way back. Anyone curious about a transfer they can see has to reconstruct the rest by hand from the channel and sequence.

The correlation is already in the database. `transfers` holds the lifecycle, `relay_legs` each relayed message, `packet_sends` the user-initiated side, `relay_txs` the per-transaction cost, and `channel_peers` the topology that connects a channel pair to its chains. What is missing is a read path that assembles them and a surface that shows the result.

One field genuinely is not stored. `decodeFee` in `server/src/decode/events.ts` returns `null` for a user-initiated transfer on purpose, because attributing the sender's cost to a relayer would corrupt every relaying-fee total. That reasoning holds; what changes is where the value lands, not whether the exclusion stands.

The work is bounded by being informational rather than diagnostic (see origin: `docs/brainstorms/2026-08-07-transfer-cycle-view-requirements.md`). Nothing here retries, clears, or acts on a packet.

---

## Requirements

Requirements trace to `docs/brainstorms/2026-08-07-transfer-cycle-view-requirements.md`; origin IDs are cited where the mapping is not one-to-one.

**Cycle page**

- R1. A packet has a stable, shareable URL that renders the page on a cold load, without first visiting a tab. (origin R1)
- R2. The page renders one packet's hops in lifecycle order, each showing chain, signing address, fee in native token, channel, sequence, and a link to that chain's explorer. (origin R2, R3)
- R3. A hop whose signer is in `RELAYERS` shows that relayer's name and avatar; an address absent from the list shows as an address. (origin R4)
- R4. The page states the packet's overall state — acknowledged, timed out, or in flight — with its amount and denomination. (origin R5)
- R5. Absent hops render with a reason: pending while in flight, or not indexed when the hop's chain or the send falls outside what is indexed. (origin R6)
- R6. The page offers a way back to the tab it was opened from. (origin R7)

**Entry points**

- R7. The arrow icon on every row of both grids opens that row's packet page, and no grid retains a direct explorer link. (origin R8, R10)
- R8. A Transactions-tab row resolves to the same packet page as the corresponding Transfers-tab row. (origin R9)

**Read API**

- R9. One endpoint returns everything the page renders, for a packet identified from either end of its channel pair. (origin R11)
- R10. The endpoint distinguishes a missing send, a missing terminal leg, and an unresolvable counterparty, so the page states a reason rather than inferring one. (origin R12)
- R11. A key matching nothing returns not-found, which the page renders as such rather than as an empty cycle. (origin R13)

**Sender fee capture**

- R12. A user-initiated transfer transaction's fee, gas, and payer are recorded, with the same tolerance for multi-coin, zero, and empty fees that relayer transactions already have. (origin R14)
- R13. No existing query, rollup, or endpoint that reports relaying cost can include a sender fee. `/api/v1/fee_totals` and `/api/v1/binned_fees` return identical figures before and after. (origin R15)
- R14. Live derivation captures sender fees from the moment it ships. (origin R16)
- R15. Historical sender fees are recovered from the archive without re-crawling any chain. (origin R17)

---

## Key Technical Decisions

**The packet key is a channel end plus a sequence, and the endpoint accepts either end.** The canonical identity is `(src_chain, src_channel, sequence)`, matching the `transfers` primary key. But a Transactions-tab row cannot always produce it: an acknowledge or timeout leg is observed on the source chain, while a receive leg is observed on the destination, and recovering the source chain from a receive leg requires `channel_peers` to have seen traffic in that direction. Making the endpoint accept whichever end the caller holds removes that dependency from the client entirely, and the unresolvable case degrades into exactly the state the page must render anyway — hops present, send not indexed.

**The page normalizes its own URL.** When the endpoint resolves the source end, the page replaces the URL with the canonical source-end form. Without this, one packet has two URLs and shared links diverge.

**Sender fees live in their own table, not behind a flag on `relay_txs`.** R13 says relaying totals cannot change. A separate table makes that structurally true — `daily_relay_fees`, `/api/v1/fee_totals`, and `/api/v1/binned_fees` read `relay_txs` and physically cannot see the new rows. A discriminator column would make it a rule every present and future query has to remember, and the cost of forgetting is a wrong number in a funding case.

**The backfill resets the `derive` cursor rather than adding an ingestion phase.** The relaying-fee plan needed a new phase because it had to re-download transactions the archive did not hold. This does not: derivation reads the archive offline, and every write on that path is idempotent by construction — `insertLegs`, `insertSends`, and `insertFees` are `ON CONFLICT DO NOTHING ... RETURNING` precisely so a replayed height does not inflate a rollup, and `deriveTransfersForKeys` upserts. Re-deriving from zero is therefore a supported operation that already has its correctness argument, and the cost is time rather than risk.

**Routing is hand-rolled, not a dependency.** Five routes total, no nested layouts, no loaders. `pushState` plus a `popstate` listener inside the existing nav provider is a small addition and matches how the API server refuses a framework for six routes. `nginx.conf` already serves `try_files $uri $uri/ /index.html`, so path URLs need no deployment change.

**The cycle is assembled at read time.** One packet is at most four rows and every join key is indexed — `relay_legs_packet_idx` and `packet_sends_packet_idx` exist for this lookup. A materialized cycle would add a second write path that can drift from the first.

---

## High-Level Technical Design

Directional guidance for review, not implementation specification.

Key resolution. Either end of the channel pair reaches the same packet; only the source end can name the send.

```mermaid
flowchart TB
  IN["/api/v1/packet?chain=&channel=&sequence="]
  IN --> Q{"is this the source end?<br/>(a send or an ack/timeout leg matches)"}
  Q -->|yes| SRC["source end known"]
  Q -->|no| PEER{"channel_peers has<br/>the reverse mapping?"}
  PEER -->|yes| SRC
  PEER -->|no| PART["destination end only<br/>send: not indexed"]
  SRC --> ASM
  PART --> ASM["assemble hops"]
```

Hop assembly. Each hop draws its fee from a different table, which is what keeps sender and relayer cost separate.

```mermaid
flowchart LR
  PS["packet_sends<br/>sender, amount, denom"] --> H1["hop: transfer"]
  TT["transfer_txs<br/>sender's fee"] --> H1
  RL["relay_legs<br/>relayer, chain, tx"] --> H2["hops: receive / ack / timeout"]
  RT["relay_txs<br/>relayer's fee"] --> H2
  H1 --> R["cycle response"]
  H2 --> R
```

Hop states the page must render:

| State | Meaning | Source |
|---|---|---|
| `present` | The hop was indexed | a `relay_legs` or `packet_sends` row |
| `pending` | The packet is in flight and this hop has not happened | no terminal leg, no timeout reached |
| `not_indexed` | The hop happened but is outside what this dashboard indexes | send missing, or counterparty unresolvable |
| `not_applicable` | The hop cannot exist for this packet | acknowledge on a timed-out packet |

---

## Implementation Units

### U1. Decode the sender's transfer fee

**Goal:** Return a fee record for a user-initiated transfer without letting it enter the relayer fee path.
**Requirements:** R12
**Dependencies:** none
**Files:** `server/src/decode/events.ts`, `server/test/decode/fees.test.ts`
**Approach:** `decodeTx` gains a second optional fee output — the same `DecodedFee` shape, tagged or returned under a distinct field so callers cannot confuse the two. Qualification inverts the existing rule: a transaction qualifies as sender spend when it produced at least one send and no leg and no client update. Payer resolution, coin parsing, and the empty-fee tolerance reuse `findFeePayer`, `findAccSeqAddress`, and `parseCoins` unchanged.
**Patterns to follow:** `decodeFee` in the same file, including its comment explaining why the relayer qualification is the whole point of the function; extend that comment rather than replacing it.
**Test scenarios:**
- The `columbus-5.send.single.json` fixture yields a sender fee record with the fixture's payer and fee coins.
- The same fixture yields no relayer fee record, matching current behaviour.
- The batched Osmosis acknowledgement fixture yields no sender fee record.
- A transaction carrying both a send and a leg yields a relayer fee record and no sender fee record, so a self-relayed transfer is never counted twice.
- A transaction carrying only a client update yields no sender fee record.
- A send transaction whose fee attribute is empty yields a zero-amount record rather than being dropped.
- A send transaction with a non-zero result code yields no sender fee record.

### U2. Schema for sender transactions

**Goal:** Add storage that relaying-fee queries structurally cannot reach.
**Requirements:** R12, R13
**Dependencies:** none
**Files:** `server/src/db/migrations/008_transfer_txs.sql`
**Approach:** `transfer_txs` keyed `(chain_id, tx_hash)`, holding height, time, payer, fee coins as JSONB, gas wanted, gas used — mirroring `relay_txs` column for column so the two read identically at the call site. No rollup table: sender fees are read one packet at a time and never aggregated. The migration comment carries the reason the table exists separately, so a future reader does not "simplify" it back into `relay_txs`.
**Patterns to follow:** `server/src/db/migrations/006_relay_fees.sql` — same comment style, same `NUMERIC`/JSONB choices.
**Test scenarios:** `Test expectation: none -- schema only; correctness is exercised by U3 and U9.`

### U3. Persist sender fees in the derive path

**Goal:** Write sender fee rows as segments derive, live.
**Requirements:** R12, R13, R14
**Dependencies:** U1, U2
**Files:** `server/src/db/transferFees.ts`, `server/src/ingest/derive.ts`, `server/test/db/transferFees.test.ts`
**Approach:** A chunked multi-row insert with `ON CONFLICT DO NOTHING`, in the same transaction as the segment's other writes so a segment commits atomically. No `RETURNING`-driven rollup bump, because there is no rollup to keep idempotent. Wire into `deriveSegment` alongside the existing `insertFees` call.
**Patterns to follow:** `insertFees` in `server/src/db/fees.ts` for the insert shape; `deriveSegment` in `server/src/ingest/derive.ts` for transaction boundaries.
**Test scenarios:**
- A batch of sender fee records inserts and reads back with coins, gas, and payer intact.
- Inserting the same records twice leaves one row per transaction.
- A sender fee row for a chain and day does not appear in `daily_relay_fees`.
- A multi-coin sender fee round-trips both coins.
- Deriving a segment containing both a send transaction and a relay transaction writes one row to each table.

### U4. Backfill historical sender fees

**Goal:** Recover sender fees for all archived history without re-crawling.
**Requirements:** R15
**Dependencies:** U3
**Files:** `server/src/db/cursors.ts`, `server/src/ingest/derive.ts`, `docs/` operational note
**Approach:** Expose a supported way to reset the `derive` cursor for a chain so the existing derive loop replays every archived segment. No new phase, no new walk. Before running, verify the idempotency claim holds end to end rather than assuming it: a re-derive over an already-derived range must leave leg counts, fee totals, and transfer rows byte-identical. The operational note records the reset procedure and that it is safe to interrupt, since the cursor commits per segment.
**Execution note:** Prove the no-op re-derive on a populated range before resetting any cursor for real.
**Patterns to follow:** `writeCursor` and `readCursor` in `server/src/db/cursors.ts`; the phase-keyed cursor design from `server/src/db/migrations/004_cursor_progress.sql`.
**Test scenarios:**
- Deriving a range, resetting the cursor, and deriving it again leaves `daily_leg_counts` totals unchanged.
- The same replay leaves `daily_relay_fees` totals unchanged.
- The same replay leaves `transfers` rows unchanged in count and in terminal state.
- The same replay populates `transfer_txs` rows that were absent on the first pass.
- Interrupting a replay mid-range and resuming derives the remaining segments exactly once.

### U5. Packet cycle assembly

**Goal:** Turn a channel end and a sequence into one packet's hops and states.
**Requirements:** R9, R10, R11
**Dependencies:** U2
**Files:** `server/src/db/packets.ts`, `server/test/db/packets.test.ts`
**Approach:** Resolve the given end to the packet's channel pair, using `channel_peers` when the caller supplied the destination end. Read the send, the legs, and both fee tables, then classify each hop into `present`, `pending`, `not_indexed`, or `not_applicable`. Classification is the unit's real content and belongs here rather than in the route handler, so it is testable without HTTP. Return a null-ish result the route can turn into 404 when neither a send nor a leg exists.
**Patterns to follow:** `deriveTransfersForKeys` in `server/src/db/transfers.ts` for packet-key joins; `server/test/db/helpers.ts` for fixture-backed database tests.
**Test scenarios:**
- A fully acknowledged packet keyed from its source end returns transfer, receive, and acknowledge hops, all `present`.
- The same packet keyed from its destination end returns the identical cycle.
- A packet with a send and a receive but no terminal leg marks the acknowledge hop `pending`.
- A timed-out packet marks the receive hop `not_applicable` and returns the timeout hop.
- A receive leg whose counterparty has no `channel_peers` entry returns the receive hop with the transfer hop `not_indexed`.
- A packet whose send carries no fungible payload returns relay hops with the transfer hop `not_indexed`.
- Each relay hop carries the fee from `relay_txs`; the transfer hop carries the fee from `transfer_txs`.
- A relay hop whose transaction predates fee capture returns the hop with a null fee rather than being dropped.
- A key matching no send and no leg returns not-found.
- A sequence that is not a positive integer is rejected before any query runs.

### U6. Packet endpoint

**Goal:** Serve one cycle over HTTP.
**Requirements:** R9, R10, R11
**Dependencies:** U5
**Files:** `server/src/api/routes.ts`, `server/src/api/params.ts`, `server/src/api/server.ts`, `server/test/api/packet.test.ts`
**Approach:** Add `/api/v1/packet` to the `ROUTES` map taking `chain`, `channel`, and `sequence`. Parameter validation extends the existing parsers rather than introducing ad-hoc checks. The handler shape differs from the existing five in one way — it can 404 — so the server's handler contract needs a way to express that without turning every route into a special case.
**Patterns to follow:** `getTransfers` and `getRelayTxs` in `server/src/api/routes.ts`; `parseChain` and `parseLimit` in `server/src/api/params.ts`; the response-shape assertions in `server/test/api/contract.test.ts`.
**Test scenarios:**
- A request for an acknowledged packet returns 200 with hops in lifecycle order.
- A request keyed from the destination end returns the same body as one keyed from the source end.
- A request for an unknown packet returns 404 with an error body, not 200 with empty hops.
- A missing or non-numeric `sequence` returns 400.
- An unknown `chain` returns 400 rather than an empty 200.
- The five existing endpoints' response shapes are unchanged, asserted by the existing contract test.

### U7. Client-side routing

**Goal:** Give the app addressable URLs without adding a router dependency.
**Requirements:** R1, R6
**Dependencies:** none
**Files:** `src/providers/NavProvider.tsx`, `src/components/AppContent.tsx`, `src/components/AppHeader.tsx`
**Approach:** Extend the nav provider from a selected-tab `useState` to a small route state derived from `location.pathname`, with `pushState` on navigation and a `popstate` listener for back and forward. Tab selection becomes navigation to `/`, `/transactions`, `/fees`, `/status`; the packet page is a fifth route. Cold loads read the path on mount, so a pasted URL renders directly. Back from the packet page returns to the tab that was open, which falls out of history rather than needing to be tracked.
**Patterns to follow:** the existing `ROUTED_COMPONENTS` map in `src/components/AppContent.tsx`, which already models routing as a key-to-component lookup.
**Test scenarios:** `Test expectation: none -- no frontend test harness exists in this repo (root package.json has no test script; vitest is server-only). Verify manually: each tab updates the URL; browser back and forward move between tabs; a pasted tab URL cold-loads to that tab; a pasted packet URL cold-loads to the packet page.`

### U8. Packet cycle page

**Goal:** Render one packet's story.
**Requirements:** R2, R3, R4, R5, R6
**Dependencies:** U6, U7
**Files:** `src/components/views/PacketCycleView.tsx`, `src/components/PacketHop.tsx`, `src/lib/queries.ts`, `src/lib/config.ts`
**Approach:** Fetch the cycle by packet key, render a header carrying overall state, amount, and denomination, then one block per hop. Each hop shows chain name and icon from `CHAINS`, signer, fee formatted through `coinConfigForDenom`, channel, sequence, and an explorer link built from `explorerUrlTxLookup`. Relayer identity comes from an address-to-relayer reverse map derived from `RELAYERS`; an unmatched address renders as an address. Non-present hops render their state and reason instead of empty fields. On a resolved source end, replace the URL with the canonical form so shared links converge.
**Patterns to follow:** `src/components/FeesByChain.tsx` for denomination formatting and icon rendering; `src/components/TransfersDataGrid.tsx` for the fetch-and-loading shape; `src/components/LoadingAnimate.tsx` for the loading state.
**Test scenarios:** `Test expectation: none -- no frontend test harness (see U7). Verify manually against a known acknowledged packet, a known timed-out packet, an in-flight packet, a packet whose send is not indexed, and a URL for a packet that does not exist; confirm each hop's explorer link opens the correct transaction on the correct chain.`

### U9. Grid entry points

**Goal:** Make the arrow open the packet page from both tabs.
**Requirements:** R7, R8
**Dependencies:** U8
**Files:** `src/components/NavigateExplorerButton.tsx`, `src/components/TransfersDataGrid.tsx`, `src/components/TransactionsDataGrid.tsx`
**Approach:** The button navigates in-app instead of opening a window. A Transfers row supplies its source end directly. A Transactions row supplies whichever end it observed — source channel for an acknowledge or timeout leg, destination channel for a receive leg — which the endpoint normalizes, so the grid needs no topology knowledge. The component's name no longer describes what it does; rename it rather than leaving a misleading one.
**Patterns to follow:** the existing button styling and the 16px arrow icon, unchanged.
**Test scenarios:** `Test expectation: none -- no frontend test harness (see U7). Verify manually: a Transfers row and the Transactions rows for the same packet all land on one URL; a receive-leg row and an acknowledge-leg row for the same packet agree; no grid retains a direct explorer link.`

---

## Scope Boundaries

**In scope.** The cycle page, in-app routing, both entry points, the read endpoint, sender fee capture with its backfill, and relayer identity resolution.

**Deferred for later** (carried from origin). Anything that diagnoses or acts on a stuck packet: no retry, no clear-packet action, no copyable relayer command, no alerting on long-in-flight packets. The channel-ordering and timeout-height attributes already present in `packet_sends.raw` stay unparsed.

**Outside this product's identity** (carried from origin). The dashboard holds no keys and submits no transactions. Signing, wallet connection for relaying, or a hot key for packet clearing belongs to a different product with a different trust surface.

### Deferred to Follow-Up Work

- A frontend test harness. Standing one up is a larger change than this feature and would dominate its diff; U7 through U9 state manual verification instead.
- USD pricing for the sender's fee. The price cache exists and could serve it; whether one transfer's fee reads better with a USD figure is unresolved (see Open Questions).
- Surfacing sender fees anywhere other than a packet page. The table is written but read by one endpoint only.

---

## Risks and Dependencies

**A full re-derive costs unknown time.** Nobody has measured archive size or derive throughput across the four chains. The operation is interruptible and idempotent, so the risk is duration rather than damage — but it should be measured on one chain before all four are reset.

**The idempotency claim is load-bearing and inferred.** It follows from `ON CONFLICT DO NOTHING ... RETURNING` and from the upsert in `deriveTransfersForKeys`, and the existing tests assert it per-insert. U4 verifies it end to end over a range before any cursor is reset, because a wrong assumption here corrupts the numbers behind the funding case.

**Backfill depth is bounded by the archive, which is bounded by what retention allowed at capture time.** Terra Classic is the shallowest. Packets older than the archive show a transfer hop with no fee, which is the same `not_indexed` presentation the design already carries — but it will be more common on Terra Classic than a reader might expect.

**Routing changes the URL of every tab.** Any existing bookmark to the site root still works; there were no other URLs to break. The `nginx.conf` SPA fallback already covers direct path loads, and the same-origin `/api/` proxy is untouched.

**Renaming `NavigateExplorerButton` touches both grids.** Mechanical, but it is the one change in U9 that can break a build rather than a behaviour.

---

## Open Questions

- **Does the sender's fee get a USD figure?** The server-side price cache could supply it. Native-token-only may read better for a single transfer, where the relaying-fee tab's USD framing exists to total across denominations.
- **How does a well-formed key ahead of the indexer read?** Not-found and not-yet-indexed are different situations. Distinguishing them needs a comparison against the chain's derive cursor, which the endpoint could do cheaply — worth deciding before the 404 copy is written.
- **Does the packet page need a chain-time or elapsed-time display?** The origin doc did not ask for it, and every hop carries a timestamp already. Deferred unless it turns out the page reads as stateless without it.

---

## Sources and Research

- `docs/brainstorms/2026-08-07-transfer-cycle-view-requirements.md` — origin document.
- `server/src/db/migrations/001_init.sql` — `relay_legs`, `packet_sends`, `transfers`, and the packet-correlation indexes.
- `server/src/db/migrations/002_channel_peers.sql` — the topology table that resolves a channel pair to its chains.
- `server/src/db/migrations/006_relay_fees.sql` — why fees are per transaction and why user transfers are excluded.
- `server/src/decode/events.ts` — `decodeFee` and its deliberate `null`; `readTokenPayload` and the non-fungible packet case.
- `server/src/ingest/derive.ts` — `deriveSegment`, its transaction boundary, and the per-segment cursor commit that makes replay safe.
- `server/src/db/fees.ts`, `server/src/db/legs.ts` — the `ON CONFLICT DO NOTHING ... RETURNING` idempotency pattern.
- `server/src/api/server.ts`, `server/src/api/routes.ts` — the route map and the framework-free handler contract.
- `nginx.conf` — the existing SPA fallback and same-origin API proxy.
- `src/providers/NavProvider.tsx`, `src/components/AppContent.tsx` — tab state as `useState`, and routing already modelled as a key-to-component map.
- `src/lib/config.ts`, `src/lib/utils.ts` — `CHAINS`, `DENOMS`, `RELAYERS`, and `coinConfigForDenom`.
- `docs/plans/2026-08-06-001-feat-relaying-fees-plan.md` — prior art for fee capture, and the phase-based backfill this plan deliberately does not repeat.
