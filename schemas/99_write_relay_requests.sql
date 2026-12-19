-- Exact signed calls posted without an approval ID. A positive refund removes
-- the reservation and its retry key together. No signed payload is stored.
CREATE TABLE economy.relay_requests (
    transaction_id bigint PRIMARY KEY REFERENCES economy.transactions (id) ON DELETE CASCADE,
    chain_id integer NOT NULL,
    signed_call text NOT NULL CHECK (signed_call ~ '^0x[0-9a-f]{64}$'),
    expires_at timestamp without time zone NOT NULL,
    accepted boolean NOT NULL DEFAULT false,
    UNIQUE (chain_id, signed_call)
);
CREATE INDEX relay_requests_expiry_idx ON economy.relay_requests (expires_at);
