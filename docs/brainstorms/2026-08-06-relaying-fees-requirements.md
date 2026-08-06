---
date: 2026-08-06
topic: relaying-fees
---

# Relaying Fees — Requirements

## Summary

Capture the gas each relayer spends submitting IBC relay transactions, store it per transaction alongside the legs already indexed, and surface it in a new "Relaying Fees" dashboard tab with per-chain and per-denom breakdowns, a USD summary across denoms, and a 30-day daily spend chart. Relayer selection matches the Transactions tab. Historical fees are recovered by replaying the ingestion windows the backfill already walked, over whatever history each chain currently holds.

## Problem Frame

Relaying IBC packets costs the relayer real money in gas, paid from their own wallet, and today nothing records it. The operator of this dashboard relays Terra Classic and its counterparties without compensation and is applying for funding to change that. The argument rests on a number nobody can currently produce: how much has been spent, over how long, on which chains. Server and node costs are provable independently; gas is not, because it is scattered across millions of transactions on four chains.

Two properties make this urgent rather than routine. The audience is Terra Classic voters, who must be able to trust a figure without reading code — so every total needs to be traceable to transactions an explorer can confirm. And the evidence is perishable: all four nodes prune by block retention, so the reachable history window slides forward every day, and whatever is not captured is unrecoverable from these endpoints.

Terra Classic bounds what the evidence can show. The `tc-rpc` host load-balances two backends with different retention, and the existing backfill takes the shallower intersection to avoid recording false gaps. Terra Classic therefore reaches back roughly 2.8 months where the deeper backend holds about 16 — on the one chain whose history the funding case is about. Fee capture inherits that floor.

## Key Decisions

**"Relaying fee" means gas paid by the relayer, not ICS-29 revenue.** The claim being evidenced is cost borne, so the figure is what left the relayer's wallet. The tx-level `tx` event carries a `fee` attribute on all four chains, so this requires no protobuf decoding of transaction bytes.

**A fee is a property of a transaction, not of a leg.** A relay transaction routinely bundles several packet messages under one fee — the repository's own `server/test/fixtures/osmosis-1.ack.batched.json` is such a transaction. Attaching the fee to `relay_legs` rows would count the same spend once per packet and inflate every total.

```mermaid
flowchart TB
  TX["one relay transaction<br/>one fee: 50432uosmo"]
  TX --> L1["leg: ack seq 1041"]
  TX --> L2["leg: ack seq 1042"]
  TX --> L3["leg: ack seq 1043"]
  L1 --> W["fee stored per leg<br/>total: 151296uosmo — wrong"]
  L2 --> W
  L3 --> W
  TX --> C["fee stored per transaction<br/>total: 50432uosmo — correct"]
```

**Persist the whole transaction-level record, not just the fee.** Fee, gas wanted, gas used, and payer all arrive in the same payload. Recording the transaction as a first-class row that legs reference means the ~2M-transaction download is paid once ever; a later question about gas efficiency or overpayment becomes a query rather than another crawl.

**Historical fees come from replaying ingestion windows, not from fetching transactions by hash.** The two paths download identical bytes; only the request count differs. Windowed search returns 100 transactions per request against roughly 2M individual lookups. Per-hash fetch remains the right tool for repairing individual missed transactions later, not for bulk recovery.

**The enrichment pass is a separate ingestion phase, not a re-run of the existing one.** `chain_cursors` is keyed on `(chain_id, phase)`, so a new phase value yields an independent, resumable, restartable backfill that runs alongside live tailing without disturbing the leg cursor.

**Chain depth is taken as it stands.** `RPC_COLUMBUS_5` stays pointed at `tc-rpc.luncgoblins.com` and the conservative coverage probe keeps Terra Classic at the shallower backend's floor. Fees are captured for the history that already exists rather than widening it first, and chains keep asymmetric depth.

**USD is computed at current spot price, per denom.** Native per-denom amounts are the stored truth and are always displayed. USD is a derived presentation layer, recomputed from current prices, which keeps a single number available for the funding case without maintaining a historical price series. The headline total therefore drifts with the market.

**The relayer set stays curated.** The selector reads `RELAYERS` in `src/lib/config.ts` exactly as the Transactions tab does. Relayers absent from that list aggregate anonymously into "All Relayers".

## Requirements

**Fee capture**

- R1. Every ingested relayer transaction records its fee amount, fee denomination, gas wanted, gas used, fee payer, chain, height, and time. A transaction counts as a relayer transaction when it carries a packet leg or a client update; a transaction whose only IBC content is a user-initiated transfer does not.
- R2. A transaction's fee is stored once, regardless of how many legs that transaction carries.
- R3. Fee capture handles multi-coin fees, zero fees, and an absent or empty fee value without dropping the transaction. Noble emits both `0uusdc` and an empty fee string in the existing fixtures.
- R4. The fee payer is resolved on all four chains. Osmosis emits no `fee_payer` attribute but does emit `acc_seq` as `<address>/<sequence>`, from which the payer is recoverable.
- R5. Live tailing captures fees from the moment it ships, so the unrecorded window stops growing while historical recovery runs.

**Historical recovery**

- R6. A resumable enrichment pass recovers fees for all history already reachable per chain, replaying ingestion windows rather than fetching transactions individually.
- R7. The enrichment pass runs independently of leg ingestion and can be stopped and restarted without losing progress or re-doing completed ranges.
- R8. Windows the enrichment pass cannot complete are recorded rather than skipped silently, matching how `ingest_gaps` already treats unreachable leg ranges.

**API**

- R9. An endpoint returns fee totals grouped by chain and denomination, filtered by relayer set and by time range.
- R10. An endpoint returns daily fee totals for the last 30 days, filtered by relayer set, zero-filled so quiet days appear as zero rather than as absent points.
- R11. Fee aggregate endpoints are served from a rollup rather than by scanning transaction history on each request, consistent with how `daily_leg_counts` backs the existing aggregate endpoints.
- R12. Relayer filtering accepts the same relayer-set encoding the existing `relay_txs`, `binned_txs`, and `amount_txs` endpoints use, so "all relayers" is expressed identically across the API.

**Dashboard**

- R13. A "Relaying Fees" tab appears in the navigation alongside IBC Transfers, Transactions, and Index Status.
- R14. The tab carries the same relayer selector component as the Transactions tab, driven by the same selection state.
- R15. The page shows a summary total in USD across all denominations and chains for the current selection.
- R16. The page shows a per-chain breakdown giving, for each chain, the native amount per denomination and its USD equivalent.
- R17. The page shows daily USD spend over the last 30 days as a chart, following the presentation of the existing binned transactions chart.
- R18. Native per-denomination amounts are always visible, never replaced by USD alone.
- R19. The USD figure is captioned with the valuation date, so a reader understands the number reflects today's prices rather than prices at the time of spend.
- R20. Amounts render using the existing denomination metadata in `src/lib/config.ts` for symbol, decimals, and icon. Denominations absent from that metadata still render, using the raw denomination string.
- R22. The page states that the figure covers successful relay activity, so a reader does not mistake it for a complete accounting of what relaying cost.

**Configuration**

- R21. The LuncGoblins relayer entry gains its Noble address, `noble1k5pp46xyhu4w9sa6dlzjs5yaw9py078derr7cv`, so Noble spend attributes correctly instead of reading zero.

## Acceptance Examples

- AE1. Batched transaction counted once.
  - **Covers R2.**
  - **Given** a relay transaction carrying three acknowledgement legs and one fee of `50432uosmo`.
  - **When** fee totals are computed for its payer on Osmosis.
  - **Then** the contribution is `50432uosmo`, not `151296uosmo`.

- AE2. Absent fee value.
  - **Covers R3.**
  - **Given** a Noble transaction whose `tx` event carries `fee` as an empty string.
  - **When** it is ingested.
  - **Then** the transaction is recorded with a zero fee and its legs remain intact.

- AE3. Osmosis payer attribution.
  - **Covers R4, R21.**
  - **Given** an Osmosis relay transaction emitting `acc_seq` as `osmo1p7d8mnjttcszv34pk2a5yyug3474mhff4twwa6/3145171` and no `fee_payer`.
  - **When** its fee is attributed.
  - **Then** the payer is `osmo1p7d8mnjttcszv34pk2a5yyug3474mhff4twwa6`.

- AE4. Chain with no spend for the selection.
  - **Covers R16.**
  - **Given** a selected relayer that has never relayed on Axelar.
  - **When** the per-chain breakdown renders.
  - **Then** Axelar appears with a zero total rather than being omitted, so the reader can tell "no activity" from "chain missing".

- AE5. Enrichment interrupted mid-range.
  - **Covers R7.**
  - **Given** the enrichment pass is stopped partway through a chain.
  - **When** it restarts.
  - **Then** it resumes from its committed position without re-processing completed windows and without leaving an unrecorded hole.

## Scope Boundaries

- ICS-29 incentivized-packet fees and any relayer-revenue or net-margin view. This release measures cost only. Whether fee middleware is even active on these channels is unverified.
- A discovered-relayer leaderboard ranking every observed fee payer. The curated selector is the whole relayer set.
- Historical price series and any "valued at time of spend" figure. Native amounts and timestamps are stored, so this can be layered on later without re-crawling.
- Fees paid by end users to initiate transfers. Only relayer-submitted transactions are in scope.
- Extending indexing to chains not already covered, even where the relayer operates there.
- Deepening Terra Classic history by pointing `RPC_COLUMBUS_5` at the deeper backend directly. This would extend both leg and fee history from roughly 2.8 months to roughly 16, and is the single largest lever on how far back the evidence reaches. Deferred, with the cost that the deeper backend's floor rises daily and the unrecovered range is lost permanently.

## Dependencies and Assumptions

- The fee payer of a relay transaction is the relayer. A fee grant would break this attribution; no evidence of feegrant use appears in the current fixtures, and it is not handled.
- A relayer transaction's entire fee is attributable to relaying. A transaction mixing IBC messages with unrelated messages would overstate relaying cost. Assumed rare for relayer-operated accounts.
- Failed relay attempts are not counted. Losing a race to another relayer still costs a fee, but no failed transaction appears in these endpoints' transaction index, so the fee is unreachable without fetching block results per height — the cost the ingestion design exists to avoid.
- The USD summary depends on an external price source for LUNC, OSMO, AXL, and USDC. Source, refresh cadence, and behaviour when it is unavailable are unresolved.
- The totals are a floor on the relayer's true spend, not a complete accounting. Three things bound it: only four chains are indexed, each reaches back only as far as its node retains, and failed attempts are invisible.
- Nothing below a node's pruning floor is recoverable. Probing below `earliest_block_height` returns zero results on Axelar and Noble and errors on Osmosis; the transaction index does not outlive the block store on these endpoints.

## Outstanding Questions

**Deferred to planning**

- Which price source to use and how often to refresh it.
- Whether the daily chart aggregates from the same rollup as the per-chain totals or a separate one.
- Whether leg queries join to the transaction record or denormalize what they need from it.
- Whether the enrichment pass should verify itself against known legs per window, which would let it distinguish a pruned backend from a genuinely quiet range.

## Sources and Research

Measured against the live endpoints on 2026-08-06.

Retention at the time of measurement:

| Endpoint | Earliest height | Latest height | Notes |
|---|---|---|---|
| `tc-rpc` (`pumpfun`) | 22,883,439 | 29,825,398 | ~16 months at 6s blocks; not used |
| `tc-rpc` (`puya`) | 28,615,779 | 29,825,398 | ~2.8 months; the effective cap |
| `osmo-rpc` | 50,875,141 | 67,937,431 | single backend |
| `axelar-rpc` | 26,141,942 | 32,675,325 | single backend |
| `noble-rpc` | 50,609,080 | 56,375,797 | single backend |

Relay transaction density, sampled over 2000-block windows (`MsgRecvPacket` plus `MsgAcknowledgement`): Osmosis 189, Noble 55, Axelar 25. Extrapolated across each node's retention this is on the order of 2M relay transactions already indexed — the figure that makes per-hash recovery impractical and windowed replay the workable path.

Fee attributes confirmed present in `server/test/fixtures/`: `18452874uluna` on Terra Classic, `27680uosmo` on Osmosis, `4495uaxl` on Axelar, and both `0uusdc` and an empty value on Noble. Osmosis fixtures carry `fee` and `acc_seq` but no `fee_payer`.

Relevant code:

- `server/src/db/migrations/001_init.sql` — existing schema, including the `(chain_id, phase)` cursor key the enrichment pass reuses and the `daily_leg_counts` rollup pattern the fee rollup follows.
- `server/src/decode/events.ts` — event decoding, including the existing `findFeePayer` helper and the signer-resolution logic.
- `server/src/rpc/queries.ts` — windowed transaction search and the coverage probe that sets each chain's floor.
- `server/src/api/routes.ts` — endpoint patterns, relayer-set filtering, and the zero-filled 30-day aggregate.
- `src/lib/config.ts` — chain, denomination, and relayer metadata.
- `src/providers/NavProvider.tsx` — navigation entries.
- `src/components/views/RelayTxsView.tsx` and `src/components/RelayerSelector.tsx` — the view composition and selector the fees page mirrors.
