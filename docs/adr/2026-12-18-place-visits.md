# Place visits from presence observations

- Status: Accepted
- Date: 2026-12-18

The archive records up to 100 occupied scenes per snapshot. An hourly
deduplication of every observation in a 30-day window repeatedly expands
millions of wallets. A place can also gain or lose a parcel between samples.

Presence keeps the latest observation for each pointer and wallet when
occupancy is written. A retention sweep removes the derived entry with
its source snapshot. The collector continues to use its existing schedule
and lease. Legacy collectors also populate the projection because the
trigger runs in PostgreSQL.

Explore stores a sparse total for each visited place. Occupancy batches
and changes to parcel assignments refresh the affected places under a
PostgreSQL transaction lock. Counting distinct wallets across the affected
parcels avoids a second wallet membership table. The cost depends on the
number of visitors in those places, including on repeat sightings.

A place's earliest possible expiry bounds the lifetime of its total. The
snapshot pass refreshes up to 100 due totals, including on an empty pass.
The API joins the total for ranking and display and recomputes expired
values before pagination, even if collection has stopped. Mirrored totals
take priority.

This adds storage and write overhead to the archive. See the
[workload and rollout](../../DATABASE.md#place-visits-workload) for the
upgrade cost, the old worker during rollout, and rollback.

### Ownership and rollout

Explore owns `place_visit_totals` and the functions in the `explore`
schema that resolve parcels, refresh totals and recount expired values.
They live in `schemas/34_presence.sql` so that the presence tables they
read exist before the functions and triggers are installed. The
[trigger inventory](../../DATABASE.md#triggers-across-areas) lists the
work that these calls add to writes by the collector and archive cleanup.

Keep `explore.place_visits` until all old collectors and readers have
drained and rollback no longer uses them. Track its removal in the
[rollout checklist](https://github.com/decentraland/dcl-one/pull/5045).

### Operating the collector

The migrator builds deferred indexes before seeding visitors. Live writes
can still overlap the concurrent build. Each affected place needs a
recount of its active wallets even for repeat visits. The top 100
scenes limit does not cap that history. Watch the busiest places by
distinct wallets over 30 days and monitor advisory lock waits in
`pg_locks` alongside collector duration and place write latency. Each new
sighting changes indexed timestamps. Check `n_dead_tup` and
`last_autovacuum` for `presence.scene_visitor` in `pg_stat_user_tables`
before tuning per-table vacuum thresholds.
