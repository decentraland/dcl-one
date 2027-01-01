-- The bound of the credits' expiry sweep (`credits/usage.rs`,
-- `fold_bound_sql`).
--
-- `credits.usage_index_cursor.closed_block_time`: the chain time of the newest
-- block that no later pass of the CreditUsed index reads again. Nullable with
-- no default, so the row is not rewritten. While it is NULL no credit expires
-- on the index's word; the next published fold writes it.
ALTER TABLE IF EXISTS credits.usage_index_cursor
    ADD COLUMN IF NOT EXISTS closed_block_time timestamp without time zone;
