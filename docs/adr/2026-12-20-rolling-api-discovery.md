# Discovering Catalyst API replicas during a rolling deployment

Status: Accepted

Date: 2026-12-20

## Context

A service address can send a readiness check and a WebSocket upgrade to
different pods. HTTP and [connector ownership](2026-12-11-connector-role-lease.md)
also fail independently. A pod with unavailable storage can still own the
connector. A release can serve two revisions while it drains requests.

## Decision

The full gateway can opt into one headless DNS name for all API and
connector candidates, with a separate Cast presenter. DNS supplies an
ordered set of addresses after sorting and deduplication. The gateway
samples each address and applies independent HTTP and connector pools.
It uses the existing dispatch path for buffered writes. A new address
must qualify even if it replaces another pod under the same name.

A replacement must demonstrate database and configured broker connectivity
at startup. The running API keeps its usual readiness policy. This lets
the gateway prefer healthy peers when one dependency fails locally and
keeps the shared listener reachable during a wider outage.

The release check uses the revision and expected API count from the same
health probes. It requires consecutive matching results across the pool
and a single admitted connector. A mixed deployment can serve traffic
while release verification waits. The deployment controller remains
responsible for scheduling, capacity, draining and rollback.

## Consequences

The DNS name must expose pod addresses even when HTTP readiness fails.
The deployment must isolate the presenter and provide shared storage
or verified replication, one broker and session-affine database access.
The release check observes the gateway's membership. It cannot detect a
pod hidden by DNS or establish that an unrelated worker has rolled out.
Clients reconnect and restore subscriptions on role changes. Presentations
remain local to their host. See the [gateway configuration](../../infra/gateway/README.md#rolling-pods-with-a-headless-service)
and [rollout procedure](../../infra/containers/README.md#rolling-a-catalyst-api).
