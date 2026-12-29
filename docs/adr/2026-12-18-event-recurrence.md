# Install the window index before moving event renewal to the expiry dispatcher

## Decision

Explore computes occurrence dates when a local event is created or edited. Public, operator and signed writes share this logic. Mirrored events retain the source schedule.

The 1,000-date window bounds write cost, ranking fanout and storage. An hourly event lasting a year needs 8,761 dates including both endpoints. Truncating it permanently would drop events from listings and notifications after about six weeks. The existing expiry dispatcher renews full windows nearing their end, including those written by earlier versions. The lease name remains stable for mixed deployments.

An imported event, and one the node adopted from its mirror, holds only the dates its source had expanded until someone edits it. The same pass extends these shorter series, for rules bounded by an end date and for rules bounded by a count. Only an expansion shows whether a short series is complete, so each one is looked at once a day at most near its end. The index is keyed by the end of the rule and keeps ended series out of the read. The pass adds no occurrence that has already ended, because the community counts take each stored date in the past for an event that was held.

Apply the schema update for the partial index before rolling out API replicas. It replaces the older index of the same name, built from the stored rows. No event rewrite is needed. For rollback, the older scheduler can take over the same lease.
