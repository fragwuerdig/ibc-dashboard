-- Core schema for the IBC indexer.
--
-- Shape follows from the dashboard's two views being two projections of one
-- object: relay_legs holds one row per relayed packet message, packet_sends
-- holds the user-initiated side, and transfers materialises the correlated
-- lifecycle so paged reads never join.

CREATE TYPE leg_type AS ENUM ('receive', 'acknowledge', 'timeout');
CREATE TYPE transfer_result AS ENUM ('acknowledged', 'timedout');

-- ---------------------------------------------------------------------------
-- relay_legs: one row per relayed packet message.
--
-- A single relay transaction commonly carries MsgUpdateClient plus several
-- packet messages, so the primary key includes msg_index. That composite is
-- also what makes re-ingestion idempotent: replaying a height conflicts
-- instead of duplicating.
-- ---------------------------------------------------------------------------
CREATE TABLE relay_legs (
    chain_id    TEXT        NOT NULL,
    tx_hash     TEXT        NOT NULL,
    msg_index   INTEGER     NOT NULL,
    height      BIGINT      NOT NULL,
    time        TIMESTAMPTZ NOT NULL,
    leg_type    leg_type    NOT NULL,
    relayer     TEXT        NOT NULL,
    src_port    TEXT        NOT NULL,
    src_channel TEXT        NOT NULL,
    dst_port    TEXT        NOT NULL,
    dst_channel TEXT        NOT NULL,
    sequence    BIGINT      NOT NULL,
    raw         JSONB       NOT NULL,
    PRIMARY KEY (chain_id, tx_hash, msg_index)
);

-- /api/v1/relay_txs orders by time and filters on chain and relayer set.
CREATE INDEX relay_legs_time_idx ON relay_legs (time DESC, chain_id, tx_hash, msg_index);
CREATE INDEX relay_legs_relayer_time_idx ON relay_legs (relayer, time DESC);
CREATE INDEX relay_legs_chain_time_idx ON relay_legs (chain_id, time DESC);

-- Correlation lookup: find the legs belonging to a packet.
CREATE INDEX relay_legs_packet_idx
    ON relay_legs (src_port, src_channel, dst_port, dst_channel, sequence);

-- ---------------------------------------------------------------------------
-- packet_sends: the user-initiated side of a transfer.
--
-- Retained even when no counterparty leg is ever found -- a send whose
-- destination chain falls outside the indexed window is unresolvable, not
-- lost, and it must never surface through the API.
-- ---------------------------------------------------------------------------
CREATE TABLE packet_sends (
    src_chain   TEXT          NOT NULL,
    src_port    TEXT          NOT NULL,
    src_channel TEXT          NOT NULL,
    dst_port    TEXT          NOT NULL,
    dst_channel TEXT          NOT NULL,
    sequence    BIGINT        NOT NULL,
    tx_hash     TEXT          NOT NULL,
    msg_index   INTEGER       NOT NULL,
    height      BIGINT        NOT NULL,
    time        TIMESTAMPTZ   NOT NULL,
    denom       TEXT          NOT NULL,
    amount      NUMERIC(78,0) NOT NULL,
    sender      TEXT,
    receiver    TEXT,
    raw         JSONB         NOT NULL,
    PRIMARY KEY (src_chain, src_channel, sequence)
);

CREATE INDEX packet_sends_packet_idx
    ON packet_sends (src_port, src_channel, dst_port, dst_channel, sequence);

-- ---------------------------------------------------------------------------
-- transfers: one row per packet lifecycle, filled progressively.
--
-- Every column the API returns lives here so ordering and filtering resolve
-- against this table alone. A row is servable only once it has both a send
-- and a terminal leg; that is what `result_type IS NOT NULL` encodes, and the
-- partial indexes below make the servable subset the only thing scanned.
-- ---------------------------------------------------------------------------
CREATE TABLE transfers (
    src_chain           TEXT            NOT NULL,
    src_channel         TEXT            NOT NULL,
    sequence            BIGINT          NOT NULL,
    src_port            TEXT            NOT NULL,
    dest_port           TEXT            NOT NULL,
    dest_channel        TEXT            NOT NULL,
    from_chain          TEXT            NOT NULL,
    to_chain            TEXT,
    result_type         transfer_result,
    from_tx             TEXT,
    to_tx               TEXT,
    result_tx           TEXT,
    initiated           TIMESTAMPTZ,
    completed           TIMESTAMPTZ,
    relayer_receive     TEXT,
    relayer_timeout     TEXT,
    relayer_acknowledge TEXT,
    amount              NUMERIC(78,0),
    denom               TEXT,
    PRIMARY KEY (src_chain, src_channel, sequence)
);

CREATE INDEX transfers_completed_idx
    ON transfers (completed DESC, src_chain, src_channel, sequence)
    WHERE result_type IS NOT NULL;

CREATE INDEX transfers_from_chain_idx
    ON transfers (from_chain, completed DESC)
    WHERE result_type IS NOT NULL;

CREATE INDEX transfers_to_chain_idx
    ON transfers (to_chain, completed DESC)
    WHERE result_type IS NOT NULL;

-- ---------------------------------------------------------------------------
-- daily_leg_counts: rollup behind both aggregate endpoints.
--
-- /api/v1/amount_txs has no time filter at all, so serving it from relay_legs
-- would mean scanning all history on every request. Days are UTC to match the
-- dashboard's column labelling.
-- ---------------------------------------------------------------------------
CREATE TABLE daily_leg_counts (
    day       DATE     NOT NULL,
    chain_id  TEXT     NOT NULL,
    relayer   TEXT     NOT NULL,
    leg_type  leg_type NOT NULL,
    leg_count BIGINT   NOT NULL DEFAULT 0,
    PRIMARY KEY (day, chain_id, relayer, leg_type)
);

CREATE INDEX daily_leg_counts_relayer_day_idx ON daily_leg_counts (relayer, day);
CREATE INDEX daily_leg_counts_day_idx ON daily_leg_counts (day);

-- ---------------------------------------------------------------------------
-- chain_cursors: durable ingestion progress.
--
-- Committed only after a window's writes succeed, so a crash resumes at the
-- last fully-written boundary rather than re-deriving or skipping.
-- ---------------------------------------------------------------------------
CREATE TABLE chain_cursors (
    chain_id    TEXT        NOT NULL,
    phase       TEXT        NOT NULL,
    last_height BIGINT      NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (chain_id, phase)
);
