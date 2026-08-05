-- Channel topology learned from observed traffic.
--
-- A timed-out transfer has no receive leg, so its destination chain cannot be
-- read off the packet the way an acknowledged transfer's can -- but the API
-- contract still returns `to_chain` for it. The mapping is recovered from
-- receive legs seen on the same channel pair, which the same channels supply
-- in abundance because successful transfers share them.
--
-- Kept as a table rather than resolved by subquery so the derive step stays a
-- join against a few dozen rows instead of a correlated lookup per transfer.

CREATE TABLE channel_peers (
    src_chain   TEXT NOT NULL,
    src_port    TEXT NOT NULL,
    src_channel TEXT NOT NULL,
    dst_port    TEXT NOT NULL,
    dst_channel TEXT NOT NULL,
    dst_chain   TEXT NOT NULL,
    PRIMARY KEY (src_chain, src_port, src_channel, dst_port, dst_channel)
);
