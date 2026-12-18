-- A bake row names the archive it asks for (`explore::imposters::bake_rows`):
-- the bake `version` and the 128-bit `key` in 32 lowercase hex digits, the
-- latest a miss asked for. A row of the earlier 32-bit keys keeps version 0
-- and an empty key: it asks for no archive, is never claimed, and the sweep
-- removes it with its age. A database without the queue gets it, columns
-- included, from the object pass.
ALTER TABLE IF EXISTS ops.imposter_bakes
    ADD COLUMN IF NOT EXISTS version smallint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS key text NOT NULL DEFAULT '';
ALTER TABLE IF EXISTS ops.imposter_bakes
    ADD CONSTRAINT imposter_bakes_archive_check
    CHECK ((version = 0 AND key = '') OR (version >= 1 AND key ~ '^[0-9a-f]{32}$'));
-- A row's realm is the address its bake loads, the URL a missing request
-- named, so it holds up to 255 characters, not a 63-character name.
ALTER TABLE IF EXISTS ops.imposter_bakes
    DROP CONSTRAINT IF EXISTS imposter_bakes_realm_check;
ALTER TABLE IF EXISTS ops.imposter_bakes
    ADD CONSTRAINT imposter_bakes_realm_check CHECK (length(realm) BETWEEN 1 AND 255);
