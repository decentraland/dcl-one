-- The bake queue's rows gain their class (`rebake`: an archive of the tile is
-- published), every row already there counting as never baked, and the index
-- in the earlier claim order goes; the one in the new order comes from the
-- object pass. A database without the table gets it whole from the object
-- pass, after the steps.
ALTER TABLE IF EXISTS ops.imposter_bakes
    ADD COLUMN IF NOT EXISTS rebake boolean NOT NULL DEFAULT false;
DROP INDEX IF EXISTS ops.imposter_bakes_open_idx;
