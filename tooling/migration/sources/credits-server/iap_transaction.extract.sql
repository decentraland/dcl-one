-- Every App Store transaction upstream credited (each credit row survives a
-- refund, `iap_credits_survive_refund`). A USD-rail one carries its wallet,
-- cents and time from its `user_credits` row, so the node's per-wallet caps
-- count it; its Credits are already in the ledger step's grants. Run after
-- upstream's App Store routes stop writing: a purchase credited upstream
-- after this read would not be recorded.
SELECT i.apple_transaction_id AS transaction_id,
       COALESCE(NULLIF(i.apple_product_id, ''), 'unknown') AS product_id,
       lower(u.user_address) AS address,
       u.usd_cents AS amount_cents,
       to_timestamp(u.timestamp / 1000.0) AS created_at,
       to_timestamp(i.refunded_at) AS refunded_at,
       i.refund_id AS refund_ref,
       i.reversed_usd_cents AS reversed_cents,
       u.id AS credit_id, debit.id AS debit_id
FROM iap_credits i
LEFT JOIN user_credits u
  ON u.id = i.credit_id AND u.denomination = 'USD' AND u.usd_cents > 0
LEFT JOIN (
    -- The writer records the same clock in seconds and milliseconds.
    -- No foreign key exists. Only a unique matching debit can be reconciled.
    SELECT lower(user_address) AS wallet, timestamp / 1000 AS second_at,
           -usd_cents AS cents, min(id) AS id
    FROM user_credits
    WHERE denomination='USD' AND usd_cents < 0 AND credit_source='refund' AND stripe_order_id IS NULL
    GROUP BY 1,2,3 HAVING count(*)=1
) debit ON debit.wallet=lower(u.user_address) AND debit.second_at=i.refunded_at
    AND debit.cents=i.reversed_usd_cents
