-- The ledger already includes the grant and any clawback. Refuse an
-- ambiguous refund instead of minting an unproven amount on reversal.
DO $guard$
BEGIN
    IF EXISTS (
        SELECT FROM stage s JOIN credits.iap_transactions t USING (transaction_id)
        WHERE t.product_id IS DISTINCT FROM s.product_id OR t.address IS DISTINCT FROM s.address
           OR t.amount_cents IS DISTINCT FROM s.amount_cents
           OR (s.address IS NULL AND (t.status <> 'refunded' OR t.refund_ref IS DISTINCT FROM 'credits-server'))
           OR (s.address IS NOT NULL AND (t.status <> 'imported'
               OR t.created_at IS DISTINCT FROM (s.created_at AT TIME ZONE 'UTC')
               OR t.import_debit_id IS DISTINCT FROM s.debit_id
               -- A local refund appends a reference. Reversal retains the
               -- references and clears refund_from_import, including when
               -- support reversed the original imported refund.
               OR ((t.refund_from_import OR cardinality(t.refund_refs) = 0) AND (
                   t.refund_ref IS DISTINCT FROM s.refund_ref
                   OR t.refunded_at IS DISTINCT FROM (s.refunded_at AT TIME ZONE 'UTC')
                   OR t.revoked_credits*10 <> COALESCE(s.reversed_cents,0)
                   OR t.refunded_cents <> COALESCE(s.reversed_cents,0)
                   OR t.refund_from_import <> (s.refunded_at IS NOT NULL)))))
    ) THEN RAISE EXCEPTION 'App Store transaction differs from frozen source';
    END IF;
    IF EXISTS (
        SELECT FROM stage WHERE debit_id IS NOT NULL GROUP BY debit_id HAVING count(*) > 1
    ) OR EXISTS (
        SELECT FROM stage s JOIN credits.iap_transactions t ON t.import_debit_id = s.debit_id
        WHERE s.transaction_id <> t.transaction_id
    ) THEN RAISE EXCEPTION 'One upstream refund debit matches multiple App Store transactions';
    END IF;
    IF EXISTS (
        SELECT FROM stage s WHERE s.address IS NOT NULL AND (
          NOT EXISTS (SELECT FROM credits.ledger l WHERE l.address=s.address AND l.bucket='paid'
             AND l.kind='grant' AND l.amount*10=s.amount_cents AND l.tx_ref='credits-server:credit:'||s.credit_id)
          OR (s.reversed_cents>0 AND NOT EXISTS (
             SELECT FROM credits.ledger l WHERE l.address=s.address AND l.bucket='paid'
             AND l.kind='consume' AND l.amount*10=s.reversed_cents AND l.tx_ref='credits-server:credit:'||s.debit_id)))
    ) THEN RAISE EXCEPTION 'App Store credit or refund missing from frozen ledger';
    END IF;
    IF EXISTS (SELECT FROM stage WHERE address IS NOT NULL AND (
        (refunded_at IS NOT NULL AND (NULLIF(trim(refund_ref),'') IS NULL OR reversed_cents IS NULL
          OR reversed_cents < 0 OR reversed_cents > amount_cents))
        OR (refunded_at IS NULL AND (reversed_cents IS NOT NULL OR refund_ref IS NOT NULL)))) THEN
        RAISE EXCEPTION 'Reconcile upstream App Store refunds before importing credits';
    END IF;
END
$guard$;
-- A USD-rail upstream purchase is kept as `imported` with its wallet, value
-- and time: it counts toward the caps, and a later delivery finds it
-- credited. Any other upstream transaction is kept as a `refunded` row
-- without a wallet. Either way the node never credits it again (a device's
-- or a notification's later delivery answers it credited or
-- `refunded_transaction`). A later Apple refund charges an `imported`
-- row's Credits back from its wallet; a `refunded` one (MANA credits, never
-- granted on the node) is not reversed. A row the node already holds is
-- left alone.
INSERT INTO credits.iap_transactions
    (transaction_id, product_id, address, credits, amount_cents, status,
     refund_ref, refund_reason, refunded_at, created_at, refund_refs, revoked_credits, refunded_cents, refund_from_import, import_debit_id)
SELECT transaction_id, product_id, address,
       CASE WHEN address IS NOT NULL THEN round(amount_cents::numeric / 10, 1) END,
       CASE WHEN address IS NOT NULL THEN amount_cents END,
       CASE WHEN address IS NOT NULL THEN 'imported' ELSE 'refunded' END,
       CASE WHEN address IS NULL THEN 'credits-server' ELSE refund_ref END,
       CASE WHEN address IS NULL THEN 'credited upstream' END,
       CASE WHEN address IS NULL THEN timezone('UTC', now()) ELSE refunded_at AT TIME ZONE 'UTC' END,
       COALESCE(created_at AT TIME ZONE 'UTC', timezone('UTC', now())),
       CASE WHEN address IS NOT NULL AND refunded_at IS NOT NULL THEN ARRAY[refund_ref] ELSE '{}'::text[] END,
       CASE WHEN address IS NOT NULL THEN round(COALESCE(reversed_cents,0)::numeric / 10, 1) ELSE 0 END,
       CASE WHEN address IS NOT NULL THEN COALESCE(reversed_cents,0) ELSE 0 END,
       address IS NOT NULL AND refunded_at IS NOT NULL, debit_id
FROM stage
ON CONFLICT (transaction_id) DO NOTHING;
