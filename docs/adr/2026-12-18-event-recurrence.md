# Install the window index before moving event renewal to the expiry dispatcher

## Decision

Explore computes occurrence dates when a local event is created or edited. Public, operator and signed writes share this logic. Mirrored events retain the source schedule.

The 1,000-date window bounds write cost, ranking fanout and storage. An hourly event lasting a year needs 8,761 dates including both endpoints. Truncating it permanently would drop events from listings and notifications after about six weeks. The existing expiry dispatcher renews full windows nearing their end, including those written by earlier versions. Only this exception needs background work. The lease name remains stable for mixed deployments.

Apply the additive schema update for the partial index before rolling out API replicas. Existing generated occurrence arrays populate the index. No event rewrite is needed. For rollback, the older scheduler can take over the same lease.
