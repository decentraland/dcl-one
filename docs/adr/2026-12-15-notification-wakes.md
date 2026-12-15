# Wake notification jobs after durable changes

## Decision

A producer signals when a consumer can make progress. A confirmed LAND
publication is the first example. A signed transaction can fail, and a raw
log can disappear during a rewrite. Only the fenced publication makes
a range eligible. Social owns recipient filtering and cursor advancement.
The same division applies to marketplace notices, events and delivery queues.

Keep the existing per-job leases, eligibility checks, checkpoints, retry
rules and recovery timers. Each participating server shares a PostgreSQL
listener. It maps a topic to one pending wake per interested job. A wake
cannot authorize a grant or identify a recipient. On startup and after a
disconnect, the consumer checks its durable inputs again. A timer also
covers a missed signal, an old producer and work that becomes due without
a write. This includes expiry, reminders and retries.

## Consequences

The listener needs one additional session per participating server.
No additional broker or event table is required. The source transaction
and the signal have different failure boundaries. A failed post-commit
signal delays processing until another wake or the scheduled pass.
Signals inside a transaction disappear on rollback and can prevent
commit if PostgreSQL exhausts its notification queue.

Watch publication-to-notice delay, outstanding work, database calls per
pass and notification queue usage. Keep existing intervals until recovery
latency and load are measured under traffic. The listener cannot guarantee
exactly-once delivery to an external provider or repair an already sent
notice after a deep chain rewrite.

## Rollout

Producers and consumers can adopt the hint independently. Preserve their
existing names and durable state across overlap and rollback. Verify a
disconnected listener, standby takeover, duplicate input and a rolled-back
enqueue. The separate [flag publisher](2026-12-15-shared-feature-flags.md)
changes lease names and needs a coordinated cutover.

See [listener behavior](../../DATABASE.md#periodic-job-wake-ups) and
[the producer and consumer mapping](../../DATABASE.md#notification-wake-sources).
