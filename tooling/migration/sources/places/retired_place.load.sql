-- Never create history or infer a retirement from a missing row. Keep the
-- imported identity and its interactions. The normal disable trigger owns
-- cleanup of the old place's grants and stream keys.
UPDATE explore.place p
SET disabled = true,
    raw = p.raw || jsonb_build_object('disabled', true, 'disabled_reason', s.reason,
                                      'disabled_at', s.disabled_at),
    fetched_at = timezone('UTC', now())
FROM stage s
WHERE p.id = s.id AND p.base_position = s.base_position
  AND p.world IS FALSE AND p.disabled IS FALSE
  AND p.origin = 'local' AND p.raw->>'source' = 'places'
  AND (p.deployed_at IS NULL OR p.deployed_at <= s.deployed_at AT TIME ZONE 'UTC')
  AND NOT EXISTS (
      SELECT 1 FROM explore.place_moderation m
      WHERE m.place_id = p.id AND m.set_by <> 'migration:places' AND m.disabled IS FALSE
  );
