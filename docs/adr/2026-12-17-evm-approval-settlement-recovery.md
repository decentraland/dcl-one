# Recover named approval settlements without another send

A named relay claim prevents duplicate submissions across devices. If the
sending process exits before settlement, its retry task loses the result.

Keep the live retry path. Add a bounded handler to the shared notification
dispatcher. A replacement can complete the same atomic quota, claim and app
outcome write using the original token. It has no send or cancellation path.

For direct signing, require a durable lookup key before broadcasting. A
checkpoint failure refuses the send. Recheck the nonce lock after writing.
Recovery requires a matching chain, hash, signer and nonce from the RPC.
For a pending hosted submission, record the provider ID and endpoint digest.
Require a successful read of that ID in a broadcast status on that endpoint.
For all routes, including forwarded requests, a validated send response
can be saved independently before the settlement transaction.

Apply the additive schema first. Each enabled fleet worker runs the handler
in its existing notification dispatcher. A single route lease could leave
the only worker with the matching credentials waiting behind an owner that
cannot verify those rows. PostgreSQL assigns individual rows under
`SKIP LOCKED` and a one-minute retry deadline. API-only replicas stand down.

Any enabled worker can settle a provider-confirmed hash. For a signed hash,
require a configured RPC for the recorded collections chain. For a hosted
lookup, require the digest of the configured transaction endpoint including
the relayer ID. Apply these filters before the eight-row limit. A skipped
row keeps its attempt count and original deadline. After claiming, still
verify the actual RPC chain ID or hosted response before settlement.

Keep at least one matching worker for each active provider and chain.
A missing lookup, provider change or lost response before a hosted ID or
forwarded hash is saved can leave the outcome unknown. Dispatcher progress
and logs cover claimed rows only. Monitor the count and oldest deadline
of due rows with zero attempts separately. A growing backlog can indicate
a chain or provider with no compatible worker.

```sql
SELECT count(*), min(next_attempt)
FROM explore_api.auth_relay_recovery
WHERE attempts = 0 AND next_attempt <= timezone('UTC', now());
```

Never infer acceptance from a signed hash or resubmit on timeout. Evidence
expires with the existing claim. Older replicas still suppress duplicates
but cannot create or process these checkpoints.

Named approvals allow 16 waiters per signer and wait up to two seconds for
admission. Saturation returns a retryable 503. Budget separate connections
for the nonce lock and the checkpoint. Retire a hosted lookup before
cancelling at the provider, on terminal failure or when the reservation
has already been consumed. If retirement fails, skip cancellation so
recovery can still verify the original transaction.

## Relays without an approval ID

Unnamed sends queue on the signer as before, independent of the named
approval waiter limit and admission deadline. Direct relays using a
database nonce lock require at least two pool connections. Reserve one
after acquiring the local signer mutex so a checkpoint can commit
independently while the other connection holds the nonce lock. A pool
with only one connection fails closed before sending.

Create the new foreign keys at the end of the object pass. Take their
lock on the reservation log with `NOWAIT` to prevent an active purchase
from blocking later purchases through a waiting migration. A conflict
rolls back the migration so the operator can retry before rollout.

Use the quota reservation as the recovery key for these sends. Store one
lookup in `economy.relay_recovery` per transaction. The same dispatcher
checks a separate batch using the provider rules above. Lock the original
reservation and recheck the evidence and attempt number before completing
accounting. A concurrent cancellation, refund or live settlement takes
precedence over an earlier provider read.

Stop automatic lookup after the one-day quota window. Keep unresolved
evidence with the reservation for investigation.

## Identical retries without an approval ID

Checkout can submit the same signed execution after a lost response.
Use the chain and case-normalized signed call digest to coordinate replicas.
Admit one validator under the wallet lock before mutable policy checks,
then release the lock for RPC. A one-minute lease fences a stalled or
interrupted validator. Bind that attempt to quota atomically. Keep the
result for one day, matching quota and recovery. A terminal provider
failure can have a hash for accounting and still lack an accepted result.

Return the accepted hash or an uncertain result on repeat submissions.
Two existing checkout flows need explicit retries while a signed nonce
remains usable. Match the 60-second grant hold in
`library/shop/checkout/pendingGrant.ts` and the 15-minute sale retry in
`apps/bevy-explorer/src/play/shell/shop/manaFlow.ts`. Limit these windows
to positive MANA approvals for registered checkout spenders, store buys
for the buyer and marketplace purchases paying in MANA for the buyer's
collection items. Keep each attempt separately so refunding a retry
preserves the previous result.

Only a new POST on a locally verifying route can initiate a retry. It
must pass all checks again, including signature verification at the
current contract nonce, and consume quota. If the nonce moved, return
the prior result. A queued direct signer must still hold its attempt
when it checkpoints. The same signed call can execute only once on
chain but additional submissions can spend gas. After 24 hours normal
admission resumes even if the old outcome remains unknown.

## When a wallet may send after a relay error

The burst limit on `POST /transactions` runs before parsing or reading
claims. Even a first request here may repeat a signed call that another
replica accepted. The limit therefore omits `not_sent` for unnamed calls
as well as named approvals. This can prevent wallet fallback for a first
request that hit the limit. A retry delay says when the client can ask
again. It gives no evidence about an earlier send.

| HTTP status and code | Relay response | Client action |
| --- | --- | --- |
| 429 `rate_limited` | `ok: false`, no `not_sent`, positive `Retry-After` in seconds | Keep the outcome unknown, even after the delay. |
| 409 `relay_unknown` or `relay_in_flight` | `ok: false`, no `not_sent` | Check the original outcome before offering another payment. |
| 429 `quota_reached` or `relay_budget_spent` on a proven refusal | `ok: false`, `not_sent: true` | The client may offer wallet payment if its policy allows it. |
| 400 `relay_call_too_large` (the call's gas estimate is over `MAX_GAS_LIMIT`) | `ok: false`, `not_sent: true` | The same. Waiting doesn't change the answer. |

Before rollout, have the Sites and shared checkout owners sign off on the
unnamed burst-limit behavior. Sites must keep the error indeterminate and
avoid a wallet send. Shared checkout must retain the pending credit and
avoid offering a second payment while the outcome is unknown.
