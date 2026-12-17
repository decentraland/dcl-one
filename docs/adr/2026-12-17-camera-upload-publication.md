# Publish Camera photo contributions during upload

## Decision

Both upload routes commit the image, its community ranking contributions,
the photo event and any trial receipt together after storing both blobs.
A successful upload can be deleted immediately without losing its contribution.
Private photos count too. A publication failure fails the request and leaves
the owner free to try again. A lost response after commit is still ambiguous.
The publication marker deduplicates work for one photo ID. A second upload
gets a new ID.

Deletion withholding for reused hashes is released in the same transaction.
Camera mutations serialize their verdicts on the affected hashes in PostgreSQL.
A rejection still takes precedence. Each server refreshes its local projection
from committed data. Storage collection can reclaim unreferenced bytes after
a rollback.

## Rollout and rollback

Drain older Camera writers and their open transactions before the final startup
check. A clean start skips the leased repair job. An older writer can commit
pending work after an earlier check, so check again after draining.

```sql
SELECT EXISTS (SELECT 1 FROM camera_reel.images WHERE NOT ranking_published);
```

If this returns true, ensure an eligible replica runs `camera-photo-ranking`.
Restart an eligible replica if needed. Restore missing blobs before expecting
the backlog to drain. After it clears, restart the remaining replicas to drop
the registration. A failed or timed out check keeps the repair job available.

For rollback, restore a repair owner before accepting uploads from older writers.
Keep the [Credits scan](../../DATABASE.md#camera-reel-photo-events-workload)
enabled in mixed fleets. The existing schema and photo event format serve both
versions.
