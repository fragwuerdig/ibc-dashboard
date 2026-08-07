-- What a *sender* pays to start a transfer.
--
-- Deliberately a table of its own rather than a flag on `relay_txs`. Every
-- query that reports relaying cost -- `daily_relay_fees`, /api/v1/fee_totals,
-- /api/v1/binned_fees -- reads `relay_txs`, and none of them can see these rows
-- no matter what a future author forgets. A discriminator column would make
-- the separation a rule each new query has to remember, and the cost of
-- forgetting is a wrong number in a funding case.
--
-- Columns mirror `relay_txs` exactly so the two read identically at the call
-- site. There is no rollup: sender fees are read one packet at a time by the
-- cycle view and never aggregated.
CREATE TABLE transfer_txs (
    chain_id   TEXT        NOT NULL,
    tx_hash    TEXT        NOT NULL,
    height     BIGINT      NOT NULL,
    time       TIMESTAMPTZ NOT NULL,
    payer      TEXT        NOT NULL,
    -- Array of {denom, amount}, as in relay_txs. Amounts are strings so
    -- 18-decimal denominations survive.
    fee        JSONB       NOT NULL DEFAULT '[]'::jsonb,
    gas_wanted BIGINT,
    gas_used   BIGINT,
    PRIMARY KEY (chain_id, tx_hash)
);
