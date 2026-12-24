-- A credit's purchase share and the headroom its first use owes
-- (the credits settlement, `credits/settlement.rs`).
--
-- `credits.authorizations.purchase_wei`: the part of the signed `amount_wei`
-- that is the purchase's, written when the credit is signed. Nullable with no
-- default, so no row is rewritten; a row without it (every existing one, and
-- one a build that does not know the column signs) settles its first use at
-- the charge alone, as before.
ALTER TABLE IF EXISTS credits.authorizations
    ADD COLUMN IF NOT EXISTS purchase_wei numeric(78,0);

-- `credits.usage_settlements.unpaid_credits`: what a purchase's first use
-- consumed above that share while the wallet cannot cover it. Nullable with
-- no default: NULL on every existing row and on every row a build that does
-- not know the column writes. The check is added NOT VALID: it holds for
-- every row written from here on, with no scan under the lock. The fresh
-- schema keeps it validated. The object pass creates the partial index
-- `usage_settlements_unpaid_idx`, which holds no existing row.
ALTER TABLE IF EXISTS credits.usage_settlements
    ADD COLUMN IF NOT EXISTS unpaid_credits numeric;
-- running build: credits.usage_settlements.usage_settlements_unpaid_check a build that does not know the column leaves it NULL, which the check accepts
ALTER TABLE IF EXISTS credits.usage_settlements DROP CONSTRAINT IF EXISTS usage_settlements_unpaid_check;
ALTER TABLE IF EXISTS credits.usage_settlements
    ADD CONSTRAINT usage_settlements_unpaid_check CHECK (unpaid_credits > 0) NOT VALID;
