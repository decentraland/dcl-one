-- The index of a list's picks is keyed by the user too, under the same name, so
-- that the build still running finds it. Dropping the old one takes an ACCESS
-- EXCLUSIVE lock on shop.picks until the run commits; the object pass creates
-- the current one.
DROP INDEX IF EXISTS shop.picks_list_id_idx;
