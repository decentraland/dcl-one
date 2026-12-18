# Place visits from presence observations

The archive records up to 100 occupied scenes per snapshot. An hourly
deduplication of every observation in a 30-day window repeatedly expands
millions of wallets. A place can also gain or lose a parcel between samples.

Presence keeps the latest observation for each pointer and wallet when
occupancy is written. A retention sweep removes the derived entry with
its source snapshot. The collector continues to use its existing schedule
and lease. Legacy collectors also populate the projection because the
trigger runs in PostgreSQL.

Explore resolves current place ownership and applies the 30-day window
when a local count is requested. A single pointer normally needs only an
index range count. A place spanning several active pointers needs a
distinct wallet count across those pointers. Mirrored totals take priority.

This adds storage and write overhead to the archive. See the
[workload and rollout](../../DATABASE.md#place-visits-workload) for the
upgrade cost, the old worker during rollout, and rollback.
