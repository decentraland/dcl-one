# ADR: A published item's changes stay private until its creator sends them to review

- Status: Accepted
- Date: 2026-12-16
- Amends: [Builder item files and documents](2026-11-19-builder-item-files-and-documents.md),
  [Builder access decisions](2026-11-19-builder-access-decisions.md),
  [Builder validator pulls its reviews](2026-11-21-builder-validator-pulls-reviews.md),
  [Preview read grants](2026-12-08-builder-preview-read-grants.md)
  and [Everyone with a role on a Builder collection reads its latest items and files](2026-12-15-builder-roles-read-the-latest-state.md)

## Context

A draft opens only to the people with a role on its collection. Once the item
was published, everything its creator saved was public at once: the text, the
data and every file, also before they sent it to review. A creator who wanted
to keep a new version to themselves until it was ready couldn't.

## Decision

- **The node records what was sent.** `builder.items.sent_files` is NULL while
  a public item has nothing unsent. The first save that changes its text, its
  data, its mappings or its files with no review open stores the hashes the
  item named until then. A review request of someone with a role on the
  collection clears it. A save under an open review with nothing unsent is part
  of that review, so it records nothing. `DATABASE.md`, "Unsent item changes",
  lists every write.
- **Who edits the item reads its latest version.** That is the creator and
  managers the chain gives a standard collection, and the managers of a linked
  collection's provider.
- **Everyone else gets the approved version, whole.** While an item has unsent
  changes, the node builds the body that curators, minters and any other
  signer read from the active entity its content holds at the item's URN:
  name, description, data, metrics, mappings, files and thumbnail. No item
  route gives them the changes, nor their hashes. The same goes for a search by
  name, the contents of a minted item and the forum topic.
- **An item never approved shows its name alone.** The body has no
  description, data, files or thumbnail, and `/create` shows a message in
  place of the model. The latest name stays, as a label. An entity on the
  content denylist counts as none.
- **The body says which version it is.** `unsent_changes` is `visible` (the
  changes), `approved` or `withheld`, and absent with nothing unsent. Beside
  the changes, `approved_thumbnail` names the approved image, for pages that
  show what is on sale with a plain image, such as the Shop's "My store".
- **Some fields are never unsent.** Tags are live without a review, so
  everyone reads the latest. `utility` and `requiredPermissions` are in no
  entity, so there is no approved copy: everyone reads the latest, and they
  don't count as a change. Neither do the metrics, which the editor corrects by
  itself. The chain decides price, beneficiary, rarity and supply.
- **A smart wearable's video is the last one sent.** The entity doesn't hold
  it.
- **The file routes follow the same rule.** A published item's file is public
  while `sent_files` is NULL or holds its hash. So is any file of an active
  wearable or emote, which the content server gives to anyone already: the
  Builder serves it from the content tree when its own no longer has it. The
  approved version therefore needs no other host, and Preview in World shows it
  to a curator, since the desktop client reads the same two routes.
- **An approval takes only what was sent.** When a curator opens a review, the
  creator's changes stay private, the curator sees the approved version, and
  `/create` refuses the approval before any signature while there is any unsent
  change. Later saves don't send them either. The node refuses an item's
  approval too, and the data a linked collection's approval signs, since both
  attest the item's latest content hash. It records a standard collection's
  approval, which the chain has already made. An approval pins a smart
  wearable's new video only once it was sent.
- **The validator reviews only what was sent.** A claim leaves out an item
  changed since and not sent. A request left with none settles as superseded.

## Consequences

- A creator who undoes a change still has it marked as unsent until the next
  review request. Everyone else reads the approved version, which is the same;
  only the approval of a review a curator opened is refused.
- A creator can't ask for a review while one is open. So with unsent changes
  under a review a curator opened on a standard collection, the curator
  rejects it first, and then the creator sends them. A linked item's manager
  can send them at once.
- A change first made under a review a curator opened, with nothing unsent
  before, joins that review and is public.
- An unsent file counts toward its uploader's unpublished uploads.
- A chain copy that is behind shows a collection's first approval late. A save
  until then counts as part of the first review, so it is public.
- A creator or manager gets 503 for an unsent file while the chain copy is
  stale. Public files still open.
- The approved version is what this node's content holds. While the content is
  behind, or misses an approved entity, the item reads as never approved.
- `/create` offers no Preview in World to a curator while an item of the
  collection is withheld, since the desktop client loads every item.
- Minters get no Preview in World, also with nothing unsent: they only send
  copies of approved items.
- An item's curation still gives a curator the latest content hash, a digest
  that opens no file, and whether the latest version has mappings.
- A change saved before this decision has no set, so it stays public.

## Feasibility

The [design feasibility gate](../design-feasibility.md) applies, since the
answer depends on the chain copy and on every replica. Outcome: READY, with
any number of replicas. The rule is SQL over rows written in the transaction
of each save and request, so no replica keeps state for it.

## Alternatives considered

- **A `sent` mark on each file name.** A replaced file's row is gone, so an
  approved video or a reverted change would lose its mark.
- **Comparing with the deployed entity.** An item under review, or rejected,
  differs from it by design.
- **Keeping the approved copy in the builder.** The node's content already
  holds it.
- **Building the approved version in the client.** Every client would need the
  rule, and the changes would still travel to people who can't see them.
