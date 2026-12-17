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

Apply the additive schema first. Configure eligible dispatcher replicas
with the same chain and hosted provider. A missing lookup, provider change
or lost response before a hosted ID or forwarded hash is saved can leave
the outcome unknown. Watch unresolved age in dispatcher progress and logs.
Never infer acceptance from a signed hash or resubmit on timeout. Evidence
expires with the existing claim. Older replicas still suppress duplicates
but cannot create or process these checkpoints.
