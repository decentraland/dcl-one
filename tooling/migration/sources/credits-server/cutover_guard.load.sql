-- The optional live check emits a blocker if the snapshot changed or the proof aged out.
DO $guard$ DECLARE n bigint; BEGIN
  IF EXISTS (SELECT FROM stage WHERE ref = 'proof:credits') THEN
    RAISE EXCEPTION 'credits-server/cutover_guard: stale or mismatched intent snapshot';
  END IF;
  SELECT count(*) INTO n FROM stage;
  IF n > 0 THEN RAISE EXCEPTION
    'credits-server/cutover_guard: % upstream liabilities or payment facts are unresolved; reconcile them before importing balances (historical EXPIRED intents require --verify-credit-expiries)', n;
  ELSE NULL; END IF; END $guard$;
