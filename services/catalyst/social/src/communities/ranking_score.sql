-- The same base and age boost as ranking::score. Keep intermediates in
-- double precision, then round once to the real column's precision.
, weighted AS MATERIALIZED (
    SELECT id, age_in_days,
        LEAST(1, GREATEST(has_thumbnail, 0)::float8) * 0.15
      + LEAST(1, GREATEST(has_description, 0)::float8) * 0.1
      + LEAST(1, ln(1 + GREATEST(new_members_count, 0)::float8) / ln(51::float8)) * 0.2
      + LEAST(1, ln(1 + GREATEST(events_count, 0)::float8) / ln(51::float8)) * 0.15
      + LEAST(1, ln(1 + GREATEST(events_total_attendees, 0)::float8) / ln(1001::float8)) * 0.1
      + LEAST(1, ln(1 + GREATEST(posts_count, 0)::float8) / ln(101::float8)) * 0.1
      + LEAST(1, GREATEST(places_count, 0)::float8 / 10) * 0.08
      + LEAST(1, ln(1 + GREATEST(streams_count, 0)::float8) / ln(21::float8)) * 0.07
      + LEAST(1, ln(1 + GREATEST(streams_total_participants, 0)::float8) / ln(501::float8)) * 0.04
      + LEAST(1, ln(1 + GREATEST(photos_count, 0)::float8) / ln(101::float8)) * 0.01 AS base
    FROM metrics
), scored AS (
    SELECT id, LEAST(1, base * CASE
        WHEN age_in_days >= 30 THEN 1
        ELSE GREATEST(1, CASE
            WHEN age_in_days <= 7 THEN 1.15::float8
            ELSE 1.05::float8 + (30 - age_in_days)::float8 / 23 * (1.15::float8 - 1.05::float8)
        END - base * 0.3)
    END)::real AS score
    FROM weighted
)
