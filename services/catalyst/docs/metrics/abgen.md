# Asset-bundle conversion metrics

While `ABGEN_LAMBDA_FUNCTION` is set, the `abgen-conversion` job hands each entity this node
published to the abgen function dedicated to its direct invocations (`services/catalyst/src/abgen.rs`, declared in `FAMILIES` there and
composed into the serve registry in `src/serve_lifecycle.rs`). The series are new: no legacy series
measures this. A family is absent from the scrape until its first observation.

| Series | Type and labels | Observed at | Notes |
|---|---|---|---|
| `abgen_conversion_sends_total` | counter `outcome` = `sent`, `retried`, `blocked`, `failed`, `skipped` | `send_due` | One increment for each invocation answered and for each entity held back: `sent` (Lambda answered 202), `retried` (429, 5xx, a timeout or a transport error with attempts left), `blocked` (401, 403, 404 or no credentials: the row stays queued and sending pauses), `failed` (any other answer, or the attempts spent), `skipped` (held back with no invocation: the entity id is on the content denylist, or its world is blocked by an operator or on the name deny list; the row ends `skipped`, not `failed`). A stale outcome that the claim fence discarded is not counted. |
| `abgen_conversion_open_rows` | gauge | `record_open` | Rows in `ops.abgen_conversion` that are `queued` or `sending`. |
| `abgen_conversion_oldest_open_age_seconds` | gauge, seconds | `record_open` | Seconds since the oldest of those rows was queued; 0 when none is open. |
| `abgen_conversion_failed_rows` | gauge | `record_open` | Rows in `ops.abgen_conversion` that are `failed`. |

Only the serve process holding the job's lease reports the gauges, and it sets all three to 0 when
it loses the lease. Query them with `max(...)` across serve replicas. A growing
`abgen_conversion_oldest_open_age_seconds` means the function is unreachable, throttling or
refusing the node's identity (a blocked send keeps its row open); `last_error` of the oldest open
row says which. Failed rows are entities the function refused individually or that spent their
attempts.

The send gap (one send a second at most) paces invocations, not running conversions: how many
conversions run at once is the dedicated function's reserved concurrency, and above it Lambda holds
the asynchronous events and retries them, so a backlog in the function does not show in these
series. `skipped` rows are neither open nor failed; they are not alerting signals.
