# Delegated LAND deployments run in a separate Catalyst process

Status: Proposed, 2026-12-22

A creator can have a time-limited parcel grant from a LAND operator without
having an on-chain role. Creator Hub supports a custom deployment server.
A grant for this operation must cover the whole scene, even when the client
sends its files in batches.

## Decision

Run `catalyst linker` on its own HTTPS origin. Only this process receives a
dedicated operator wallet. The normal `serve` process, the client and the
grant publisher have no need for the key. The configured grant source is a
trusted authority to delegate use of that wallet. Limit its on-chain rights
to the parcels that need delegation.

The linker verifies the creator's signed entity ID, checks the content hash
of the scene and uses Catalyst's parcel validator. All its parcels must be
granted to the same creator at signing time. The linker replaces the creator
chain with its own signature over that same ID and submits the original
files to a fixed Catalyst. The target sees the operator as deployer and
still checks the upload under its normal rules.

Check the creator and require an active grant before reading files. Combine
active grants for that creator and recheck every parcel before signing.
Skip invalid rows so a typo cannot block unrelated creators. A valid list
replaces the entire snapshot, even when no usable grants remain.

Limit bytes during receipt and reserve forwarding capacity only after
receipt. This keeps slow senders from occupying all four forwarding slots.

## Consequences

The target owns staging and commit. Any replica with the same wallet, grants
and target can handle the next batch. A missing staged scene requires the
client to start again. Changing the wallet during an upload can also require
a restart. Each replica refreshes grants independently. An outage of the
grant source stops signing once the last snapshot expires.

This process serves Creator Hub and CLI deployments. It does not introduce
a web scene editor or persist projects. See the [operator guide](../../services/catalyst/docs/linker.md).
