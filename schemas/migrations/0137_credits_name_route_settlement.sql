-- NAME routes (src/credits/name_route) bound to the authorization they are
-- issued for, and their spends settled against the executor's log.
--
-- `authorization_id`: a route is issued only for a live, authorized NAME line
-- of its sender, and the relay spends only that authorization's credit with
-- it. `data_hash`: `keccak256` of the call's `data`, matched at settlement
-- against the executor's indexed `Executed` log. Both are nullable with no
-- default, so no row is rewritten; a row issued before them (none: no registry
-- entry has enabled routes) never relays and matches no execution.
ALTER TABLE IF EXISTS credits.name_routes
    ADD COLUMN IF NOT EXISTS authorization_id text;
ALTER TABLE IF EXISTS credits.name_routes
    ADD COLUMN IF NOT EXISTS data_hash text;
ALTER TABLE IF EXISTS credits.name_routes DROP CONSTRAINT IF EXISTS name_routes_data_hash_check;
ALTER TABLE IF EXISTS credits.name_routes
    ADD CONSTRAINT name_routes_data_hash_check CHECK (data_hash ~ '^0x[0-9a-f]{64}$');

-- A credit spent through a NAME route that was not issued for it settles as
-- `name_route_other_credit`, with the route's NAME when this node issued it.
-- The check is re-created with the wider set; settled rows keep their kind.
ALTER TABLE IF EXISTS credits.usage_settlements
    ADD COLUMN IF NOT EXISTS route_name text;
ALTER TABLE IF EXISTS credits.usage_settlements DROP CONSTRAINT IF EXISTS usage_settlements_kind_check;
ALTER TABLE IF EXISTS credits.usage_settlements
    ADD CONSTRAINT usage_settlements_kind_check CHECK (kind IN ('purchase', 'remainder', 'name_route_other_credit'));
ALTER TABLE IF EXISTS credits.usage_settlements DROP CONSTRAINT IF EXISTS usage_settlements_route_name_check;
ALTER TABLE IF EXISTS credits.usage_settlements
    ADD CONSTRAINT usage_settlements_route_name_check CHECK (route_name IS NULL OR kind = 'name_route_other_credit');
