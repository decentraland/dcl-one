-- Only the shared publisher stamps published_at. An older writer touching
-- fetched_at during a rolling upgrade invalidates that stamp.
ALTER TABLE IF EXISTS explore_api.feature_flags
    ADD COLUMN IF NOT EXISTS published_at timestamp without time zone,
    ADD COLUMN IF NOT EXISTS failed boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS credits_only_document jsonb,
    ADD COLUMN IF NOT EXISTS document_is_bundled boolean NOT NULL DEFAULT false;
