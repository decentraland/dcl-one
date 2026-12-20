-- Catalyst v2: presence domain: the user-count history archive (one snapshot
-- per collector pass: archipelago peers, islands and hot scenes, per-scene
-- occupancy, per-world membership, a per-day rollup). Distinct from live
-- presence (comms' voice presence, the worlds presence map), which follows
-- the transport and is never persisted.
--
-- Derived from catalyrst/crates/catalyrst-presence/migrations/0001_presence.sql
-- with every timestamp `timestamp without time zone` UTC, bigint identities,
-- the address arrays kept as jsonb (read as a unit, never filtered by member)
-- with their count checked, and the five indexes no statement read dropped.
-- The collector writes a pass in one transaction behind DATA_WRITES_ENABLED.

CREATE SCHEMA presence;

CREATE TABLE presence.snapshots (
    id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
    taken_at timestamp without time zone NOT NULL DEFAULT timezone('UTC', now()),
    peers_count integer NOT NULL DEFAULT 0,
    islands_count integer NOT NULL DEFAULT 0,
    hot_scenes_count integer NOT NULL DEFAULT 0,
    scenes_polled integer NOT NULL DEFAULT 0,
    scene_users_total integer NOT NULL DEFAULT 0,
    worlds_polled integer NOT NULL DEFAULT 0,
    active_worlds integer NOT NULL DEFAULT 0,
    world_users_total integer NOT NULL DEFAULT 0,
    worlds_live_total integer
);

-- current: ORDER BY taken_at DESC LIMIT 1 (and the latest-snapshot sub-select of the two current lists).
CREATE INDEX snapshots_taken_at_idx ON presence.snapshots (taken_at DESC);

-- A daily summary cannot be recovered once any of its input was swept.
CREATE TABLE presence.retention_progress (
    singleton boolean PRIMARY KEY CHECK (singleton),
    incomplete_through date
);

-- A previous collector may already have swept part of the oldest surviving
-- UTC day. A new archive starts with no incomplete day.
INSERT INTO presence.retention_progress (singleton, incomplete_through)
SELECT true, min(taken_at)::date FROM presence.snapshots;

CREATE TABLE presence.peer_snapshots (
    snapshot_id bigint NOT NULL REFERENCES presence.snapshots(id) ON DELETE CASCADE,
    address varchar(42) NOT NULL,
    parcel_x integer,
    parcel_y integer,
    position_x double precision,
    position_y double precision,
    position_z double precision,
    last_ping bigint,
    PRIMARY KEY (snapshot_id, address)
);

CREATE TABLE presence.island_snapshots (
    snapshot_id bigint NOT NULL REFERENCES presence.snapshots(id) ON DELETE CASCADE,
    island_id text NOT NULL,
    peer_count integer,
    max_peers integer,
    center_x double precision,
    center_y double precision,
    center_z double precision,
    radius double precision,
    PRIMARY KEY (snapshot_id, island_id)
);

CREATE TABLE presence.hot_scene_snapshots (
    snapshot_id bigint NOT NULL REFERENCES presence.snapshots(id) ON DELETE CASCADE,
    scene_id text NOT NULL,
    name text,
    base_x integer,
    base_y integer,
    users_count integer,
    parcel_count integer,
    creator text,
    description text,
    PRIMARY KEY (snapshot_id, scene_id)
);

-- Per-scene occupancy: `pointer` is the base parcel "x,y", `realm` the
-- genesis realm; `addresses` the lowercase wallets in the scene.
CREATE TABLE presence.scene_occupancy (
    snapshot_id bigint NOT NULL REFERENCES presence.snapshots(id) ON DELETE CASCADE,
    taken_at timestamp without time zone NOT NULL,
    pointer text NOT NULL,
    scene_name text,
    realm text NOT NULL DEFAULT 'main',
    addresses jsonb NOT NULL,
    count integer NOT NULL,
    PRIMARY KEY (snapshot_id, pointer, realm),
    CONSTRAINT scene_occupancy_count_matches CHECK (count = jsonb_array_length(addresses))
);

-- scene_history: WHERE pointer = $1 ORDER BY taken_at DESC LIMIT $2.
CREATE INDEX scene_occupancy_pointer_idx ON presence.scene_occupancy (pointer, taken_at DESC);

CREATE TABLE presence.world_membership (
    snapshot_id bigint NOT NULL REFERENCES presence.snapshots(id) ON DELETE CASCADE,
    taken_at timestamp without time zone NOT NULL,
    world_name text NOT NULL,
    addresses jsonb NOT NULL,
    count integer NOT NULL,
    live_users integer,
    PRIMARY KEY (snapshot_id, world_name),
    CONSTRAINT world_membership_count_matches CHECK (count = jsonb_array_length(addresses))
);

-- world_history: WHERE world_name = $1 ORDER BY taken_at DESC LIMIT $2.
CREATE INDEX world_membership_world_idx ON presence.world_membership (world_name, taken_at DESC);

-- The per-UTC-day rollup the collector upserts after each pass; derived,
-- rebuilt by re-aggregating the day's snapshots.
CREATE TABLE presence.daily_stats (
    date date PRIMARY KEY,
    snapshots_taken integer NOT NULL DEFAULT 0,
    peak_peers integer NOT NULL DEFAULT 0,
    avg_peers double precision NOT NULL DEFAULT 0,
    peak_hot_scene_users integer NOT NULL DEFAULT 0,
    peak_scene_users integer NOT NULL DEFAULT 0,
    peak_world_users integer NOT NULL DEFAULT 0
);

-- One visit per pointer and wallet. Retention deletes the latest observation
-- only once all earlier observations are outside retention too.
CREATE TABLE presence.scene_visitor (
    pointer text NOT NULL,
    wallet text NOT NULL,
    taken_at timestamp NOT NULL,
    snapshot_id bigint NOT NULL REFERENCES presence.snapshots(id) ON DELETE CASCADE,
    PRIMARY KEY (pointer, wallet)
);
CREATE INDEX scene_visitor_window ON presence.scene_visitor(pointer,taken_at);
CREATE INDEX scene_visitor_snapshot ON presence.scene_visitor(snapshot_id);
CREATE INDEX scene_visitor_expiry ON presence.scene_visitor(taken_at);

CREATE FUNCTION explore.visit_window() RETURNS interval LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT interval '30 days'
$$;

CREATE FUNCTION explore.lock_visit_totals() RETURNS void LANGUAGE sql VOLATILE AS $$
    SELECT pg_advisory_xact_lock(hashtextextended('explore.place_visit_totals', 0))
$$;

CREATE FUNCTION explore.visit_positions(doc jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT CASE WHEN jsonb_typeof(doc->'positions') = 'array' THEN doc->'positions' ELSE '[]'::jsonb END
$$;

-- The same ownership rule drives both the cached value and its exact fallback.
CREATE FUNCTION explore.visit_pointers(target text) RETURNS SETOF text LANGUAGE sql STABLE AS $$
    WITH pointers AS (
        SELECT p.base_position AS pointer FROM explore.place p
        WHERE p.id = target AND p.world IS FALSE AND p.disabled IS FALSE
        UNION
        SELECT jsonb_array_elements_text(explore.visit_positions(p.raw))
        FROM explore.place p WHERE p.id = target AND p.world IS FALSE AND p.disabled IS FALSE
    ), observed AS MATERIALIZED (
        SELECT pointer FROM pointers x WHERE (SELECT min(v.taken_at)
            FROM presence.scene_visitor v WHERE v.pointer = x.pointer) IS NOT NULL
    ), owned AS MATERIALIZED (
        SELECT pointer FROM observed x WHERE target = COALESCE(
            (SELECT p.id FROM explore.place p
             WHERE p.world IS FALSE AND p.disabled IS FALSE AND p.base_position = x.pointer
             ORDER BY p.deployed_at DESC NULLS LAST, p.id LIMIT 1),
            (SELECT p.id FROM explore.place p
             WHERE p.world IS FALSE AND p.disabled IS FALSE
               AND p.raw->'positions' @> jsonb_build_array(x.pointer)
             ORDER BY p.deployed_at DESC NULLS LAST, p.id LIMIT 1)
        )
    )
    SELECT pointer FROM owned
$$;

CREATE FUNCTION explore.distinct_visitors(pointers text[], as_of timestamp) RETURNS integer LANGUAGE sql STABLE AS $$
    WITH owned AS MATERIALIZED (SELECT unnest(pointers) AS pointer)
    SELECT count(DISTINCT v.wallet COLLATE "C")::integer FROM owned x JOIN presence.scene_visitor v USING (pointer)
    WHERE v.taken_at > as_of - explore.visit_window()
      AND (v.taken_at <= as_of OR EXISTS (
          -- Clock skew can put the latest sample in the future.
          SELECT 1 FROM presence.scene_occupancy o WHERE o.pointer = v.pointer
            AND o.taken_at > as_of - explore.visit_window() AND o.taken_at <= as_of
            AND o.addresses ? v.wallet
      ))
$$;

CREATE FUNCTION explore.local_visits(target text, as_of timestamp) RETURNS integer LANGUAGE sql STABLE AS $$
    WITH owned AS MATERIALIZED (SELECT explore.visit_pointers(target) AS pointer)
    -- A single pointer has one row per wallet already. With a skewed
    -- timestamp, fall back to the exact archive check below.
    SELECT CASE WHEN (SELECT count(*) FROM owned) = 1 AND NOT EXISTS (
        SELECT 1 FROM presence.scene_visitor WHERE pointer = (SELECT min(pointer) FROM owned)
            AND taken_at > as_of
    ) THEN (
        SELECT count(*)::integer FROM presence.scene_visitor
        WHERE pointer = (SELECT min(pointer) FROM owned) AND taken_at > as_of - explore.visit_window()
    ) ELSE (
        SELECT explore.distinct_visitors(ARRAY(SELECT pointer FROM owned), as_of)
    ) END
$$;

-- A missing total means zero. A deadline is conservative across multiple
-- parcels. A repeated wallet can expire on one parcel before its last visit.
CREATE TABLE explore.place_visit_totals (
    place_id text PRIMARY KEY,
    visitors integer NOT NULL CHECK (visitors >= 0),
    valid_from timestamp NOT NULL,
    valid_until timestamp NOT NULL
);
CREATE INDEX place_visit_due ON explore.place_visit_totals(valid_until);

CREATE FUNCTION explore.refresh_visits(parcels text[], extra text[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    ids text[];
    as_of timestamp;
BEGIN
    IF COALESCE(cardinality(parcels), 0) + COALESCE(cardinality(extra), 0) = 0 THEN
        RETURN;
    END IF;
    -- A mapping change can move several parcels between places. Use one
    -- transaction fence across trigger calls, including snapshot expiry
    -- followed by occupancy. Re-read after waiting under READ COMMITTED.
    PERFORM explore.lock_visit_totals();

    SELECT array_agg(id ORDER BY id) INTO ids FROM (
        SELECT unnest(extra) AS id
        UNION
        SELECT candidate.id FROM unnest(parcels) x CROSS JOIN LATERAL (
            SELECT p.id FROM explore.place p WHERE p.world IS FALSE AND p.disabled IS FALSE
                AND p.base_position = x
            UNION ALL
            SELECT p.id FROM explore.place p WHERE p.world IS FALSE AND p.disabled IS FALSE
                AND p.raw->'positions' @> jsonb_build_array(x)
        ) candidate
    ) affected WHERE id IS NOT NULL;
    IF ids IS NULL THEN RETURN; END IF;
    as_of := timezone('UTC', clock_timestamp());

    -- Use index endpoints for the deadline. Keep exact reads enabled when
    -- clock skew hides the newest observation until a later snapshot.
    WITH bounds AS MATERIALIZED (
        SELECT id, array_agg(x) AS pointers, min(first_seen) + explore.visit_window() AS deadline, max(last_seen) AS latest
        FROM unnest(ids) id CROSS JOIN LATERAL explore.visit_pointers(id) x
        CROSS JOIN LATERAL (
            SELECT min(taken_at) first_seen, max(taken_at) last_seen
            FROM presence.scene_visitor WHERE pointer = x AND taken_at > as_of - explore.visit_window()
        ) times GROUP BY id
    ), saved AS (
        INSERT INTO explore.place_visit_totals(place_id, visitors, valid_from, valid_until)
        -- Reuse ownership from the same statement snapshot. A single parcel
        -- already has unique wallets. Future observations need archive checks.
        SELECT id, CASE WHEN cardinality(pointers) = 1 AND latest <= as_of THEN (
                   SELECT count(*)::integer FROM presence.scene_visitor
                   WHERE pointer = pointers[1] AND taken_at > as_of - explore.visit_window()
               ) ELSE explore.distinct_visitors(pointers, as_of) END, as_of,
               CASE WHEN latest > as_of THEN as_of ELSE deadline END
        FROM bounds WHERE deadline IS NOT NULL ORDER BY id
        ON CONFLICT (place_id) DO UPDATE SET visitors = excluded.visitors,
            valid_from = excluded.valid_from, valid_until = excluded.valid_until
        RETURNING place_id
    )
    DELETE FROM explore.place_visit_totals t WHERE place_id = ANY(ids)
        AND NOT EXISTS (SELECT 1 FROM saved WHERE saved.place_id = t.place_id);
END
$$;

-- Re-evaluate both sides of a reassignment even if the collector is idle.
CREATE FUNCTION explore.remap_visits() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    parcels text[] := '{}';
BEGIN
    IF TG_OP = 'UPDATE' AND
       (OLD.id, OLD.base_position, OLD.world, OLD.disabled, OLD.deployed_at, OLD.raw->'positions')
       IS NOT DISTINCT FROM
       (NEW.id, NEW.base_position, NEW.world, NEW.disabled, NEW.deployed_at, NEW.raw->'positions')
    THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' AND NOT OLD.world AND NOT OLD.disabled THEN
        parcels := ARRAY[OLD.base_position] || ARRAY(SELECT jsonb_array_elements_text(
            explore.visit_positions(OLD.raw)));
    END IF;
    IF TG_OP <> 'DELETE' AND NOT NEW.world AND NOT NEW.disabled THEN
        parcels := parcels || ARRAY[NEW.base_position] || ARRAY(SELECT jsonb_array_elements_text(
            explore.visit_positions(NEW.raw)));
    END IF;
    IF cardinality(parcels) > 0 THEN
        PERFORM explore.lock_visit_totals();
        -- Most catalogue rows have no locally observed parcel.
        IF EXISTS (
            SELECT 1 FROM unnest(parcels) x
            WHERE (SELECT min(taken_at) FROM presence.scene_visitor WHERE pointer = x) IS NOT NULL
        ) THEN
            PERFORM explore.refresh_visits(parcels, ARRAY[OLD.id, NEW.id]);
        END IF;
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER remap_visits AFTER INSERT OR UPDATE OR DELETE ON explore.place
FOR EACH ROW EXECUTE FUNCTION explore.remap_visits();

CREATE FUNCTION presence.forget_visitors() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    -- Cascading retention may remove a still-active sample. Expired ones
    -- already have a deadline and are handled by the bounded snapshot pass.
    PERFORM explore.refresh_visits(ARRAY(SELECT DISTINCT pointer FROM removed
        WHERE taken_at > timezone('UTC', statement_timestamp()) - explore.visit_window()), NULL);
    RETURN NULL;
END
$$;
CREATE TRIGGER forget_visitors AFTER DELETE ON presence.scene_visitor
REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION presence.forget_visitors();

CREATE FUNCTION presence.observe_visitors() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM explore.lock_visit_totals();
    INSERT INTO presence.scene_visitor (pointer, wallet, taken_at, snapshot_id)
    SELECT DISTINCT ON (o.pointer, a.wallet) o.pointer, a.wallet, o.taken_at, o.snapshot_id
    FROM observations o CROSS JOIN LATERAL jsonb_array_elements_text(o.addresses) a(wallet)
    WHERE o.pointer <> '' AND a.wallet <> ''
      AND o.taken_at > timezone('UTC', statement_timestamp()) - explore.visit_window()
      AND o.taken_at <= timezone('UTC', statement_timestamp()) + interval '5 minutes'
    ORDER BY o.pointer, a.wallet, o.taken_at DESC, o.snapshot_id DESC
    ON CONFLICT (pointer, wallet) DO UPDATE
       SET taken_at = excluded.taken_at, snapshot_id = excluded.snapshot_id
       WHERE (scene_visitor.taken_at, scene_visitor.snapshot_id) < (excluded.taken_at, excluded.snapshot_id);
    PERFORM explore.refresh_visits(ARRAY(SELECT DISTINCT pointer FROM observations WHERE pointer <> ''), NULL);
    RETURN NULL;
END
$$;
CREATE TRIGGER observe_visitors AFTER INSERT ON presence.scene_occupancy
REFERENCING NEW TABLE AS observations FOR EACH STATEMENT EXECUTE FUNCTION presence.observe_visitors();

-- Bound physical cleanup even on a snapshot with no occupied scenes.
CREATE FUNCTION presence.expire_visitors() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM explore.lock_visit_totals();
    DELETE FROM presence.scene_visitor v USING (
        SELECT pointer, wallet FROM presence.scene_visitor
        WHERE taken_at <= timezone('UTC', statement_timestamp()) - explore.visit_window()
        ORDER BY taken_at LIMIT 4096 FOR UPDATE SKIP LOCKED
    ) old_rows WHERE (v.pointer, v.wallet) = (old_rows.pointer, old_rows.wallet);
    PERFORM explore.refresh_visits(NULL, ARRAY(
        SELECT place_id FROM explore.place_visit_totals
        WHERE valid_until <= timezone('UTC', statement_timestamp())
        ORDER BY valid_until LIMIT 100));
    RETURN NULL;
END
$$;
CREATE TRIGGER expire_visitors AFTER INSERT ON presence.snapshots
FOR EACH STATEMENT EXECUTE FUNCTION presence.expire_visitors();

-- Install capture before starting the post-commit, resumable archive scan.
-- New writes during the scan use the same monotonic comparison.
CREATE TABLE presence.visitor_seed (
    singleton boolean PRIMARY KEY CHECK (singleton),
    first_id bigint NOT NULL,
    through_id bigint NOT NULL
);
INSERT INTO presence.visitor_seed(singleton, first_id, through_id)
SELECT true, min(id), max(id) FROM presence.snapshots
WHERE taken_at > timezone('UTC', statement_timestamp()) - explore.visit_window()
HAVING count(*) > 0;

-- Only migration writes this set. Keep the archive scan outside the
-- projection lock. A later transaction refreshes the latest committed
-- membership, including any samples captured during the scan.
CREATE TABLE presence.visitor_seed_pointer (
    pointer text PRIMARY KEY
);

CREATE FUNCTION presence.seed_visitors() RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
    seed presence.visitor_seed%ROWTYPE;
    batch_start bigint;
    changed text[];
BEGIN
    SELECT * INTO seed FROM presence.visitor_seed FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT min(id) INTO batch_start FROM (
        SELECT id FROM presence.snapshots WHERE id BETWEEN seed.first_id AND seed.through_id
        ORDER BY id DESC LIMIT 64 FOR KEY SHARE
    ) batch;
    IF batch_start IS NULL THEN
        SELECT array_agg(pointer) INTO changed FROM (
            SELECT pointer FROM presence.visitor_seed_pointer ORDER BY pointer LIMIT 100
        ) pending;
        IF changed IS NOT NULL THEN
            PERFORM explore.refresh_visits(changed, NULL);
            DELETE FROM presence.visitor_seed_pointer WHERE pointer = ANY(changed);
            RETURN true;
        END IF;
        DELETE FROM presence.visitor_seed;
        RETURN false;
    END IF;
    -- Filter superseded samples before the upsert. Even a failed UPDATE
    -- predicate would lock a live wallet for the remainder of the batch.
    WITH latest AS MATERIALIZED (
        SELECT DISTINCT ON (o.pointer, a.wallet) o.pointer, a.wallet, o.taken_at, o.snapshot_id
        FROM presence.scene_occupancy o CROSS JOIN LATERAL jsonb_array_elements_text(o.addresses) a(wallet)
        WHERE o.snapshot_id BETWEEN batch_start AND seed.through_id
          AND o.pointer <> '' AND a.wallet <> ''
          AND o.taken_at > timezone('UTC', statement_timestamp()) - explore.visit_window()
          AND o.taken_at <= timezone('UTC', statement_timestamp()) + interval '5 minutes'
        ORDER BY o.pointer, a.wallet, o.taken_at DESC, o.snapshot_id DESC
    ), captured AS (
        INSERT INTO presence.scene_visitor (pointer, wallet, taken_at, snapshot_id)
        SELECT l.pointer, l.wallet, l.taken_at, l.snapshot_id FROM latest l
        WHERE NOT EXISTS (
            SELECT 1 FROM presence.scene_visitor v
            WHERE (v.pointer,v.wallet) = (l.pointer,l.wallet)
              AND (v.taken_at,v.snapshot_id) >= (l.taken_at,l.snapshot_id)
        )
        ORDER BY l.pointer, l.wallet
        ON CONFLICT (pointer, wallet) DO UPDATE
           SET taken_at = excluded.taken_at, snapshot_id = excluded.snapshot_id
           WHERE (scene_visitor.taken_at, scene_visitor.snapshot_id) < (excluded.taken_at, excluded.snapshot_id)
        RETURNING pointer
    )
    INSERT INTO presence.visitor_seed_pointer(pointer)
    SELECT DISTINCT pointer FROM captured ON CONFLICT DO NOTHING;
    UPDATE presence.visitor_seed SET through_id = batch_start - 1;
    RETURN true;
END
$$;
