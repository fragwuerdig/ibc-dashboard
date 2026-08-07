---
date: 2026-08-07
topic: transfer-cycle-view
---

# Transfer Cycle View — Requirements

## Summary

Clicking the arrow icon on any row of the "IBC Transfers" or "Transactions" tab opens a page telling the story of one packet end to end: the initiating transfer, the receive, and the acknowledgement or timeout. Each hop shows its chain, the address that signed it, the fee it cost in native token, the channel and sequence, a link to that chain's explorer, and the relayer resolved against the curated list with its avatar. The page lives at a shareable URL. Hops the indexer does not have are rendered as explicit states rather than omitted, which makes in-flight packets visible for the first time. The sender's own transfer fee — decoded but deliberately discarded today — is captured into storage that keeps it out of every relaying-fee total, and backfilled by re-deriving from the archive.

## Problem Frame

A packet's life is spread across two chains and up to four transactions, and nothing currently connects them. The arrow icon in both grids opens one explorer at one transaction; the counterparty hop lives on a different chain, under a different hash, in a different explorer, with no link back. Anyone curious about a transfer they can see in the dashboard has to reconstruct the rest by hand, knowing the channel and sequence and how to search by them.

The correlation already exists. `transfers` materialises the lifecycle, `relay_legs` holds each relayed message, `packet_sends` holds the user-initiated side, and `channel_peers` resolves a channel pair back to its chains. What is missing is a read path that assembles them and a surface that shows the result.

This is informational, not diagnostic. The dashboard operator clears channels when a packet is stuck and does not need the dashboard to tell them a packet is stuck. The audience is people who want to see what happened to a transfer — where it went, who moved it, what it cost — the way the IOB IBC dashboard showed it before it was deprecated. Legibility is the goal; completeness of diagnostic signal is not.

## Key Decisions

**The unit is a packet, not a transaction.** The two tabs enter from different objects — Transfers rows are correlated lifecycles, Transactions rows are individual relay legs — but both resolve to the same canonical key `(src_chain, src_channel, sequence)`, which is already the primary key of `transfers`. A leg knows its channel pair and its own chain; `channel_peers` supplies the missing side, so an acknowledge leg observed on `columbus-5` resolves to the same packet as the Transfers row for that transfer.

```mermaid
flowchart LR
  T["IBC Transfers row<br/>src_chain · src_channel · seq"] --> K
  L["Transactions row (a leg)<br/>chain · ports · channels · seq"] --> P["channel_peers<br/>resolves the other side"] --> K
  K["packet key<br/>columbus-5 / channel-1 / 428"] --> V["one cycle page"]
```

**The page has its own URL.** An informational feature whose value is showing someone what happened must be linkable into Telegram or Discord. The app has no routing today — `src/providers/NavProvider.tsx` holds the selected tab in `useState` — so routing is introduced as part of this work.

**The arrow becomes the cycle entry point; explorer links move inside the page.** One affordance per row is kept. The direct jump to Finder or Mintscan is not lost but relocated: the cycle page carries an explorer link for every hop, where today the grid offers one for a single hop.

**The cycle is assembled at read time, not materialised.** One packet is at most four rows, and every join key is already indexed — `relay_legs_packet_idx` and `packet_sends_packet_idx` exist for exactly this lookup. A dedicated endpoint keyed on packet identity avoids widening `transfers` and avoids a second write path that can drift from the first.

**Partial cycles render.** A hop the indexer does not have is shown with its reason — pending, or not indexed because the source chain falls outside the four this dashboard covers, or absent because the packet carries no fungible token payload. Rendering partial state is what lets the page serve in-flight packets, which the Transfers tab cannot: `transfers` is only servable once `result_type IS NOT NULL`.

**The sender's transfer fee is captured, and quarantined.** `decodeFee` in `server/src/decode/events.ts` returns `null` for a user-initiated transfer on purpose, because attributing the sender's cost to the relayer would corrupt every relaying-fee total. That reasoning is correct and stays intact: the sender fee is stored so it can never be summed into `daily_relay_fees` or `relay_txs`, and the Relaying Fees tab is unchanged by this work. History is recovered by re-deriving from the archive rather than re-crawling — `server/src/archive/writer.ts` exists so that "a future question about a field nobody thought to extract is a local re-derive", and this is that question.

**Relayer identity comes from the curated list only.** The reverse map from address to relayer is built from `RELAYERS` in `src/lib/config.ts`, the same source the Transactions tab and the relayer selector use. An address not in that list renders as an address, not as "unknown" — the dashboard has no basis for claiming a relayer is unidentified rather than merely uncurated.

## Requirements

**Cycle page**

- R1. A cycle page exists at a stable, shareable URL derived from the packet key `(src_chain, src_channel, sequence)`. Pasting that URL into a fresh browser renders the same page without first visiting a tab.
- R2. The page renders the hops of one packet in lifecycle order: transfer, receive, then acknowledge or timeout.
- R3. Each present hop shows the chain, the signing address, the fee in native token with its symbol, the channel, the sequence, and the transaction hash linked to that chain's explorer using `explorerUrlTxLookup` from `src/lib/config.ts`.
- R4. Each hop whose relayer address appears in `RELAYERS` shows that relayer's name and avatar. An address absent from the list shows the address.
- R5. The page shows the packet's overall state — acknowledged, timed out, or in flight — and its amount and denomination.
- R6. Absent hops are rendered with an explicit reason rather than omitted: pending when the packet is still in flight, and not indexed when the hop's chain falls outside the indexed set or the packet carries no fungible token payload.
- R7. The page offers a way back to the tab it was opened from.

**Entry points**

- R8. The arrow icon on every row of the "IBC Transfers" tab opens that row's cycle page.
- R9. The arrow icon on every row of the "Transactions" tab opens the cycle page for the packet that leg belongs to, resolving the source chain through `channel_peers` when the leg was observed on the destination side.
- R10. Neither grid retains a direct explorer link; the explorer links live on the cycle page, one per hop.

**Read API**

- R11. A single endpoint returns everything one cycle page renders, keyed on the packet identity, in one request.
- R12. The endpoint answers for packets that have no send row, no terminal leg, or neither, distinguishing those cases in its response so the page can state a reason rather than infer one.
- R13. A packet key that matches nothing returns a not-found response the page renders as such, rather than an empty cycle.

**Sender fee capture**

- R14. The fee, gas wanted, gas used, and payer of a user-initiated transfer transaction are recorded, with the same tolerance for multi-coin, zero, and empty fees that relayer transactions already have.
- R15. Sender fees are stored such that no existing query, rollup, or endpoint that reports relaying cost can include them. `daily_relay_fees`, `/api/v1/fee_totals`, and `/api/v1/binned_fees` return identical figures before and after this change.
- R16. Live ingestion captures sender fees from the moment it ships.
- R17. Historical sender fees are recovered by re-deriving from the archive, without re-crawling any chain.

## Acceptance Examples

**A completed transfer.** Opening the cycle page for `columbus-5 / channel-1 / 428` shows three hops: the transfer on `columbus-5` with the sender's address and the LUNC fee they paid, linked to Finder; the receive on `osmosis-1` with LuncGoblins' name and avatar and the OSMO fee, linked to Mintscan; the acknowledge back on `columbus-5`, linked to Finder. The header states the amount, the denomination, and that the packet was acknowledged.

**An in-flight packet.** A packet sent and received but not yet acknowledged renders both completed hops normally and the acknowledge hop as pending. The Transfers tab does not list this packet at all; the page reached from a Transactions-tab receive leg shows it.

**A timeout.** A timed-out packet shows the transfer hop, no receive hop, and a timeout hop on the source chain with the relayer who submitted it. The header states the packet timed out.

**A leg with no indexed send.** Opening the cycle page from a receive leg on `noble-1` whose packet originated on a chain outside the indexed four shows the receive hop in full and the transfer hop as not indexed, naming the reason. No amount or sender is shown, because none was ever recorded.

**Relaying fees are untouched.** After sender fee capture and backfill, the Relaying Fees tab's per-chain totals, per-denom breakdown, USD summary, and daily chart are unchanged for every relayer and every time range.

## Scope Boundaries

**In scope.** The cycle page, routing to reach it, both entry points, the read endpoint, sender fee capture with its backfill, and relayer identity resolution on the page.

**Deferred for later.** Nothing about diagnosing or acting on a stuck packet: no retry, no clear-packet action, no copyable relayer command, no alerting on packets that have sat in flight too long. The channel-ordering and timeout-height attributes already sitting unparsed in `packet_sends.raw` stay unparsed.

**Outside this feature's identity.** The dashboard does not hold keys and does not submit transactions. Anything that would make it a relayer with a web interface — signing, wallet connection for the purpose of relaying, a hot key for packet clearing — belongs to a different product with a different trust surface.

**Explicitly unchanged.** Every existing tab's filters, aggregates, and totals. Sender fees exist alongside relaying fees and never mix with them.

## Dependencies and Assumptions

- The archive is assumed to hold the transactions whose sender fees are being recovered. Backfill depth is bounded by archive coverage, which is itself bounded by what each chain's retention allowed at capture time — Terra Classic is the shallowest. This has not been measured, so backfill cost and reachable depth are both unknown.
- Amount and fee formatting reuses `DENOMS` in `src/lib/config.ts`, inheriting its behaviour including the ATOM trace-hash entry that names Noble's relaying fees.
- Explorer links inherit `explorerUrlTxLookup` per chain, including the `columbus-5` path segment fixed in `77a5466..f05ab24`.
- The page reflects indexer state, not chain state. A packet shown as in flight may have been acknowledged in a block the indexer has not reached; the page is a view of what has been indexed and should not be read as live chain truth.
- Relayer avatars are the existing static assets referenced by `RELAYERS`; no new avatar sourcing.

## Outstanding Questions

- **Hash routing or path routing.** Hash-based (`/#/packet/...`) needs no server change. Path-based needs an SPA fallback in `nginx.conf` and affects the Docker stack's nginx config. Cleaner URLs against one deployment-config change.
- **Whether the sender fee is shown in USD.** Relay fees have a USD presentation layer at current spot; whether one transfer's fee deserves the same, or reads better as native token only, is unresolved.
- **What the page does with a packet key that is well-formed but ahead of the indexer.** Not-found and not-yet-indexed are different situations and may deserve different copy.

## Sources and Research

- `server/src/db/migrations/001_init.sql` — `relay_legs`, `packet_sends`, `transfers`, and the packet-correlation indexes.
- `server/src/db/migrations/002_channel_peers.sql` — channel-pair to chain resolution, the mechanism that lets a leg resolve its source chain.
- `server/src/db/migrations/006_relay_fees.sql` — why fees are per transaction, and why user transfers are excluded from them.
- `server/src/decode/events.ts` — `decodeFee` and its deliberate `null` for user transfers; `readTokenPayload` and the non-fungible packet case.
- `server/src/archive/writer.ts` — the archive as source of truth and the re-derive path the backfill uses.
- `src/providers/NavProvider.tsx` — tab state as `useState`, the absence of routing.
- `src/components/NavigateExplorerButton.tsx` — the arrow icon's current behaviour.
- `src/lib/config.ts` — `CHAINS`, `DENOMS`, `RELAYERS`.
