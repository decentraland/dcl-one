# ADR: Separate the ABGen converter from its deployment

- Status: Proposed
- Date: 2026-12-29

## Context

Explorer needs bundles for locally published scenes, wearables and emotes. Catalyst
already [queues conversions and invokes Lambda](2026-12-01-abgen-conversion-by-direct-invocation.md).
Conversions have bursty CPU and memory demand. The node must be able to keep serving
traffic while the converter is idle, building assets or being updated.

## Decision

Keep the converter in `services/abgen` under the [backend layout](2026-10-19-organizing-library-services-folders.md).
Its Rust workspace, codec sources, templates, Cargo lock and Nix inputs move together.
The native bindings share converter code and fixtures. The Lambda image contains
the handler, runtime data and runtime libraries. Catalyst builds independently.
The scene CLI keeps its own pinned binary.

Operators should be able to host conversion wherever they run DCL One. Keep
conversion and publication in the service, with deployment-specific dispatch
in Catalyst. The standalone `abgen` server generates bundles on demand for
HTTP reads. It has no asynchronous submission contract with Catalyst today.
The proposed self-hosted backend must accept authenticated jobs, survive
restarts and expose results for the same verification as Lambda. Keep automatic
conversion disabled when no backend is configured.

## Managed deployment

DEV uses Lambda because local publishes arrive in bursts and Catalyst already
supports asynchronous invocation. That lets the converter sit idle without
paying for warm workers and preserves the queue's retry and verification rules.

Build and test a Linux ARM64 image on changes to the service or its build workflow.
Only successful builds on main supply an archive and checksum for a specific commit.
Infrastructure owns deployment by digest, the previous version for rollback, execution
roles, storage and concurrency. A new build by itself changes no running function.

Use asynchronous direct invocation and no provisioned concurrency. Each conversion
can start cold. Storage and log retention have costs even when there are no jobs.
When scene execution is enabled, use a separate tenant-isolated Lambda with a matching
image and a log-only role. The converter alone has access to the output store.

## Validation and rollback

Exercise a candidate against separate storage before changing the node configuration.
Verify both platform manifests and their objects, Bevy variants, scene LODs and retries
through the serving path. Check measured runtime, memory, concurrency and failure rates.
Keep the current target and result CDN together until that evidence and a rollback
test are available. The existing database queue and publication rules stay unchanged.
