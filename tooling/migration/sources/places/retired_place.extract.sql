-- Only an explicit retirement of a Genesis place can withdraw a prior import.
SELECT id::text AS id, base_position::text AS base_position,
       deployed_at AT TIME ZONE 'UTC' AS deployed_at,
       disabled_reason::text AS reason,
       to_char(disabled_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS disabled_at
FROM places
WHERE world IS FALSE AND disabled IS TRUE
  AND disabled_reason IN ('overwritten', 'undeployment')
