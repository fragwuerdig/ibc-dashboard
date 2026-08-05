-- Coverage bounds recorded alongside ingestion progress.
--
-- Progress is meaningless without knowing where a chain started and where its
-- head is. Both are known to the indexer from its coverage probe, so it writes
-- them here rather than the API querying a node at request time -- nothing on
-- the read path is allowed to touch RPC.

ALTER TABLE chain_cursors
    ADD COLUMN floor_height BIGINT,
    ADD COLUMN head_height  BIGINT;
