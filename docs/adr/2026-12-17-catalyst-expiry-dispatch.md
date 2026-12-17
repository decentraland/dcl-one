# Share expiry scheduling within each Catalyst role

Accepted 2026-12-17.

Auth session expiry, validator settlement and storage retention need to make
progress even when no requests arrive. Each has an independent interval,
retry policy and fleet lease. They can share a scheduler within their role.

The serving process registers the following handlers with its existing
`expiry-dispatch` task before startup.

| Handler | Interval | Responsibility |
| --- | --- | --- |
| `auth-api-identity-sweep` | 30 seconds | Sweep expired auth requests, relays and deletion attempts |
| `credits-room-goal-retention` | 1 minute | Remove old room goal events |
| `builder-validation-requests` | 10 minutes | Settle overdue requests and remove old results and signatures |
| `profile-image-jobs-retention` | 1 hour | Remove stale profile rendering jobs |
| `client-events-purge` | 1 hour | Enforce client event retention |

The index process starts its own `expiry-dispatch`. Its minute
`account-listings-missing` pass handles missing entries even with capture
off. Its ten-minute `account-listings-prune` pass drops expired listings
and offers while capture is active. The CLI still performs both operations.
An unreferenced missing entry can keep the reader on its wider path until
the next successful minute pass.

Each handler keeps its previous lease key so old and new replicas contend
for the same work during rollout. The dispatcher applies a 60-second
deadline per pass. Completed batches stay committed. A timed-out handler
backs off independently and resumes from persisted state. Builder queues
curator notices after each settlement commit, before the next database
operation. As before, a process failure between commit and notice can lose
a best-effort notice.

This removes five independent serving tasks and replaces two index tasks
with one. Lease counts and the number of cleanup responsibilities stay
the same. Observe failures and progress per handler.
