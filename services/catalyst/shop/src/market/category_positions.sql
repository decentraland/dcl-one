SELECT DISTINCT block_number,log_index FROM (
    (SELECT block_number,log_index FROM shop.sale_execution WHERE $2='' AND network=$1
      AND block_number<=$6 AND (block_number,log_index)>($3,$4) ORDER BY block_number,log_index LIMIT $5)
    UNION ALL
    (SELECT DISTINCT block_number,log_index FROM shop.sale_category WHERE $2='' AND network=$1
      AND block_number<=$6 AND (block_number,log_index)>($3,$4) ORDER BY block_number,log_index LIMIT $5)
    UNION ALL
    (SELECT DISTINCT block_number,log_index FROM shop.sale_asset WHERE $2<>'' AND network=$1 AND contract_address=$2 AND price>0
      AND ($7<>'item' OR item_id=$8::text::numeric) AND ($7<>'token' OR token_id=$8::text::numeric)
      AND block_number<=$6 AND (block_number,log_index)>($3,$4) ORDER BY block_number,log_index LIMIT $5)
) positions ORDER BY block_number,log_index LIMIT $5
