-- An operator's revoke keeps its result under its idempotency key, as a grant
-- does (src/credits/admin_store.rs). `uncovered` is NULL on every other scope,
-- so no row is rewritten. The check is re-created with the wider set, so every
-- row still meets it.
-- running build: credits.idempotency.idempotency_scope_check it writes only the scopes the old check had, and the new one keeps them all.
ALTER TABLE IF EXISTS credits.idempotency ADD COLUMN IF NOT EXISTS uncovered numeric;
ALTER TABLE IF EXISTS credits.idempotency DROP CONSTRAINT IF EXISTS idempotency_scope_check;
ALTER TABLE IF EXISTS credits.idempotency
    ADD CONSTRAINT idempotency_scope_check CHECK (scope IN ('grant', 'spend', 'refund', 'revoke'));
