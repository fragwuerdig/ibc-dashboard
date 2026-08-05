-- Recent ingestion progress, for estimating time to catch up.
--
-- Both the cursor and the head are recorded, because the thing that matters is
-- how fast the *gap* between them closes. Measuring ingest rate alone would
-- overstate progress: the chain keeps producing blocks, and a chain ingesting
-- slower than its own block production never converges no matter how fast it
-- looks in isolation.
--
-- Deliberately not retained long. This answers "what is happening now", and
-- old samples would drag an estimate toward throughput that no longer applies.

CREATE TABLE progress_samples (
    chain_id    TEXT        NOT NULL,
    sampled_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    height      BIGINT      NOT NULL,
    head_height BIGINT      NOT NULL
);

CREATE INDEX progress_samples_chain_time_idx ON progress_samples (chain_id, sampled_at DESC);
