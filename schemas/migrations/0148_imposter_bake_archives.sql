-- A bake row is one archive (`explore::imposters::bake_rows`): the bake
-- `version`, the tile and the 128-bit `key` in 32 lowercase hex digits. A row
-- of the earlier 32-bit keys takes version 0 and a random key, which keeps the
-- rows apart: it names no archive, is never claimed, and the sweep removes it
-- with its age. A database without the queue gets it, columns included, from
-- the object pass. The build before this step knows neither column, so both
-- keep their defaults until no process runs it.
ALTER TABLE IF EXISTS ops.imposter_bakes
    ADD COLUMN IF NOT EXISTS version smallint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS key text NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '');
-- running build: ops.imposter_bakes.imposter_bakes_archive_check both columns' defaults pass it
ALTER TABLE IF EXISTS ops.imposter_bakes
    ADD CONSTRAINT imposter_bakes_archive_check
    CHECK (version >= 0 AND key ~ '^[0-9a-f]{32}$');
-- running build: ops.imposter_bakes.imposter_bakes_pkey its enqueue names the old primary key in ON CONFLICT and fails with a warning, so it queues no bake until it is replaced and answers the miss as before
ALTER TABLE IF EXISTS ops.imposter_bakes
    DROP CONSTRAINT IF EXISTS imposter_bakes_pkey;
ALTER TABLE IF EXISTS ops.imposter_bakes
    ADD CONSTRAINT imposter_bakes_pkey PRIMARY KEY (version, level, x, y, key);
-- A row's realm is the address its bake loads, the URL a missing request
-- named, so it holds up to 255 characters, not a 63-character name.
-- running build: ops.imposter_bakes.imposter_bakes_realm_check it takes every realm the old one took
ALTER TABLE IF EXISTS ops.imposter_bakes
    DROP CONSTRAINT IF EXISTS imposter_bakes_realm_check;
ALTER TABLE IF EXISTS ops.imposter_bakes
    ADD CONSTRAINT imposter_bakes_realm_check CHECK (length(realm) BETWEEN 1 AND 255);
