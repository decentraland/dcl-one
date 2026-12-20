# Keep Content and Worlds publication local

## Decision

A successful publish commits to this server. Content and Worlds never
enqueue or forward deployments to a second server. External publication
would require a separate explicit action by the publisher. Peer sync,
inbound mirrors, local indexing and asset conversion retain their existing
behavior.

The authenticated forwarding views expose historical rows. Authorized
retry requests return 503 and leave those rows unchanged. No process
claims, sends or expires records in either forwarding outbox. Queued and
sending states in that history describe the last recorded attempt.
We keep the tables so upgrades preserve the records and older binaries
can still read the schema.

## Rollout and rollback

Before deploying, disable both destinations on every old replica and
drain any in-flight sends. An older binary with a destination can still
send queued deployments. Review outstanding records before rolling back
and keep both destinations unset on rollback.

Remove these retired options from launch arguments before upgrading.
The corresponding environment variables have no effect on the new binary.

| Launch option | Environment variable |
| --- | --- |
| `--content-forward-upstream-url` | `CONTENT_FORWARD_UPSTREAM_URL` |
| `--worlds-forward-upstream-url` | `WORLDS_FORWARD_UPSTREAM_URL` |
| `--forward-max-attempts` | `FORWARD_MAX_ATTEMPTS` |
| `--forward-retry-base-secs` | `FORWARD_RETRY_BASE_SECS` |

Verify that a fresh publish is locally readable, creates no outbox row
and starts neither `content-forward` nor `worlds-forward`. Verify a retry
cannot change a historical record. Retention of existing records is now
an operator decision.
