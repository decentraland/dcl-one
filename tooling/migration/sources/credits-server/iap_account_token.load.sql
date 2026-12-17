-- Check both derivation and the owner already present on a replay.
DO $guard$
BEGIN
    IF EXISTS (
        SELECT FROM stage s LEFT JOIN credits.iap_account_tokens t USING (token)
        WHERE s.token IS DISTINCT FROM
              (left(encode(sha256(convert_to('dcl-iap:' || s.address,'UTF8')), 'hex'),32)::uuid)::text
           OR (t.address IS NOT NULL AND t.address <> s.address)
    ) THEN RAISE EXCEPTION 'App Store account token ownership mismatch';
    END IF;
END
$guard$;
INSERT INTO credits.iap_account_tokens (token, address, created_at)
SELECT token, address, created_at AT TIME ZONE 'UTC'
FROM stage
ON CONFLICT (token) DO NOTHING;
