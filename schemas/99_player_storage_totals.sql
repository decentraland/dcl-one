-- The bytes of `worlds.player_storage` per scene namespace, key bytes
-- included, so a player write reads its scene's total without adding up every
-- player. A scene's total is the sum of up to 16 rows, one per last digit of
-- the player address, so players writing at once rarely wait for each other.
-- Statement triggers maintain them in the writer's transaction, whoever
-- writes: the storage routes, an older replica during a rollout, the TS
-- import or an operator's SQL. A row stays, at zero, after its last value is
-- deleted. `bytes` has no CHECK: a total that drifted must not block a delete.
-- The function and the triggers precede the seed, so the object pass counts
-- every writer that committed while it waited for `worlds.player_storage`.
-- It never compares bodies: a change to the function, or to a trigger's
-- events or transition tables, needs a numbered step.
CREATE TABLE worlds.player_storage_totals (
    realm text NOT NULL,
    scene_namespace text NOT NULL,
    player_digit text NOT NULL,
    bytes bigint NOT NULL,
    CONSTRAINT player_storage_totals_pkey PRIMARY KEY (realm, scene_namespace, player_digit)
);

CREATE FUNCTION worlds.count_player_storage() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'TRUNCATE' THEN
        DELETE FROM worlds.player_storage_totals;
    ELSIF TG_OP = 'INSERT' THEN
        INSERT INTO worlds.player_storage_totals AS t (realm, scene_namespace, player_digit, bytes)
        SELECT realm, scene_namespace, right(player_address, 1), sum(octet_length(key) + value_size)
        FROM written GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
        ON CONFLICT (realm, scene_namespace, player_digit) DO UPDATE SET bytes = t.bytes + EXCLUDED.bytes;
    ELSIF TG_OP = 'DELETE' THEN
        INSERT INTO worlds.player_storage_totals AS t (realm, scene_namespace, player_digit, bytes)
        SELECT realm, scene_namespace, right(player_address, 1), -sum(octet_length(key) + value_size)
        FROM gone GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
        ON CONFLICT (realm, scene_namespace, player_digit) DO UPDATE SET bytes = t.bytes + EXCLUDED.bytes;
    ELSE
        INSERT INTO worlds.player_storage_totals AS t (realm, scene_namespace, player_digit, bytes)
        SELECT realm, scene_namespace, right(player_address, 1), sum(size)
        FROM (SELECT realm, scene_namespace, player_address, octet_length(key) + value_size AS size FROM written
              UNION ALL
              SELECT realm, scene_namespace, player_address, -(octet_length(key) + value_size) FROM gone) moved
        GROUP BY 1, 2, 3 HAVING sum(size) <> 0 ORDER BY 1, 2, 3
        ON CONFLICT (realm, scene_namespace, player_digit) DO UPDATE SET bytes = t.bytes + EXCLUDED.bytes;
    END IF;
    RETURN NULL;
END;
$$;

-- running build: worlds.player_storage.player_storage_count_insert only counts the write, in a table that build does not read
-- running build: worlds.player_storage.player_storage_count_delete only counts the write, in a table that build does not read
-- running build: worlds.player_storage.player_storage_count_update only counts the write, in a table that build does not read
-- running build: worlds.player_storage.player_storage_count_truncate only counts the write, in a table that build does not read
CREATE TRIGGER player_storage_count_insert AFTER INSERT ON worlds.player_storage
REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION worlds.count_player_storage();
CREATE TRIGGER player_storage_count_delete AFTER DELETE ON worlds.player_storage
REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION worlds.count_player_storage();
CREATE TRIGGER player_storage_count_update AFTER UPDATE ON worlds.player_storage
REFERENCING OLD TABLE AS gone NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION worlds.count_player_storage();
CREATE TRIGGER player_storage_count_truncate AFTER TRUNCATE ON worlds.player_storage
FOR EACH STATEMENT EXECUTE FUNCTION worlds.count_player_storage();

INSERT INTO worlds.player_storage_totals (realm, scene_namespace, player_digit, bytes)
SELECT realm, scene_namespace, right(player_address, 1), sum(octet_length(key) + value_size)
FROM worlds.player_storage GROUP BY 1, 2, 3;
