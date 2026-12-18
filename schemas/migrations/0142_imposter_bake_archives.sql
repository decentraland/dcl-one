-- A bake row is one archive (`explore::imposters::bake_rows`): the bake
-- `version`, the tile and the 128-bit `key` in 32 lowercase hex digits. A row
-- of the earlier 32-bit keys takes version 0 and a random key, which keeps the
-- rows apart: it names no archive, is never claimed, and the sweep removes it
-- with its age. A database without the queue gets it, columns included, from
-- the object pass.
ALTER TABLE IF EXISTS ops.imposter_bakes
    ADD COLUMN IF NOT EXISTS version smallint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS key text NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '');
ALTER TABLE IF EXISTS ops.imposter_bakes ALTER COLUMN version DROP DEFAULT;
ALTER TABLE IF EXISTS ops.imposter_bakes ALTER COLUMN key DROP DEFAULT;
ALTER TABLE IF EXISTS ops.imposter_bakes
    ADD CONSTRAINT imposter_bakes_archive_check
    CHECK (version >= 0 AND key ~ '^[0-9a-f]{32}$');
ALTER TABLE IF EXISTS ops.imposter_bakes
    DROP CONSTRAINT IF EXISTS imposter_bakes_pkey;
ALTER TABLE IF EXISTS ops.imposter_bakes
    ADD CONSTRAINT imposter_bakes_pkey PRIMARY KEY (version, level, x, y, key);
-- A row's realm is the address its bake loads, the URL a missing request
-- named, so it holds up to 255 characters, not a 63-character name.
ALTER TABLE IF EXISTS ops.imposter_bakes
    DROP CONSTRAINT IF EXISTS imposter_bakes_realm_check;
ALTER TABLE IF EXISTS ops.imposter_bakes
    ADD CONSTRAINT imposter_bakes_realm_check CHECK (length(realm) BETWEEN 1 AND 255);
