SELECT DISTINCT block_number,log_index FROM shop.sale_category_dirty
WHERE network=$1 AND block_number<=$3 ORDER BY block_number,log_index LIMIT $2
