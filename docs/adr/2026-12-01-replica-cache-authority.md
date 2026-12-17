# Replica cache authority and display convergence

- Status: Accepted
- Date: 2026-12-01

## Decision

Use shared SQL for world/player stored-value reads and local blob moderation
checks. A completed write is visible through another replica without waiting for
a local cache expiry or a notification. SQL failure does not permit a retained
stored value or withheld bytes to be served. Content operator denial, Camera
withholding and independently fetched remote denylists remain separate sources.
Root serve attaches authority to the existing Storage instance and pool; Storage
uses two documented read-only SQL edges without an upward crate dependency.
Callers already holding a transaction pass its connection to Storage. Authority
checks have a 5-second total budget and a server statement budget capped at
2 seconds, preserving shorter caller budgets. A passed connection outside a
transaction scopes the setting in one outer transaction on that connection.
Canonical content responses and stored poster hits use one authority statement
and a borrowed read handle bound to their Storage instance and hash. Image
responses include operator pointer denials in that statement. Invalid identifiers
are rejected before SQL; authority errors return noncacheable server errors.
Server cancellation prevents a dropped locked read from retaining a pool slot
for the pool's longer default statement timeout.

Keep public display memos independent of SQL on fresh hits. Every serve runs
5-second followers for background projections even when fleet jobs or mirrors
are disabled. Anonymous pick counts use a shared 5-second freshness window
per serving replica. The first nonempty cached catalogue request after expiry
checks the SQL revision before reusing counts. This removes idle polling.
Concurrent readers share the check and can incur its latency once per window.
Signed and cache-disabled reads still fetch counts directly. Serialize small
Explorer projection read-and-install operations with startup and manual reload.
Manifest startup failure leaves the document unavailable and permits background
repair. Read a replacement before swapping the held document; clear the previous
document if that read fails or is cancelled. Metadata changes for an unchanged
CID reuse its bytes.

For world index pages, anonymous pick counts, active credit packs and Camera's
retained withholding overlay, use one
revision row in the owning schema. Transition-table triggers cover all SQL writers,
skip empty or unchanged display projections before taking a singleton lock, and
conservatively invalidate on TRUNCATE in the source transaction. A transactional singleton increment orders
concurrent commits and disappears on rollback.

World index pages and the active pack list use lazy
invalidation. Each replica keeps one pending signal per domain. The first
request, the next eligible request after a signal, or the first request after
five seconds checks the domain revision. A signal that prompts an early
check starts a one-second gap after the check completes. Further signals
stay pending in that interval. Cold and scheduled checks impose no gap.
Concurrent requests share the check. A changed revision invalidates the
cached generation. Only requested keys
refill. Existing TTLs still apply. Local pack edits clear the list and purchase
admission continues to read the current offer from PostgreSQL.

Camera re-reads only touched hashes after local writes and reloads its full
retained overlay after an observed revision change. Tag lazy fills with their
starting generation so an old in-flight read cannot become current. Concurrent
requests share a fill by key. Unrelated pages can refill concurrently.
Release excess retained entries when concurrent fills complete or are cancelled.
Refills have a 5-second
total budget and a server statement budget capped at 2.5 seconds. Retain display
fallback values after refresh failure. Existing catalogue publication and order-book keys remain authoritative
for their own inputs.

## Shared refresh on serving replicas

Each serving process uses the existing database listener for seven topics.
Anonymous pick counts remain independent of this listener. Selected writers
signal the corresponding reader after commit in a separate statement so queue
saturation cannot abort the source edit. Every five seconds the listener
checks the five background markers together for each pool. The two
on-demand readers check their markers when requested, even if the listener
is unavailable. Each pending signal survives until a request consumes it or
the process exits. A cancelled check requires the next request to retry.

Each shared-cache probe has a 500 ms total budget and a 400 ms server statement cap.
On failure, an eager reader checks its source independently. A lazy
reader keeps the last marker and retries on demand after one second.
Concurrent requests can use an unexpired display of the current generation
while a marker check runs. Cold readers wait for that check. Only a domain
read can supply the new data. Eager readers keep individual metrics and job reports.

## Consequences

Idle world index, pack and pick caches do no SQL work. A busy replica may perform two extra
revision queries in a five-second interval, plus any checks prompted by
signals. The first request pays for the check and any needed refill. Under
healthy SQL, a missed signal is detected on the first request after the
five-second check interval. SQL outages can extend that delay. Display requests
can use retained data while purchases still require an authoritative read.
The world index and pack readers reuse the existing listener. The independent
pick check adds up to one query per five seconds under continuous demand.
Owner revision rows serialize writes within their domain and add one
small row update per statement that changes its display projection. Readers add scalar probes, while
strict value/blob reads add SQL work on the request path. Production throughput
and latency must be measured for the deployment workload.

A byte guard decides at its SQL read boundary; it cannot recall responses already
in flight or govern an external public origin's copies. Replicas sharing the
catalogue must also have access to its referenced blobs. Missing local bytes are
unavailable, and do not waive moderation checks. Existing public routes and scoped
storage keys remain unchanged. The accepted storage-cache configuration keys no
longer enable stale world/player values.

Independent pool, rollback, restart, stale-fill, held-connection and migration
checks cover these contracts. `DATABASE.md` specifies the SQL ownership edges,
writer coverage and operational freshness limits.
