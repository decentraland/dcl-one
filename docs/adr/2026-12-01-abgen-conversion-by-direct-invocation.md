# ADR: Locally published entities are handed to abgen by direct invocation

- Status: Accepted
- Date: 2026-12-01

## Context

Scenes are converted to asset bundles by abgen, an external generator that
runs as an AWS Lambda function. The function reads an entity from a content server's address and
writes its bundles. It has to learn which entities this node published itself: an entity synced
from another catalyst or mirrored from another worlds server is that server's to convert.

The node already commits each local publish in one database transaction and announces it on the
`new_deployment` and `world_authority` channels. It has no message-bus client for the hand-off and
needs none: one function receives the work.

## Decision

**The node hands a locally published scene, and each scene of a world it hosts, to the abgen
function by invoking it directly.** An operator turns the hand-off on with one setting, `ABGEN_LAMBDA_FUNCTION`, the
full ARN of the converter function dedicated to the node's direct invocations: the same image as the
queue-fed converter, with its own small reserved concurrency, so the node's traffic cannot take the
queue-fed converter's capacity. When that function is at its cap, Lambda holds asynchronous events
and retries them. Empty, it is off under every node posture. It requires `PUBLIC_URL`, which
builds the content address the function receives. The function accepts only content hosts on its
own allowlist, by exact host match, so a change of the node's public host reaches that allowlist
first: otherwise every send is still answered 202 and every conversion fails inside the function.
The node refuses to start with the setting and
no `PUBLIC_URL`, or a value that is not a Lambda function ARN, or no AWS credentials.

**The queue is a Postgres table, `ops.abgen_conversion`, one row per entity.** A leased job
(`abgen-conversion`, one `serve` process) fills it with a reconcile over `content.local_entities`
with `content.deployments`, and over `worlds.world_scenes` rows with no `mirror_source`. The
publish path is not changed. The job wakes at once on the node's own notifications and also
reconciles every minute: a notification only wakes it, and the reconcile reads the tables. Entities
synced from other catalysts and mirrored worlds are never queued, nor are scenes of a world an
operator blocked.

**Held entities are not sent.** After a row is claimed and before the invocation, the job skips an
entity whose id is on the content denylist, and a world scene whose world is blocked by an operator
or on the name deny list, because the node does not serve them and the function would only fail.
The checks use the denylist and name deny list instances the node's routes consult, since the remote
denylist and the name normalization exist only in the node's process, not in SQL. A skipped row
ends `skipped`, its attempt uncounted and with no invocation, and does not count as `failed`. The
catch-up sweep deletes it after an hour, so the reconcile queues the entity and it is checked again
without a new publish.

**One send is one asynchronous Lambda invocation.** A signed `POST` (AWS Signature Version 4,
`X-Amz-Invocation-Type: Event`) carries `{"entityId", "contentServerUrl"}`:
`<PUBLIC_URL>/content` for a Genesis entity and `<PUBLIC_URL>/worlds-content-server` for a world
scene. Lambda answers 202 once it queued the event. The node sends one request at a time, at most
one a second; that gap paces the sends, not the conversions running in the function, whose
concurrency the function's reserved cap bounds. 429, 5xx, a timeout and a transport error retry with a doubling delay up to 12
attempts, and a pass ends at its first retryable failure. A refusal of the configuration (401, 403,
404, or no credentials) is not the entity's: the row stays `queued`, its attempt uncounted, and all
sending pauses with a delay that doubles to five minutes until a send succeeds. Any other answer
ends the row `failed`. A stored error for a 4xx answer holds the status and the error type only,
never the body. The request is signed in the process, without an AWS SDK. Credentials come from the
container credentials endpoint that EKS Pod Identity provides (`AWS_CONTAINER_CREDENTIALS_FULL_URI`,
`https`, or `http` at a loopback or a container credentials address; the relative URI variable is
not read), else from `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`.

**Delivery is at least once.** A send is bounded at about 20 s (a 5 s credentials read and a 15 s
request) and skips its pacing wait on shutdown, so it normally finishes before the process stops.
A process stopped mid-send, or a `finish` that fails after a 202, sends the entity again when its
claim expires; if that was the row's last allowed attempt, the row ends `failed`, for an operator
to requeue. The function treats a repeated entity as already converted.

**The node publishes to no message bus.** Delivery is a call to the function that converts.

## Consequences

- The invoking role needs permission to invoke the function, and the function must allow it. Both
  are deployment configuration.
- A terminal row of an active entity is kept, since deleting it would queue the entity again. The
  catch-up reconcile sweeps, a bounded batch at a time, the terminal rows of entities that are no
  longer active, so the table holds the node's active local scenes plus the open rows. An operator
  requeues a `failed` row by updating it.
- A deploy to the write API records `content.local_entities` provenance for a scene only, so the
  hand-off covers locally published scenes and world scenes.
- One request is in flight, at most one a second: a node's history is sent over time, and an
  unreachable function costs one bounded send each five seconds. How many conversions run at once is
  the dedicated function's reserved concurrency, not the send gap; events above it wait in Lambda.
- Moving the node's public host needs the function's content host allowlist updated first.
- The `abgen_conversion_*` series report sends by outcome, the open rows and the oldest open row's
  age ([metrics](../../services/catalyst/docs/metrics/abgen.md)).
