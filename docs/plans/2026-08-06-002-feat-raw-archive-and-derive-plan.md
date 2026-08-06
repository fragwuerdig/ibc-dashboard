---
title: "feat: Split ingestion into raw capture and cache derivation"
type: feat
date: 2026-08-06
---

# feat: Split ingestion into raw capture and cache derivation

## Summary

Split per-chain ingestion into two independently-cursored jobs. A capture job walks each chain and writes every IBC transaction it fetches to a raw archive on a mounted disk volume. A derive job reads that archive and rebuilds everything Postgres serves. The archive becomes the single source of truth, so a future feature re-derives locally in hours instead of re-crawling chain history that has since been pruned.

## Problem Frame

Ingestion currently fetches a transaction, extracts three narrow projections from it, and discards the rest. `relay_legs.raw` holds one packet event; `packet_sends.raw` holds one send event; `relay_txs.fee` holds fee coins and gas. The transaction itself — its other events, logs, memos, timeout heights, acknowledgement payloads — is gone the moment the window commits.

Any future question that needs a field outside those projections therefore costs a full re-crawl of roughly two million transactions. And each re-crawl reaches less history than the last, because every node prunes continuously: Terra Classic's usable floor sits under three months back and rises daily. The cost of discarding is not deferred work, it is coverage that cannot be bought back at any price.

This is the same argument the original indexer already accepted one level down. It persists raw event payloads specifically so that a correlation bug is "a re-derive rather than a re-crawl — the only affordable insurance against a perishable, one-shot backfill." That reasoning was applied to events and never extended to transactions.

The timing is forced. The fee recovery pass is about to re-download all two million transactions and keep only the fee. Capturing the raw payload during a download that is already happening is nearly free; capturing it later means paying the download again, against a higher floor.

---

## Requirements

**Capture**

- R1. Every IBC transaction the indexer fetches is written to the archive before any derived row depends on it.
- R2. Capture runs at both ends of a chain's history: the walk back to the node's floor, and continuous head-following. The archive never stops growing while the indexer runs.
- R3. Capture is structurally guaranteed rather than remembered. A future pass over chain data cannot fetch transactions without archiving them.
- R4. Each archived record carries the block time of its transaction, so derivation needs no network access.
- R5. Capture keeps its own cursor and can be stopped and resumed without loss or duplication.
- R6. A height range that cannot be read is recorded as a gap, exactly as ingestion records one today, and capture advances past it.

**Archive durability**

- R7. Segments are committed atomically. An interrupted write leaves no segment a reader would mistake for complete.
- R8. A segment's filename identifies the chain and height range it covers, so a reader can select ranges without opening files.
- R9. Archive writes that fail — disk full, permissions, path missing — stop that chain's capture loudly rather than advancing the cursor over unarchived blocks.
- R10. Re-capturing a height range already archived replaces its segment rather than duplicating or appending to it.

**Derivation**

- R11. The derive job rebuilds legs, sends, transfers, fees, and both rollups from archive segments alone, with no RPC access.
- R12. Derivation covers all archived history, not only ranges captured after this change ships.
- R13. Derivation keeps its own cursor, advancing independently of capture and never past it.
- R14. Derivation is idempotent: re-running a range leaves derived tables and rollup totals unchanged.
- R15. A height range recorded as a capture gap is skipped by derivation rather than stalling it.
- R16. Derivation runs continuously, following the capture cursor as it advances at head.

**Progress and status**

- R17. Per-chain progress is reported for capture and derivation separately, each with its own cursor position, bounds, and catch-up estimate.
- R18. The Index Status page shows both components per chain, so a chain that has captured everything but is still building its cache is visibly distinct from one that has not captured it.
- R19. The existing header indexing warning continues to reflect whether the dashboard's data is complete.

**Migration**

- R20. The fee-specific recovery pass, its cursor phase, and its window processor are removed. Fees are produced by the derive job like every other derived table.
- R21. Existing derived rows survive the transition. Re-deriving over them changes no totals.
- R22. The existing backfill cursor is retired in favour of the two new phases, and a chain that has already backfilled does not re-derive history it has captured no archive for. Where the two disagree, the archive wins once it covers the range.

---

## Key Technical Decisions

**The archive is the source of truth; Postgres is a cache.** Every derived table becomes reproducible from files. This is what makes a future feature a local re-derive instead of a re-crawl, and it is the entire point of the change. It also means Postgres can be dropped and rebuilt without touching a node.

**The fetch moves into the shared walk, and the walk archives before handing anything to a processor.** Today each processor fetches its own transactions, so archiving would be something every future processor must remember to do. Moving the fetch up makes the guarantee structural: there is one place transactions enter the system, and it archives. It also means head-following archives for free, because tailing already reuses the same walk.

**Block times are archived alongside transactions.** `tx_search` returns height but no timestamp; times come from a separate `/blockchain` call, and `attachTimes` in `server/src/db/legs.ts` drops any row whose time is unknown. If the archive stored only transactions, derivation would need network access and would not be a local operation at all. Capture resolves times and writes them into the record.

**Segments are gzipped NDJSON, one record per line, named by chain and height range.** Line-delimited records stream without loading a segment into memory, append naturally during a window, and need no index. Gzip measured roughly half the size of raw JSON on recorded payloads. Naming by range lets the derive job select work by filename alone.

**Segments commit by atomic rename.** A segment is written to a temporary name and renamed into place only once the window is complete. A crash mid-write leaves a temporary file that no reader will select, rather than a truncated segment that looks finished. This is what makes R7 hold without a manifest or checksum.

**Two cursor phases, one walk.** `chain_cursors` is already keyed `(chain_id, phase)`. Capture and derivation take separate phases and advance independently, which is exactly the shape the Index Status page needs to display.

**Derivation never runs ahead of capture.** The derive cursor is clamped to the capture cursor. Deriving a range whose segment is absent would silently produce an empty range and advance past it, permanently losing that history from the cache with no error.

**The fee recovery pass is deleted rather than kept alongside.** It solves a special case of the general problem, using its own cursor phase and its own window processor. Keeping both would leave two paths that write `relay_txs`, with no rule for which wins.

---

## High-Level Technical Design

Ingestion becomes two jobs joined by the archive rather than one pipeline:

```mermaid
flowchart TB
  RPC["Chain RPC"]
  subgraph capture["Capture job — network bound"]
    WALK["shared walk<br/>cursor · sizing · bisection · gaps"]
    FETCH["fetch txs + block times"]
    WRITE["segment writer<br/>gzip NDJSON, atomic rename"]
  end
  ARCH[("archive volume<br/>segments by chain and height")]
  subgraph derive["Derive job — local, no network"]
    READ["segment reader"]
    DEC["decode"]
    WRITEDB["legs · sends · transfers<br/>fees · rollups"]
  end
  PG[("Postgres — cache")]
  API["API"]

  RPC --> WALK --> FETCH --> WRITE --> ARCH
  ARCH --> READ --> DEC --> WRITEDB --> PG --> API
```

The two cursors advance independently, and the gap between them is what the Index Status page must now show:

```mermaid
flowchart LR
  FLOOR["node floor"] --> D["derive cursor"] --> C["capture cursor"] --> H["chain head"]
  D -.->|"cache build backlog"| C
  C -.->|"capture backlog"| H
```

A chain can be fully captured while its cache is still building. Today that state is indistinguishable from "not indexed", which is why one progress bar is no longer enough.

---

## Output Structure

The archive volume, mounted into the indexer:

```text
/archive/
  columbus-5/
    0000022883439-0000022893439.ndjson.gz
    0000022893439-0000022903439.ndjson.gz
    ...
  osmosis-1/
    ...
  axelar-dojo-1/
  noble-1/
```

Heights are zero-padded so lexical order matches numeric order, which lets a directory listing serve as an ordered work queue. Segment boundaries follow the walk's committed windows, so one segment corresponds to one cursor advance.

Each line is one transaction record: the chain, the transaction as the node returned it, and the resolved block time.

---

## Implementation Units

### U1. Archive segment writer

**Goal:** Write and atomically commit gzipped NDJSON segments for a height range.
**Requirements:** R4, R7, R8, R9, R10
**Dependencies:** none
**Files:** `server/src/archive/paths.ts`, `server/src/archive/writer.ts`, `server/src/config/env.ts`, `docker-compose.yml`, `.env.example`, `server/test/archive/writer.test.ts`
**Approach:** A writer opens a temporary file for a chain and height range, streams gzipped lines, and renames into the final path on commit. Path construction and parsing live together so naming stays reversible. An archive root comes from config and is validated as writable at startup rather than on first write. A named volume mounted into the indexer backs it, alongside the existing database volume.
**Patterns to follow:** `server/src/config/env.ts` for typed config with named startup errors; the atomicity intent mirrors the ingester's rule that a cursor never advances past data it claims to cover.
**Test scenarios:**
- A committed segment lands at the expected path for its chain and height range.
- Records round-trip: what is written is what a reader gets back, including block time.
- An interrupted write leaves no file at the final path.
- Committing a range that already has a segment replaces it rather than appending.
- A write to an unwritable directory throws rather than reporting success.
- Heights are zero-padded such that lexical sort matches numeric sort across a width boundary.
- An empty range commits a segment with no records rather than no file, so "captured and quiet" is distinguishable from "not captured".

### U2. Move the fetch into the shared walk

**Goal:** Make the walk fetch transactions and hand them to its processor, so nothing can fetch without the walk knowing.
**Requirements:** R3
**Dependencies:** none
**Files:** `server/src/ingest/orchestrator.ts`, `server/test/ingest/orchestrator.test.ts`
**Approach:** The walk performs the action searches and block-time resolution, then passes the resulting transactions to the processor. Processors stop taking a client. Window sizing continues to use the transaction count, which the walk now owns directly.
**Execution note:** Characterization-first. Bisection, gap recording, and window sizing are the subtlest code here and their behaviour must be identical afterwards; coverage for them landed in `e73c987`.
**Patterns to follow:** the existing processor injection added in `038f29c`, which already parameterises the walk.
**Test scenarios:**
- Cursor advancement, gap records, and window sizing are unchanged for the existing leg behaviour over a stubbed transport.
- A source failure still bisects to the isolation floor and records only the unreadable sub-range.
- A database failure still propagates rather than being recorded as a gap.
- A processor that writes nothing still advances the cursor across quiet windows.
- The walk resolves block times once per window regardless of how many processors would want them.

### U3. Capture job

**Goal:** Walk each chain and archive everything fetched, historically and at head.
**Requirements:** R1, R2, R5, R6
**Dependencies:** U1, U2
**Files:** `server/src/ingest/capture.ts`, `server/src/ingest/pipeline.ts`, `server/test/ingest/capture.test.ts`
**Approach:** A processor that writes the window's transactions to a segment and commits it, under its own cursor phase. Supervised per chain with the existing restart-and-backoff behaviour, and continuing into head-following rather than stopping at head. An archive write failure fails the window so the cursor does not advance past unarchived blocks.
**Patterns to follow:** `superviseChain` in `server/src/ingest/pipeline.ts` for per-chain supervision; the tail loop in the same file for head-following.
**Test scenarios:**
- A historical walk produces one segment per committed window covering the full floor-to-head range with no holes.
- Head-following appends new segments as the chain advances, after the historical walk completes.
- Stopping and restarting resumes at the committed cursor and re-captures no completed range.
- An archive write failure leaves the cursor where it was, so the range is retried rather than skipped.
- An unreadable height range is recorded as a gap and capture continues past it.
- Two chains capture independently; one node being down does not stall the other.
- Transactions matching several action queries are archived once, not once per action.

### U4. Archive segment reader

**Goal:** Enumerate and stream archived records for a height range.
**Requirements:** R8, R11
**Dependencies:** U1
**Files:** `server/src/archive/reader.ts`, `server/test/archive/reader.test.ts`
**Approach:** List a chain's segments, parse their ranges from filenames, and stream records from the segments covering a requested range in height order. Temporary files are ignored. Records are validated at the boundary in the same spirit as RPC responses, so a corrupt line fails visibly rather than producing rows full of nulls.
**Patterns to follow:** `server/src/rpc/schemas.ts` for zod validation at a trust boundary.
**Test scenarios:**
- Segments are returned in height order regardless of directory listing order.
- A requested range spanning several segments streams every record once, in order.
- A temporary file left by an interrupted write is ignored.
- A malformed line fails with a clear error rather than yielding a partial record.
- A range with no segments yields nothing and reports the range as unavailable rather than empty.
- A chain directory that does not exist yet is treated as no segments, not an error.

### U5. Derive job

**Goal:** Rebuild every derived table from the archive, across all history, following capture.
**Requirements:** R11, R12, R13, R14, R15, R16
**Dependencies:** U3, U4
**Files:** `server/src/ingest/derive.ts`, `server/src/ingest/pipeline.ts`, `server/src/db/rollups.ts`, `server/test/ingest/derive.test.ts`
**Approach:** Walk archived ranges under a derive cursor clamped to the capture cursor, decoding each segment and writing legs, sends, transfers, and fees in one transaction per range. Ranges recorded as capture gaps are skipped.

The periodic channel-topology rebuild and unresolved-transfer pass move here with the leg writing they belong to. They currently run every hundred windows inside the shared walk, gated to the backfill phase; once capture and derivation are separate jobs, that gate disappears because only derivation writes legs and sends at all.
**Patterns to follow:** the existing per-window transaction boundary and rollup bumping in `server/src/ingest/orchestrator.ts`; `deriveAllTransfers` and `rebuildRollups` in `server/src/db/` for whole-history rebuilds.
**Test scenarios:**
- Deriving an archived range produces the same legs, sends, transfers, and fees the current pipeline produces from the same transactions.
- Re-deriving the same range changes no row counts and no rollup totals.
- The derive cursor stops at the capture cursor and does not advance into unarchived heights.
- A range recorded as a capture gap is skipped and the cursor advances past it.
- Derivation completes with no network access available.
- A batched relay transaction still yields one fee and several legs.
- Rollup totals after a full rebuild equal the totals produced incrementally.
- Derivation follows capture at head, picking up newly committed segments without restart.
- The topology rebuild runs on its periodic cadence during derivation and not once per range.
- A transfer whose destination leg is never archived still resolves its destination chain from topology.

### U6. Retire the fee-specific pass

**Goal:** Remove the parallel path that writes fees, and retire the old backfill cursor.
**Requirements:** R20, R21, R22
**Dependencies:** U5
**Files:** `server/src/ingest/fees.ts`, `server/src/ingest/orchestrator.ts`, `server/src/ingest/pipeline.ts`, `server/src/main.ts`, `server/src/config/env.ts`, `server/src/db/cursors.ts`, `server/test/ingest/fees.test.ts`
**Approach:** Delete the fee window processor, its cursor phase, and its config flag. Retire the leg processor and the backfill phase now that capture and derive cover both halves of what it did. Move the fee test scenarios that still describe real behaviour onto the derive job's suite rather than dropping them.
**Approach on already-indexed chains:** A chain that backfilled before this change has derived rows but no archive behind them. Capture refills the archive from the node floor, and derivation then rebuilds over those rows idempotently. Until capture reaches a range, the pre-existing rows stay and are served as they are.
**Test scenarios:**
- Fee totals produced by the derive job match those the fee pass produced for the same transactions.
- No cursor phase for fees or backfill remains after a full run.
- A database carrying rows from the old pipeline serves them unchanged before capture reaches their range.
- Re-deriving a range that already has rows from the old pipeline changes no row counts and no rollup totals.

### U7. Per-component progress

**Goal:** Report capture and derivation progress separately per chain.
**Requirements:** R17, R19
**Dependencies:** U3, U5
**Files:** `server/src/db/migrations/007_progress_components.sql`, `server/src/db/progress.ts`, `server/src/api/server.ts`, `server/test/api/status.test.ts`
**Approach:** Add a component dimension to progress samples so the catch-up estimate can be computed per component; today the table has no phase column and mixing two cursors into it would make both estimates meaningless. The status response returns a per-chain object carrying both components rather than one flat row.
**Technical design:** Directional shape of the response, not a specification — one entry per chain, each with a `capture` and a `derive` block carrying the fields the current flat row carries today.
**Patterns to follow:** the existing `ingestionStatus` query in `server/src/api/server.ts`, including its rate-and-convergence computation, which is duplicated per component rather than reinvented.
**Test scenarios:**
- A chain mid-capture reports capture behind head and derivation behind capture.
- A fully captured chain still building its cache reports capture at head and derivation behind it.
- A fully caught-up chain reports both components at head.
- Each component's estimate is computed only from its own samples.
- A component with too few samples reports no estimate rather than a wrong one.
- Open gaps continue to be reported per chain.

### U8. Two-track Index Status page

**Goal:** Show capture and cache-build as distinct catch-up components per chain.
**Requirements:** R18, R19
**Dependencies:** U7
**Files:** `src/lib/queries.ts`, `src/components/IndexStatusCard.tsx`, `src/components/views/IndexStatusView.tsx`, `src/providers/IndexStatusProvider.tsx`, `src/components/IndexWarning.tsx`
**Approach:** The card renders two progress tracks per chain, each with its own state, percentage, backlog, and estimate. The existing state and formatting helpers become per-component rather than per-chain. The header warning reflects the component that determines whether displayed data is complete, which is derivation.
**Patterns to follow:** the existing `stateOf`, `progressPercent`, `formatBacklog`, and `formatEta` helpers in `src/components/IndexStatusCard.tsx`, which already take a status shape and can take a component instead.
**Test scenarios:** `Test expectation: none -- the frontend has no test harness and this plan does not introduce one. Verified manually per the checks below.`
**Verification:** A chain mid-capture shows both bars partially filled with derivation behind capture; a fully captured chain still deriving shows a full capture bar and a partial cache bar; a caught-up chain shows both full and no estimate; the header warning clears only when derivation is current.

---

## Scope Boundaries

- Channel, connection, and client handshake messages are not captured. They are IBC but sit outside the five message types the walk searches, and the decision is to hold scope rather than widen the search.
- No change to what the Transfers, Transactions, or Relaying Fees tabs display.
- No archive retention or compaction policy. The archive is the source of truth and is never pruned by this work.
- Object storage for the archive. A mounted disk volume is the chosen target.

### Deferred to Follow-Up Work

- Segment checksums or a manifest. Atomic rename covers the crash case; corruption detection is a separate concern.
- Re-deriving into a redesigned schema, which the archive now makes possible.
- Backfilling gas-efficiency views from the captured gas columns.

---

## Risks and Dependencies

- **The archive volume must exist and have room before capture starts.** Measured payloads project to 65–90 GB at two million transactions, and it grows forever by design. Capture failing loudly on a full disk (R9) is the mitigation; provisioning is an operational prerequisite.
- **This restructures the ingestion path that is currently banking perishable history.** The capture job must be running before the old pipeline is retired, or the window where neither is capturing is permanently lost.
- **Derivation over all history is itself a long job**, reading tens of gigabytes and writing millions of rows. It is local and restartable, so the risk is duration rather than loss.
- **Two jobs against one database doubles the write contention** during the initial rebuild, when capture and derivation are both running flat out over history.
- **The walk has accumulated per-phase gates** — progress sampling and the topology rebuild are both conditional on the backfill phase, because a generic walk runs work that only one phase needs. Splitting into two jobs should remove those gates rather than add a third; a gate surviving into the new shape is a sign the split is incomplete.

---

## Open Questions

- Whether derivation processes chains concurrently or one at a time. Concurrency is faster but multiplies write contention during the initial rebuild; pick against observed throughput.
- Segment size. Following the walk's committed windows is the default, but window sizing adapts to density, so segments will vary from hundreds of kilobytes to tens of megabytes.
- Whether the derive job should verify that a segment's record count matches what capture recorded for that range, which would catch a truncated segment that survived rename.

---

## Sources and Research

Measured on 2026-08-06.

Storage projections at two million transactions, measured by loading recorded fixtures into Postgres and comparing stored size:

| Storage | Projected |
|---|---|
| JSONB, default compression | 76 GB |
| JSONB + lz4 | 54 GB |
| TEXT + lz4 | 53 GB |
| gzip, stored as opaque bytes | 39 GB |

Those project from a 41 KB fixture mean. Sampling live nodes gave higher means — Osmosis 71.6 KB, Axelar 81.0 KB, Noble 49.3 KB across 179 transactions — so the realistic figure is 65–90 GB, which is what moved the archive out of Postgres and onto a volume.

Code the implementation builds on:

- `server/src/ingest/orchestrator.ts` — the walk, its bisection and gap handling, and the processor injection this plan extends.
- `server/src/ingest/pipeline.ts` — per-chain supervision and the tail loop both jobs reuse.
- `server/src/db/legs.ts`, `server/src/db/rollups.ts` — the idempotent insert and rebuild paths derivation depends on for R14.
- `server/src/db/transfers.ts` — `rebuildChannelPeers`, `deriveUnresolvedTransfers`, `deriveTransfersForKeys`, and `deriveAllTransfers`. The last is the whole-history path U5 needs; the first two are the periodic pair that moves into the derive job.
- `server/src/api/server.ts` — the per-chain status query and its convergence estimate, duplicated per component in U7.
- `src/components/IndexStatusCard.tsx` — the progress, backlog, and estimate helpers the two-track card reuses.
- `docs/plans/2026-08-06-001-feat-relaying-fees-plan.md` — the fee work this supersedes in part.
