-- What relaying costs, at the grain the cost is actually incurred.
--
-- A relay transaction routinely carries several packet messages under a single
-- fee, so the fee is a property of the transaction and not of any leg. Storing
-- it on relay_legs would repeat it per message and make every SUM wrong by the
-- batching factor.

-- ---------------------------------------------------------------------------
-- relay_txs: one row per relayer-submitted transaction.
--
-- Only transactions that delivered a packet or updated a light client land
-- here. The ingester also fetches MsgTransfer, which is a *user* paying to
-- start a transfer; that cost is not the relayer's and must never be summed
-- into one.
--
-- Gas is recorded alongside the fee because it arrives in the same payload and
-- the payload is expensive to fetch again -- roughly two million transactions
-- across the four chains. Nothing reads it yet.
-- ---------------------------------------------------------------------------
CREATE TABLE relay_txs (
    chain_id   TEXT        NOT NULL,
    tx_hash    TEXT        NOT NULL,
    height     BIGINT      NOT NULL,
    time       TIMESTAMPTZ NOT NULL,
    payer      TEXT        NOT NULL,
    -- Array of {denom, amount}. Multi-coin fees are legal and rare; a child
    -- table would add a join to every rebuild for a case that is almost always
    -- a single coin. Amounts are strings so 18-decimal denominations survive.
    fee        JSONB       NOT NULL DEFAULT '[]'::jsonb,
    gas_wanted BIGINT,
    gas_used   BIGINT,
    PRIMARY KEY (chain_id, tx_hash)
);

CREATE INDEX relay_txs_payer_time_idx ON relay_txs (payer, time DESC);
CREATE INDEX relay_txs_chain_time_idx ON relay_txs (chain_id, time DESC);

-- ---------------------------------------------------------------------------
-- daily_relay_fees: rollup behind both fee endpoints.
--
-- Same reasoning as daily_leg_counts: the totals endpoint carries an optional
-- time filter and the summary carries none at all, so answering either from
-- relay_txs would scan all history on every request. Days are UTC, matching
-- the dashboard's existing column labelling.
--
-- One row per denomination because fees are paid in four different tokens and
-- no single native total exists across them.
-- ---------------------------------------------------------------------------
CREATE TABLE daily_relay_fees (
    day      DATE          NOT NULL,
    chain_id TEXT          NOT NULL,
    payer    TEXT          NOT NULL,
    denom    TEXT          NOT NULL,
    amount   NUMERIC(78,0) NOT NULL DEFAULT 0,
    tx_count BIGINT        NOT NULL DEFAULT 0,
    PRIMARY KEY (day, chain_id, payer, denom)
);

CREATE INDEX daily_relay_fees_payer_day_idx ON daily_relay_fees (payer, day);
CREATE INDEX daily_relay_fees_day_idx ON daily_relay_fees (day);

-- ---------------------------------------------------------------------------
-- denom_prices: current USD value per denomination.
--
-- Cached in Postgres because no request may touch an external service on the
-- read path -- the same rule that keeps RPC nodes off it. A refresh failure
-- leaves the previous row standing rather than clearing it, so a provider
-- outage degrades the figure's freshness instead of zeroing the total.
--
-- fetched_at is served to the dashboard so the USD figure can be captioned
-- with the date it was valued on. Without that, a reader cannot tell whether
-- a total reflects today's prices or last month's.
-- ---------------------------------------------------------------------------
-- `decimals` is stored with the price because both are needed together and
-- neither is useful alone: fees are recorded in base units while the price is
-- quoted per whole token, so a conversion that skips the scaling overstates
-- every total by 10^decimals.
CREATE TABLE denom_prices (
    denom      TEXT        NOT NULL PRIMARY KEY,
    usd        NUMERIC     NOT NULL,
    decimals   INTEGER     NOT NULL,
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
