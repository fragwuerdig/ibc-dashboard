-- Height ranges that could not be ingested.
--
-- Containment without a record would be silent data loss: a skipped range is
-- indistinguishable from a quiet one once the cursor has moved past it. Every
-- range the indexer gives up on is written here instead, so gaps are queryable
-- rather than invisible, and a repair pass can retry them later.
--
-- Ranges are half-open [from_height, to_height), matching the ingestion
-- windows they came from.

CREATE TABLE ingest_gaps (
    chain_id    TEXT        NOT NULL,
    from_height BIGINT      NOT NULL,
    to_height   BIGINT      NOT NULL,
    reason      TEXT        NOT NULL,
    attempts    INTEGER     NOT NULL DEFAULT 1,
    first_seen  TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen   TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at TIMESTAMPTZ,
    PRIMARY KEY (chain_id, from_height, to_height)
);

CREATE INDEX ingest_gaps_open_idx ON ingest_gaps (chain_id) WHERE resolved_at IS NULL;
