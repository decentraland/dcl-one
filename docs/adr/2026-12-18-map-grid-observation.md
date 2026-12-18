# Map grid observation

- Status: Accepted
- Date: 2026-12-18

One leased builder publishes the map grid. Every serving process needs a
local copy, including API replicas with fleet jobs disabled. Register the
reader beside the other Explorer projections before the mirror switch.
The shared listener receives commit hints about the grid, its check time
and the last build error. A shared five-second probe covers missed hints,
older writers and listener downtime.

The SQL observation is only a hint. Each process compares it with the
installed revision, check time and missing-source reason. A discrepancy
triggers the normal independent read. A changed grid always receives a
higher stamp. A failed decode keeps the previously installed grid, so the
next eligible observation can retry the same revision. After a failed
download or decode, wait at least two seconds before another attempt for
that stamp. Double the delay up to one minute. A newer stamp bypasses
that wait. The download checks the observed stamp in SQL. If publication
wins the race, the next hint or probe fetches the replacement. Replicas stagger downloads by up to 255 ms, including on
publish hints. A confirmation can advance
freshness without loading the grid again.

The independent ten-second timer is retired. The new probe checks two
primary keys twice as often in a statement that already runs, reducing
round trips while adding lookup work. Existing builders and readers can
coexist during deployment and rollback without a schema change.
