-- One short validation lease per signed call. Reserving converts it to
-- evidence for that attempt. A refund cascades only that attempt.
CREATE TABLE economy.relay_requests (
    attempt bigserial PRIMARY KEY,
    transaction_id bigint UNIQUE REFERENCES economy.transactions (id) ON DELETE CASCADE,
    chain_id integer NOT NULL,
    signed_call text NOT NULL CHECK (signed_call ~ '^0x[0-9a-f]{64}$'),
    expires_at timestamp without time zone NOT NULL,
    retry_after timestamp without time zone,
    retry boolean NOT NULL,
    accepted boolean NOT NULL DEFAULT false
);
CREATE INDEX relay_requests_call_idx ON economy.relay_requests (chain_id, signed_call, attempt DESC);
CREATE INDEX relay_requests_expiry_idx ON economy.relay_requests (expires_at);
