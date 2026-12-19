# The connector role under a lease

Status: Accepted

Date: 2026-12-11

Updated: 2026-12-18

## Context

A rolling deployment can run a fleet primary and an API replica at the same time. If the primary serves sockets without taking a lease, the replica can acquire the lease while the primary is still admitting players. Both processes would run island subscribers.

## Decision

Every connector candidate takes the `comms-connector-primary` job lease, including the default primary in a single-process deployment. All candidates share a database and lease namespace. Only the holder admits players and runs the island subscriber.

- A term is a span in which the process holds the lease. While a term is open the process admits `/ws` and `/ws/v4` upgrades and runs the island subscriber.
- Between terms an upgrade is answered `503` with `Retry-After: 5`, the answer a draining connector already gives.
- When the process loses the lease, or shuts down, the term ends: every socket closes with 1012, then the subscriber stops. The process stands by for the lease and opens the next term when it has it.
- A term opens only after the sockets of the previous one are gone, so a socket never outlives its term.
- `/health` does not depend on the role. Its `server` check fails only on shutdown.

`CONNECTOR_ENABLED` defaults to `FLEET_JOBS_ENABLED`. Every candidate requires `JOB_LEASES_ENABLED=true`. API candidates also require `CONNECTOR_ROLE_LEASED=true` and `NATS_URL`. Leaving `CONNECTOR_ROLE_LEASED` unset on the primary still requires it to acquire the lease.

Probes and upgrades share a short-lived generation check. Registration and token signing verify ownership in their transactions. The subscriber checks ownership before committing a new removal dispatch. A committed dispatch can finish and record its outcome across a handoff.

## Consequences

We accept a signalling reconnect even on a single primary to prevent overlapping ownership when another candidate starts. A PostgreSQL restart, failover or keepalive timeout that loses the lease closes every signalling socket on the holder with code 1012. Players can remain in their LiveKit rooms but receive no island changes until they reconnect. The process also loses its other fleet leases on that session.

Upgrades receive 503 until a candidate acquires the lease. After the database recovers, the standby poll can add up to `JOB_LEASE_POLL_MS` plus 25% jitter. Discovery and client retries add further delay. The polling interval alone cannot bound recovery time.

Before enabling takeover, stop any older unleased owner and deploy the [gateway routing change](https://github.com/decentraland/dcl-one/pull/5110). Keep Cast on a designated presenter and drain its presentations separately. See the [rolling deployment steps](../../infra/containers/README.md#rolling-a-catalyst-api).

## Not decided here

- The per-wallet realm rows of a deployment audience. A new holder can only borrow a fresh row, so a changed island waits for the row to lapse.
- A shorter poll for this lease than for the fleet jobs.
