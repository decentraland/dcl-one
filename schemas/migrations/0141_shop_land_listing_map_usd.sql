-- Version 5 of the LAND projection republishes the price unit.
-- Old writers can still insert rows. Readers gate on the writer version.
ALTER TABLE IF EXISTS shop.land_listing ADD COLUMN IF NOT EXISTS map_usd boolean;
