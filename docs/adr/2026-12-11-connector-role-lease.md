# The connector role under a lease

Status: Accepted

Date: 2026-12-11

Updated: 2026-12-22

## Context

A rolling deployment can run a fleet primary and an API replica at the same time. If the primary serves sockets without taking a lease, the replica can acquire the lease while the primary is still admitting players. Both processes would run island subscribers.

## Decision

Every connector candidate takes the `comms-connector-primary` job lease, including the default primary in a single-process deployment. All candidates share a database and lease namespace. Only the holder admits players and runs the island subscriber.

- A term is a span in which the process holds the lease. While a term is open the process admits `/ws` and `/ws/v4` upgrades and runs the island subscriber.
- Between terms an upgrade is answered `503` with `Retry-After: 5`, the answer a draining connector already gives.
- When the process loses the lease, or shuts down, the term ends: every socket closes with 1012, then the subscriber stops. The process stands by for the lease and opens the next term when it has it.
- A term opens only after the sockets of the previous one are gone, so a socket never outlives its term.
- With NATS configured, a candidate checks broker readiness before each lease attempt. After acquisition it registers the island subscription and waits for a broker round trip before opening admission.
- Loss of broker readiness immediately rejects new upgrades. Once the loss exceeds `CLUSTER_BROKER_GRACE_MS`, an unhealthy holder closes sockets with 1012, stops the subscriber and releases the connector lease. A brokerless standalone primary skips these checks.
- A healthy sample pauses the handoff. Only consecutive healthy samples spanning half the grace period reset the outage clock. Sample every quarter of that recovery window or every 500 ms, whichever is shorter. At the default grace of ten seconds, a link that is down for eight seconds and recovers for only three seconds yields when the next outage is observed.
- A candidate that sees a healthy broker before a lease attempt can contend immediately unless it just yielded. Any candidate that sees its broker unavailable, even before its first term, waits for the full recovery window. A voluntary yield requires the same stable recovery after the normal standby wait.
- `/health` does not depend on the role. Its `server` check fails only on shutdown.
- The role's lease has a database session and keeper of its own. A slow or lost session of the other fleet jobs does not end a term, and losing the role's session does not stop those jobs.

`CONNECTOR_ENABLED` defaults to `FLEET_JOBS_ENABLED`. Every candidate requires `JOB_LEASES_ENABLED=true`. API candidates also require `CONNECTOR_ROLE_LEASED=true` and `NATS_URL`. Leaving `CONNECTOR_ROLE_LEASED` unset on the primary still requires it to acquire the lease.

Probes and upgrades share a short-lived generation check. Registration and token signing verify ownership in their transactions. The subscriber checks ownership before committing a new removal dispatch. A committed dispatch can finish and record its outcome across a handoff.

### Planned rollout

If the next holder belongs to the departing ReplicaSet, players can reconnect to it only to lose their sockets again as the rollout continues. Set `CONNECTOR_ROLLOUT_COHORT` on each candidate to give a ready peer from another cohort first chance. Candidates compare cohorts only for equality. This works in either rollout direction. A new candidate cannot displace a healthy holder.

Use the Kubernetes `pod-template-hash` label only when all candidates share one Deployment. Across Deployments, a different template can make another retiring pod look like a successor. In that case, use a common value for all candidates retiring together and a different one for their replacements, or leave the setting unset.

On planned shutdown the holder closes admission, drains the open term and stops the subscriber before marking its cohort and releasing the lease. A peer from that cohort that wins the advisory lock while the marker is present gives the lock back without claiming a generation. Other candidates contend normally. A configured candidate waits for its HTTP listener to bind before competing. The existing broker readiness checks still apply before contention and before admission.

The [PostgreSQL marker](../../DATABASE.md#fleet-job-leases) normally lasts five seconds, covering a 3 s poll with 25% jitter. A configured candidate warns at startup if its poll including jitter can exceed five seconds. The default 15 s poll can miss the handoff. The marker never extends the HTTP drain. With a short or zero `SERVE_DRAIN_DELAY_MS`, the process may exit and release its marker before even the first 3 s poll.

While the marker matches, a peer reports the deferral and checks the marker every 250–500 ms without taking the lease lock. With a 3 s poll and only same-cohort candidates, allow about 5.5 seconds for the five-second preference and the next retry, plus scheduling, database and broker delays. A new generation invalidates the marker immediately. An occupied lease returns peers to ordinary polling.

A crash, lease loss or broker yield publishes no marker. Missing or blank metadata disables the preference on that process. A busy pool or an unavailable marker leaves normal contention in place. These cases, mixed versions and an interrupted rollout can still cost a second reconnect.

### Realm rows at a handoff

The island subscriber leases one realm row per wallet for 90 seconds, and a new holder can only borrow a row that is still fresh. Without a release, a player who changes island just after a handoff waits for the old row to lapse and for the next five-second retry.

A holder that stops while it still has the lease, on a planned shutdown or a broker yield, first closes its sockets and stops the subscriber. It then lapses the rows it owns and only after that releases the lease. The next holder claims each row at its first attempt, under a new owner epoch and fencing token, and mints from there.

- A row is lapsed only if its session, owner epoch, revision, fencing token, incarnation and renewal time are all the ones this process last wrote. A row another owner took stays with that owner.
- Each batch ends with the check of this connector generation, so a superseded holder frees nothing.
- A row whose last write has no known outcome is skipped, and so is one another transaction has locked. Both keep the 90-second lease.
- The release never waits for a row lock and stops after two seconds. Rows it did not reach keep the lease.

A crash or a lost lease releases nothing. The successor then waits for the lapse, as before.

## Consequences

We accept a signalling reconnect even on a single primary to prevent overlapping ownership when another candidate starts. A PostgreSQL restart, failover or keepalive timeout that loses the lease closes every signalling socket on the holder with code 1012. Players can remain in their LiveKit rooms but receive no island changes until they reconnect. A failure of the role's session alone leaves the other fleet leases of the process in place, and the reverse. Each candidate opens one more PostgreSQL connection for this.

After a clean handoff the successor claims every wallet again, players who stayed on their island included, and sends each a new credential for the same room. Without the release it does the same work once the rows lapse. Until it reaches a wallet, that wallet's `/island-refresh` answers 403, as for any lapsed row. Nobody is removed from a room.

Upgrades receive 503 until a candidate acquires the lease. After the database recovers, the standby poll can add up to `JOB_LEASE_POLL_MS` plus 25% jitter. Discovery and client retries add further delay. The polling interval alone cannot bound recovery time.

An isolated NATS outage can leave PostgreSQL reachable. Voluntary release lets another candidate serve those players while the other leases of the original process continue. A short interruption can recover with existing sockets. Sustained loss also closes sockets in a single-primary deployment with a configured broker.

During a shared broker outage all candidates can enter the recovery wait. If every recovery is shorter than half the grace period, the connector can remain unowned and upgrades receive 503 until a link stabilizes. This avoids repeated socket restarts during short-lived recoveries. Increasing the grace period also lengthens the recovery wait.

The supported range is 3,000 to 300,000 ms. Registering the island subscription temporarily invalidates broker readiness. The minimum grace allows the two-second broker deadline and another readiness sample before a new holder can yield.

The grace period defaults to 10,000 ms and starts at the first observed readiness loss. On a quiet link the [bus supervisor](../../services/catalyst/comms/src/gatekeeper/bus/broker.rs) checks a request and reply on its own inbox every five seconds, with a two-second deadline. A silent partition just after a successful check can therefore add about seven seconds before the connector observes a failure. Scheduling, active broker work, sampling and drain time can add further delay. The SDK ping interval does not control these checks.

Before enabling takeover, stop any older unleased owner and deploy the [gateway routing change](https://github.com/decentraland/dcl-one/pull/5110). Keep Cast on a designated presenter and drain its presentations separately. See the [rolling deployment steps](../../infra/containers/README.md#rolling-a-catalyst-api).

## Not decided here

- A shorter poll for this lease than for the fleet jobs.
