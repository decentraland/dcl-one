-- The filter a market chain index read its history with
-- (services/catalyst/shop/src/market/chain_walk.rs, `filter_id`). NULL until
-- the index next takes the cursor, when it writes its own.
ALTER TABLE shop.chain_cursor ADD COLUMN IF NOT EXISTS filter text;
