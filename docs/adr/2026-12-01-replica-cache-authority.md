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
Server cancellation prevents a dropped locked read from retaining a pool slot
for the pool's longer default statement timeout.

Keep public display memos independent of SQL on cache hits. Every serve runs
5-second followers even when fleet jobs or mirrors are disabled. Serialize small
Explorer projection read-and-install operations with startup and manual reload.
Do not serve an obsolete manifest when its replacement's bytes are unavailable.

For world index pages, anonymous pick counts, active credit packs and Camera's
retained withholding overlay, use one
revision row in the owning schema. Statement triggers cover all SQL writers and
TRUNCATE in the source transaction. A transactional singleton increment orders
concurrent commits and disappears on rollback. Polling these cheap revisions
recovers missed signals and avoids periodic full catalogue scans. Changed page
revisions permit request-driven refill; pack changes reload the active set.
Camera re-reads only touched hashes after local writes and reloads its full
retained overlay after an observed revision change. Tag page fills with their starting revision so an old in-flight read cannot
install a current generation. Retain display fallback values after refresh
failure. Existing catalogue publication and order-book keys remain authoritative
for their own inputs.

## Consequences

Healthy display propagation takes at most one polling interval plus successful
query and refill time. A SQL outage has no finite freshness promise; display
fallback and strict authority have deliberately different availability contracts.
No notification connection, transport dependency or generic cache framework is
required. Owner revision rows serialize writes within their domain and add one
small row update per modifying statement. Readers add scalar probes, while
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
