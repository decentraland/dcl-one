-- Databases predating the auth relay get these fields at table creation.
ALTER TABLE IF EXISTS explore_api.auth_requests
    ADD COLUMN IF NOT EXISTS resume_hash bytea,
    ADD COLUMN IF NOT EXISTS resume_read boolean NOT NULL DEFAULT false;
