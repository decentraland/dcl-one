# ADR: Self-hosted ABGen conversion jobs

- Status: Proposed
- Date: 2026-12-29

## Context

[ABGen](2026-12-29-abgen-lambda.md) converts locally published scenes, wearables
and emotes. The managed deployment uses Lambda for intermittent demand. An
operator with existing compute and storage needs the same automatic conversions
without AWS credentials or a request that waits for conversion.

## Decision

Catalyst chooses one submission endpoint at startup. With neither configured,
automatic conversion stays off. `ABGEN_LAMBDA_FUNCTION` selects the existing
[asynchronous invocation](2026-12-01-abgen-conversion-by-direct-invocation.md).
`ABGEN_WORKER_URL` selects a bearer-authenticated POST of the same `entityId`
and `contentServerUrl` to an operator's worker. Reject mixed configuration.
Never switch providers automatically. The node keeps eligibility, leases,
attempt accounting, denylist checks and verification in one place.

Run the same converter with `--worker`. It accepts jobs for one node origin
and serves finished objects separately. One process owns a persistent local
volume. It records up to two distinct jobs, including the active conversion,
before answering 202. A duplicate pending job shares that acceptance. A full
queue answers 429 so the node retains the backlog in PostgreSQL. On restart
the worker retries the head, up to three starts per accepted job. A crash
after publishing can repeat a conversion. Objects are replaced atomically
and platform bundles precede their manifest.

Only successful manifests for both platforms at `ABGEN_RESULT_CDN` complete a
conversion. Result reads never start work. The operator exposes that read
path through a public HTTPS origin and protects submission separately.
Scene execution is off by default. Local scene execution requires the Linux
sandbox and its startup check.

## Consequences

A self-hosted worker consumes idle capacity. The operator supplies supervision,
TLS, storage capacity, retention and backups. The single writer bounds CPU
concurrency and limits throughput. Monitor the node's
[queue metrics](../../services/catalyst/docs/metrics/abgen.md) and worker disk
usage. To change providers, drain accepted work, preserve existing results
and change submission and verification settings together on all replicas.
See the [operator instructions](../../services/abgen/README.md#self-hosted-worker).
