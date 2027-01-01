-- The digest a V3 execution names. A row written before keeps null until its
-- log is read again. The object pass creates the index.
-- running build: shop.trade_event.trade_digest null means a V1 or V2 event, or one written by a binary that does not store it; it matches by signature as before
ALTER TABLE IF EXISTS shop.trade_event
    ADD COLUMN IF NOT EXISTS trade_digest text;
-- Statistics for the new column, so the reads by signature or digest keep to
-- the indexes of both.
ANALYZE shop.trade_event (trade_digest);
