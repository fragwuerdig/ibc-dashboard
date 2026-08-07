-- How many base units make one whole token, learned rather than curated.
--
-- Amounts are stored in base units, so displaying one needs its decimals. The
-- curated list in the dashboard covers the handful of denominations relayers
-- pay fees in; the packets themselves carry hundreds, and guessing from the
-- denomination's shape is wrong often enough to matter -- `inj` is 18 and
-- `basecro` is 8 where the "micro" convention would say 6, and factory tokens
-- follow no convention at all.
--
-- Keyed by the denomination as the registry names it, which is either an origin
-- chain's base denom (`uatom`, `inj`) or a full factory path
-- (`factory/inj1.../NBZ`). Resolving an IBC trace to one of those is the
-- reader's job, since the trace prefix depends on the route taken.
CREATE TABLE denom_registry (
    denom      TEXT        NOT NULL PRIMARY KEY,
    symbol     TEXT        NOT NULL,
    decimals   INTEGER     NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
