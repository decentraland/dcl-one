-- A verdict holds the last block its own network folded it at. A log of the
-- other network that named the trade's signature could write that network's
-- block instead, which took an open trade off the listings until something
-- else refolded it. The open verdicts whose block their own index never read
-- are folded again on the next pass. A closed one is right whatever its
-- block, so it stays as it is.
UPDATE shop.trade_chain_state s SET folded_block = -1
FROM shop.trades t, shop.chain_cursor c
WHERE t.id = s.trade_id AND c.indexer = 'trade_events' AND c.network = lower(t.network)
  AND s.status = 'open'
  AND s.folded_block >= 0 AND s.folded_block NOT BETWEEN c.start_block AND c.last_block;
