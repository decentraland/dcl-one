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

-- The rest of a route's signed call (`target`, `call_data`, `salt`) and
-- Across's fill estimate, so a repeated request for the same live route is
-- answered with that route, re-signed, never a new quote. Nullable with no
-- default: an older row (none) is never answered again.
ALTER TABLE IF EXISTS credits.name_routes ADD COLUMN IF NOT EXISTS target text;
ALTER TABLE IF EXISTS credits.name_routes ADD COLUMN IF NOT EXISTS call_data text;
ALTER TABLE IF EXISTS credits.name_routes ADD COLUMN IF NOT EXISTS salt text;
ALTER TABLE IF EXISTS credits.name_routes ADD COLUMN IF NOT EXISTS fill_secs bigint;
ALTER TABLE IF EXISTS credits.name_routes DROP CONSTRAINT IF EXISTS name_routes_target_check;
ALTER TABLE IF EXISTS credits.name_routes ADD CONSTRAINT name_routes_target_check CHECK (target ~ '^0x[0-9a-f]{40}$');
ALTER TABLE IF EXISTS credits.name_routes DROP CONSTRAINT IF EXISTS name_routes_call_data_check;
ALTER TABLE IF EXISTS credits.name_routes ADD CONSTRAINT name_routes_call_data_check CHECK (call_data ~ '^0x([0-9a-f]{2})*$');
ALTER TABLE IF EXISTS credits.name_routes DROP CONSTRAINT IF EXISTS name_routes_salt_check;
ALTER TABLE IF EXISTS credits.name_routes ADD CONSTRAINT name_routes_salt_check CHECK (salt ~ '^0x[0-9a-f]{64}$');
ALTER TABLE IF EXISTS credits.name_routes DROP CONSTRAINT IF EXISTS name_routes_fill_secs_check;
ALTER TABLE IF EXISTS credits.name_routes ADD CONSTRAINT name_routes_fill_secs_check CHECK (fill_secs >= 0);

-- A credit holding a NAME line is reserved with its signature withheld, which
-- leaves only with its route; the route's transaction clears the flag. The
-- default keeps every existing credit as it is (its signature was handed out),
-- with no rewrite.
ALTER TABLE IF EXISTS credits.authorizations
    ADD COLUMN IF NOT EXISTS signature_withheld boolean NOT NULL DEFAULT false;

-- A credit spent through a NAME route that was not issued for it settles as
-- `name_route_other_credit`, with the route's NAME when this node issued it.
-- The check is re-created with the wider set; settled rows keep their kind.
ALTER TABLE IF EXISTS credits.usage_settlements
    ADD COLUMN IF NOT EXISTS route_name text;
ALTER TABLE IF EXISTS credits.usage_settlements DROP CONSTRAINT IF EXISTS usage_settlements_kind_check;
ALTER TABLE IF EXISTS credits.usage_settlements
    ADD CONSTRAINT usage_settlements_kind_check CHECK (kind IN ('purchase', 'remainder', 'name_route_other_credit'));
ALTER TABLE IF EXISTS credits.usage_settlements DROP CONSTRAINT IF EXISTS usage_settlements_route_name_check;
-- `route_name` is new and NULL on every row, so this check is added NOT VALID:
-- it holds for every row written from here on, with no scan under the lock.
-- The fresh schema keeps it validated.
ALTER TABLE IF EXISTS credits.usage_settlements
    ADD CONSTRAINT usage_settlements_route_name_check CHECK (route_name IS NULL OR kind = 'name_route_other_credit') NOT VALID;
