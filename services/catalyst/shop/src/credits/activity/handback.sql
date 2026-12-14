-- Operator only. Run after draining live writers with the expected positive
-- activation second set locally in this transaction. See DATABASE.md.
DO $handback$
DECLARE
    expected bigint := current_setting('shop.expected_epoch')::bigint;
    owner_epoch bigint;
    cutoff timestamp;
BEGIN
    IF expected IS NULL OR expected <= 0 THEN
        RAISE EXCEPTION 'expected a positive Shop activation';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('shop-alert-activation',0));
    SELECT position INTO STRICT owner_epoch FROM credits.shop_activity_progress
    WHERE live AND source='epoch' FOR UPDATE;
    IF owner_epoch = -expected THEN
        RETURN;
    END IF;
    IF owner_epoch <> expected THEN
        RAISE EXCEPTION 'Shop sender changed. Check the current activation';
    END IF;
    IF EXISTS (SELECT FROM credits.shop_activity WHERE live AND state='reserved') THEN
        RAISE EXCEPTION 'Drain or reconcile outstanding Shop reservations first';
    END IF;
    -- One transaction can contain several purchases. A settlement salt
    -- alone cannot identify its card in a partially posted receipt.
    IF EXISTS (
        SELECT FROM (
            SELECT data->>'network' AS network,data->>'hash' AS hash
            FROM credits.shop_activity WHERE live AND kind='sale' AND state='pending'
            UNION ALL
            SELECT network,fact->>'tx_hash' FROM credits.shop_activity_proof
            WHERE live AND epoch=expected
        ) p
        JOIN credits.shop_activity posted
          ON posted.live AND posted.kind='sale'
          AND posted.data->>'network'=p.network
          AND posted.data->>'hash'=p.hash
          AND posted.state IN ('sent','uncertain')
    ) THEN
        RAISE EXCEPTION 'Drain or reconcile partially posted Shop receipts first';
    END IF;
    cutoff := timezone('UTC',clock_timestamp()) - interval '900 seconds';

    -- A decision can precede admission. Return only the original alert of
    -- an unposted logical payment. Keep the key and all terminal decisions.
    WITH returned AS (
        UPDATE credits.shop_activity_input i SET activity_owned=false
        FROM credits.alerts a
        WHERE i.live AND i.epoch=expected AND i.activity_owned AND NOT i.delivered
          AND i.alert_id=a.id AND a.status IN ('pending','skipped')
          AND a.kind IN ('pack_credited','pack_reversed','daily_summary','repeated_expiry')
          AND i.transition > extract(epoch FROM cutoff)
          AND NOT EXISTS (
              SELECT FROM credits.shop_activity p WHERE p.live AND p.state <> 'pending'
              AND p.identity=CASE WHEN a.kind='daily_summary' THEN 'daily_financial:'||a.dedupe_key
                  WHEN i.logical_key LIKE 'alert:%' THEN a.kind||':'||a.dedupe_key
                  ELSE i.logical_key END)
        RETURNING i.alert_id
    )
    UPDATE credits.alerts SET status='pending',finished_at=NULL,attempts=0,
        next_attempt_at=timezone('UTC',clock_timestamp()),last_error=NULL
    WHERE status='skipped' AND last_error='Shop owner '||expected
      AND (id IN (SELECT alert_id FROM returned)
           OR (kind='purchase_settled' AND created_at>cutoff));

    -- The claim path also checks the frozen receipt for a late settlement
    -- and the independent private report for a summary admitted before its
    -- ownership record. No live reservation can race this transaction.
    UPDATE credits.shop_activity SET state='expired' WHERE live AND state='pending';
    UPDATE credits.shop_activity_progress SET position=-expected
        WHERE live AND source='epoch';
END
$handback$;
