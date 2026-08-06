-- Progress samples belong to a component, not just a chain.
--
-- A chain now has two catch-up components: capture, which walks the node and
-- archives what it finds, and derive, which rebuilds Postgres from that
-- archive. They advance at different rates and one routinely trails the other.
--
-- Without this column both components sample into the same series, and the
-- catch-up estimate is computed from two unrelated cursor positions
-- interleaved -- which produces a number for each that describes neither.
--
-- Existing rows came from the single-phase backfill, whose walk is the one
-- capture replaces, so they are attributed to capture rather than discarded.

ALTER TABLE progress_samples
    ADD COLUMN component TEXT NOT NULL DEFAULT 'capture';

DROP INDEX IF EXISTS progress_samples_chain_time_idx;

CREATE INDEX progress_samples_component_time_idx
    ON progress_samples (chain_id, component, sampled_at DESC);
