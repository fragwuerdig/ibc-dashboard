# IBC indexer

Ingests IBC packet activity from four Cosmos nodes into Postgres and (once the
HTTP unit lands) serves the endpoints the dashboard calls.

The API contract is fixed by the existing frontend — see
`docs/brainstorms/2026-08-05-ibc-indexer-requirements.md` for the recovered
contract and `docs/plans/2026-08-05-001-feat-ibc-indexer-backend-plan.md` for
the implementation plan.

## Running the stack

```bash
cp .env.example .env      # from the repo root, then edit
docker compose up -d
docker compose logs -f indexer
```

Five services come up: `postgres`, a one-shot `migrate`, `indexer`, `api`,
and `web`. The dashboard is at `http://localhost:${WEB_PORT:-3000}`.

`web` serves the built frontend through nginx and proxies the API on the same
origin, so the browser makes relative requests and no hostname is baked into
the bundle. `VITE_API_URL` overrides that at build time if the API lives
elsewhere; left empty it stays same-origin.

Backfill state lives entirely in Postgres, so the indexer can be stopped and
restarted freely — it resumes from its committed cursor. Set
`BACKFILL_STOP_HEIGHT` to bound a run for smoke testing.

## Watching it

    curl localhost:3000/status     # per-chain cursor age and open gaps
    curl localhost:3000/health     # database reachability

`/status` is the one to watch. `/health` only proves the database answers, so
it stays green while a chain is stalled or dead.

Ranges that could not be ingested are recorded in `ingest_gaps` rather than
skipped silently — a gap is otherwise indistinguishable from a quiet period
once the cursor has moved past it.

## Local development

```bash
cd server
npm install
npm run typecheck
npm test
```

The database-backed suites need Postgres:

```bash
docker run -d --name ibc-test-pg \
  -e POSTGRES_PASSWORD=test -e POSTGRES_USER=test -e POSTGRES_DB=ibctest \
  -p 55432:5432 postgres:17-alpine
```

Override with `TEST_DATABASE_URL` to point elsewhere.

## Fixtures

`test/fixtures/` holds real node responses. The decoder is tested against
them rather than hand-written mocks, because the payloads carry details mocks
get wrong — `packet_data` is present on Osmosis but absent on Terra Classic,
sends carry no `fungible_token_packet`, and several `message` events share one
`msg_index` where only the one bearing `action` is the signer.

Re-record with `node scripts/capture-fixtures.mjs [chain]`.

## A note on `tc-rpc`

`tc-rpc.luncgoblins.com` load-balances across two nodes with different
retention (`pumpfun` back to 2025-04-15, `puya` only to 2026-05-15). The other
three endpoints are single nodes.

This matters for backfill: a `tx_search` for heights the answering node has
pruned returns zero results rather than an error, so enumerating a deep range
through the load balancer would silently record gaps indistinguishable from
genuine quiet periods.

The orchestrator therefore probes `/status` several times at startup and
backfills only the range every backend can serve. Terra Classic history is
capped at the shallower node's floor as a result — an accepted trade of depth
for the guarantee that what is indexed is complete. Pointing
`RPC_COLUMBUS_5` at an endpoint that reaches the deeper node directly would
lift the cap.
