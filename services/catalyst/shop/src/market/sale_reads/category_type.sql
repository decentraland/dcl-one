-- Every published category key has a positive-price asset at this position.
-- One extra row distinguishes a complete set from a sample. Include even
-- unpublished positions in the probe so the kind index can stop immediately.
, typed AS MATERIALIZED (
    SELECT network,block_number,log_index,ordinal FROM shop.sale_asset
    WHERE network=ANY($1) AND kind=$7 AND price>0 LIMIT 129
), complete AS MATERIALIZED (
    SELECT count(*)<=128 AS small FROM typed
)
