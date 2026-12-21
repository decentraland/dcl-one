-- Keep relay foreign keys at the end of the object pass. Once acquired,
-- the lock on economy.transactions lasts until the migration commits.

-- Lookup evidence for an unnamed relay. The quota row is the operation.
-- Releasing a reservation discards its evidence. No signed bytes are stored.
CREATE TABLE economy.relay_recovery (
    transaction_id bigint PRIMARY KEY REFERENCES economy.transactions (id) ON DELETE CASCADE,
    next_attempt timestamp without time zone NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    accepted_hash text CHECK (accepted_hash ~ '^0x[0-9a-f]{64}$'),
    signed_hash text CHECK (signed_hash ~ '^0x[0-9a-f]{64}$'),
    signer text CHECK (signer ~ '^0x[0-9a-f]{40}$'),
    chain_id bigint CHECK (chain_id > 0),
    nonce bigint CHECK (nonce >= 0),
    oz_provider bytea CHECK (octet_length(oz_provider) = 32),
    oz_id text CHECK (oz_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    CHECK (num_nonnulls(accepted_hash, signed_hash, oz_id) = 1),
    CHECK ((signed_hash IS NOT NULL) = (signer IS NOT NULL)
       AND (signed_hash IS NOT NULL) = (chain_id IS NOT NULL)
       AND (signed_hash IS NOT NULL) = (nonce IS NOT NULL)
       AND (oz_id IS NOT NULL) = (oz_provider IS NOT NULL))
);
CREATE INDEX relay_recovery_due_idx ON economy.relay_recovery (next_attempt, transaction_id);
