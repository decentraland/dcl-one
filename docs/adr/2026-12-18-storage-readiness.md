# Withdraw replicas on storage failure in declared fleets

A serving process can keep answering health checks after its blob trees
become inaccessible. Routing uploads to it can then fail even while a
second process has working storage.

Use one bounded filesystem probe per process to gate readiness, mutations
and garbage collection. Enable it by default when more than one API
process is declared or the node is a fleet jobs standby. A single process
can enable it with `STORAGE_REQUIRE_AVAILABLE=true`. All commands opening
the blob store use the same fleet settings.
Require pre-existing roots so an absent directory stays absent. Reuse a
short-lived result and keep a timed-out worker in its slot until it returns.
This bounds the number of blocking tasks a stalled filesystem can consume.

Keep liveness and connector readiness independent of blob checks. The
lease holder still owns the connector during a local storage outage.
Socket upgrades do not need blobs, and a standby cannot accept upgrades
until the lease transfers. Keep checking the listener, the shared required
services, the connector term and the broker before routing upgrades.

A shared outage can remove the whole fleet from the HTTP pool.
Provision all roots before deploying. An explicit
`STORAGE_REQUIRE_AVAILABLE=false` permits a coordinated rollback.
A writable but incorrect mount still passes. A probe cannot guarantee
that the next operation will succeed.
