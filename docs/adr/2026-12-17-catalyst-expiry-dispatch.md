# Share expiry scheduling within each Catalyst role

Accepted 2026-12-17.

Auth session expiry, validator settlement and storage retention need to make
progress even when no requests arrive. Each has an independent interval,
retry policy and fleet lease. They can share a scheduler within their role.

The serving process registers the following handlers with its existing
`expiry-dispatch` task before startup.

| Handler | Idle interval | Responsibility |
| --- | --- | --- |
| `worlds-scene-eviction` | 1 hour | Delete expired retired scenes in batches of 1,000 |
| `private-voice-chat-expiry` | Configured tick | Expire unanswered calls and notify both parties |
| `auth-api-identity-sweep` | 30 seconds | Sweep expired auth requests, relays and deletion attempts |
| `credits-room-goal-retention` | 1 minute | Remove old room goal events |
| `builder-validation-requests` | 10 minutes | Settle overdue requests and remove old results and signatures |
| `profile-image-jobs-retention` | 1 hour | Remove stale profile rendering jobs |
| `client-events-purge` | 1 hour | Enforce client event retention |
| `credits-fulfillment-maintenance` | Configured interval | Expire stale authorizations, enqueue alerts and purge old challenges, notifications and routes |

The index process starts its own `expiry-dispatch`. It also schedules
retryable SQL maintenance that resumes from committed state. The minute
`trades-count-fold` combines visible counter deltas under a transaction lock.
Each enabled `sale-categories-*` handler processes durable scan and journal
work every two seconds. Both use the same 60-second pass limit as cleanup.
The minute
`account-listings-missing` pass checks for unreferenced missing entries.
The database function skips work when capture is off. Its ten-minute `account-listings-prune` pass drops expired listings
and offers while capture is active. The CLI still performs both operations.
An unreferenced missing entry can keep the reader on its wider path until
the next successful minute pass.

The listing, client event, profile image and retired scene handlers return
after one batch. Profile image, retired scene, both listing and auth
handlers signal whether they have more work. Only a continuation uses
adaptive pacing. Its normal delay is 10 ms. If a batch ran at least
100 ms, wait its elapsed duration capped at 250 ms. If the process pool
was full with zero idle connections before the batch, wait 250 ms.
This sample includes sibling jobs and cannot measure other replicas.
The dispatcher waits after releasing connections. Idle intervals, error
retries and the private voice schedule remain unchanged.

A serialization
conflict (`40001`) rolls back the whole batch. Each listing pass allows
three retries in fresh transactions with a 10 ms wait after each conflict.
A fourth conflict fails the pass so the dispatcher reports the error and
backs off. Client events wait 18 seconds after
each full 5,000-row batch to spread the previous 200-batch hourly budget
across the hour and limit pressure on replicas. This is pacing per leader.
Lease handoff can start a fresh pass. Other failures retry after five
seconds with exponential backoff capped at one minute. These limits keep large
backlogs moving without requiring the entire backlog to fit one deadline.
Single slow batches can still time out. The CLI retains its own batch cap.

Auth expiry handles up to 1,000 rows per ordinary category and follows
100 stale relay claims per page. A fixed cutoff and an ordered cursor let
later claims progress even when earlier claims fail. A full selection
resumes after the same 10–250 ms delay. Failed claims are eligible again on the next scan.
After a scan with failures the relay handler waits 30 seconds before retrying,
even if another category continues sooner. Admission can still reclaim up to
the full request cap.

Private voice expiry also runs one batch at a time. A delete failure returns
to the dispatcher for normal retry. An empty batch waits one tick even
when a locked call remains overdue. A full batch or a productive partial
batch with overdue work resumes
within 10 ms or the configured tick, whichever is shorter. If lease loss,
shutdown or a timeout interrupts a sweep, dropping its claim makes the next
tick eligible. A successful sweep preserves any earlier deadline registered
by another call. Status delivery after deletion remains best effort.

Each handler keeps its previous lease key so old and new replicas contend
for the same work during rollout. The dispatcher applies a 60-second
deadline per pass. Completed batches stay committed. A timed-out handler
backs off independently and resumes from persisted state. Builder queues
curator notices after each settlement commit, before the next database
operation. As before, a process failure between commit and notice can lose
a best-effort notice.

This removes seven independent serving tasks and replaces two index tasks
with one. Lease counts and the number of cleanup responsibilities stay
the same. Observe failures and progress per handler.
