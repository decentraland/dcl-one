# Dispatch queued notifications in one job

## Decision

Each eligible Catalyst server runs one `notification-dispatch` task.
Modules record work in the transaction that makes it eligible or publish
a range in a durable index. They register handlers for those inputs.
The dispatcher runs the handlers when the shared PostgreSQL listener
receives a topic or the next deadline arrives. No process starts per event.

The dispatcher supports 24 handlers with wake sources and seven scheduled
handlers for Credits reminders and summaries, badge recounts, presence
sweeps, broadcast retention, place vote scoring and [Camera event repair](2026-12-17-camera-upload-publication.md). Each handler has at most one pass in
flight. A handler with a wake source can keep one pending signal.
A single scheduler polls active passes concurrently and sleeps until
the next deadline or signal. Network waits, panics and retry delays leave
other handlers runnable. All handlers share a Tokio task. Synchronous
blocking or CPU-heavy work would stall them all, so handlers must yield
and move blocking computation to a blocking pool. On shutdown the
dispatcher releases idle leases immediately and releases each remaining
lease when its pass finishes, within the server's shutdown budget.

A handler that stops cooperatively during shutdown or after losing its
lease returns an I/O error with `std::io::ErrorKind::Interrupted`. In both
cases the dispatcher preserves the pass count, last error and failure
count. On lease loss it also drops the guard and returns the handler to
standby.

Use `JobContext::interruptible` only for operations that are safe to drop
and retry. A durable, deduplicated insert qualifies when the consumer
also polls the queue. For example, if the Credits daily summary commits
just before cancellation, the wake and progress message may be lost.
The next alerts pass still finds the row, and retrying the insert cannot
queue a duplicate. For an external send, finish the current effect and
record its outcome before stopping.

## Channels and delivery

| Source | Decision and result |
| --- | --- |
| Builder publication terms | The API stores the acceptance and attempts delivery. After a retryable failure, settlement starts a best-effort wake for `builder-terms-forward` without delaying the response. The handler keeps the original lease, row claims and retry limits. It follows the earliest deadline, checking again in one to sixty seconds while work remains and every five minutes when idle to recover missed signals and abandoned claims. |
| Social inbox | The producer commits the notice and its email decision together. Visible notices are readable immediately. The email handler checks templates, consent and signing before sending. A LAND transfer has no email template. |
| Community voice | The dispatcher checks the persisted room generation and current room state before sending an ended event to the selected audience through the existing RPC and WebSocket streams. Peer replicas deliver to their own sockets. |
| Shop availability and Credits purchases | The dispatcher drains separate email queues. Waitlist cancellation, payment reversal and sender eligibility stay specific to each queue. |
| Moderation, financial alerts and Shop activity | The relevant handler delivers to its configured operator channel under its own retry and ownership rules. |

A single dispatcher can use several durable queues. Keeping the queues
preserves their transaction boundaries and recipient checks. Direct
interactive messages, address verification and test sends keep their
request or socket protocols. Generic inbox entries do not create a new
WebSocket message type.

## Concurrency and recovery

Use existing lease names for the handlers so an older server and a new
dispatcher cannot both own the same route. Replicas may have different
mail credentials or write permissions. One lease over the whole dispatcher
could put a queue on a server unable to deliver it. Each eligible replica
therefore competes only for the routes it can run. A takeover checks
durable inputs even if the previous owner missed a signal. The operator
console lists the local dispatcher and labels its held leases as `handler`.
Each handler has its own status, pass count, progress and last error.
A successful pass clears the handler error. A successful lease poll clears
a connection error even when another server owns the lease. Losing a
session preserves the existing failure count and retry deadline. The console
also reports standby and ineligible handlers. Each lease acquisition applies
the startup jitter.

The dispatcher recognizes a lost lease when the keeper reports it or when a
transaction finds that another owner has claimed the handler’s lease. Either
can happen first. The dispatcher returns the handler to standby and records
`dcl_job_runs_total` with `outcome="interrupted"`. The interrupted pass leaves
the completed pass count and retry history unchanged. If the handler returned
an error, a warning includes the handler name and error details. Panics still
count as failures. A database error checking the lease, on its own, follows
the normal failure and retry path.

Keep the sender and signing configuration consistent on all replicas
eligible for Social email and on all Credits writers. With the existing
policies, a Social owner without credentials holds mail until expiry and
a Credits writer without a sender marks receipts skipped. Shop waitlist
delivery explicitly leaves the lease to a mail-capable peer unless the
fleet is configured to skip delivery.

Only a confirmed LAND publication makes a range eligible. Social checks
the publication again before committing the notices and cursor. A signal
alone carries no recipient or permission. Recovery deadlines cover older
producers, lost signals, expiry, reminders and retries.

## Consequences

The listener needs one additional session per participating server.
No additional broker or event table is required. The source transaction
and the signal have different failure boundaries. A failed post-commit
signal delays processing until another wake or the scheduled pass.
Writers send the new hints only after the outer transaction commits.
Place ingestion signals each page, prune or final transaction that queues
a hook, even when a later page fails. Producers that may queue email can
use `queue_notifications` to signal only pending mail, or use
`insert_notifications_without_wake` and send a `DELIVERY` wake unconditionally
after the outer commit. Inbox-only writes need no delivery wake.
The underlying work survives a full PostgreSQL notification queue.
High-volume index, catalogue and activity handlers batch early wakes
for a quarter of the recovery interval, with a one-second minimum.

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
