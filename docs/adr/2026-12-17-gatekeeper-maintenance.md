# Share Gatekeeper scheduling and retain independent ownership

A fleet worker used seven periodic registrations for streams, place removal,
access rechecks and expired media. A single serial pass could let slow owner
resolution delay ingress cleanup. One parent lease would also let a cleanup
standby take authority over unrelated work.

Use the existing dispatcher with a separate media group. Retain each name,
eligibility, retry delay, progress, cancellation signal and lease. Start
one local task only where an operation is eligible. Show the operations as
handlers in fleet administration. Keep the key listener and ban removal
independent. A provider outage must leave other ready futures runnable.

## Rollout

Migrate the additive cleanup table before deploying the new worker. Keep
one lease namespace across versions. With leases disabled, restrict shared
work to one eligible writer. Verify a cleanup standby takes only its allowed
operations and that the oldest due cleanup age recovers after a provider
outage. A rollback leaves queued work until an upgraded owner returns.

Expiry commits a durable deletion intent. The remote deletion has a
five-second bound and is retried after process loss. A name can be reused
for community rooms. Check the current users while excluding new admissions
during deletion. The admission insert trigger and cleanup share a transaction
advisory lock per community. A provider failure rolls back just that room
and leaves its retry due time intact. Database expiry keeps its cadence. The provider accepts a room name without a generation
condition. A request already sent when the network fails may complete
after our deadline. PostgreSQL cannot fence that provider-side interval.
