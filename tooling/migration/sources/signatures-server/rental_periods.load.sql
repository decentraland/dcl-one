-- The signature covers a listing's periods, so a missing one lands whatever
-- version of the listing the node holds: its rentals index may have decided the
-- listing again since the step before. One already stored is replaced only under
-- the parent version it was extracted with.
UPDATE signatures.rental_periods p
   SET min_days = s.min_days, max_days = s.max_days, price_per_day = s.price_per_day
  FROM stage s
  JOIN signatures.rentals r ON r.id = s.rental_id
   AND r.signature = s.parent_signature
   AND r.updated_at = s.parent_updated_at AT TIME ZONE 'UTC'
 WHERE p.id = s.id AND p.rental_id = s.rental_id
   AND (p.min_days, p.max_days, p.price_per_day) IS DISTINCT FROM (s.min_days, s.max_days, s.price_per_day);

INSERT INTO signatures.rental_periods (id, rental_id, min_days, max_days, price_per_day)
SELECT s.id, s.rental_id, s.min_days, s.max_days, s.price_per_day
FROM stage s
JOIN signatures.rentals r ON r.id = s.rental_id AND r.signature = s.parent_signature
JOIN signatures.rental_listings l ON l.id = r.id
ON CONFLICT (id) DO NOTHING;
