# ADR: A published item's files stay private until its creator sends them to review

- Status: Accepted
- Date: 2026-12-16
- Amends: [Builder item files and documents](2026-11-19-builder-item-files-and-documents.md),
  [Builder access decisions](2026-11-19-builder-access-decisions.md),
  [Builder validator pulls its reviews](2026-11-21-builder-validator-pulls-reviews.md),
  [Preview read grants](2026-12-08-builder-preview-read-grants.md)
  and [Everyone with a role on a Builder collection reads its latest items and files](2026-12-15-builder-roles-read-the-latest-state.md)

## Context

A draft's files open only to the people with a role on its collection. Once
the item was published, every file it named was public, also one its creator
had just saved and not sent to review. A creator who wanted to keep a new
model to themselves until it was ready couldn't.

## Decision

- **The node records what was sent.** `builder.items.sent_files` is NULL while
  a public item has nothing unsent. The first save that changes its files with
  no review open stores the hashes the item named until then. A review request
  of someone with a role on the collection, or a save while a review is open,
  clears it. `DATABASE.md`, "Unsent file changes", lists every write.
- **One predicate reads it.** A published item's file is public while
  `sent_files` is NULL or holds its hash. The hash route, the list of names,
  a preview grant and the count of unpublished uploads share that rule.
- **The current thumbnail is always public.** Lists, sales and the shop show
  the latest name and image of a published item, so its thumbnail is readable
  when saved. So are the same bytes under another file name of that item.
- **Only files are private.** The name, description, category and the rest of
  the item, with the hashes it names, stay readable.
- **The whole role reads unsent files.** The creator and managers the chain
  gives a standard collection, and the managers of a linked collection's
  provider, read them signed. Minters, curators and everyone else don't.
- **The item says it has unsent files.** Its body carries `has_unsent_files:
  true`, for every reader, while it names a file outside the set. Without it a
  client couldn't tell which version to show.
- **Everyone else sees the approved version.** `/create` shows them the
  files the content server holds for the item, under its latest text and
  thumbnail. An item that was never approved shows a message instead.
  A curator can't open Preview in World while such an item exists: the
  desktop client asks the Builder for the latest files. Minters don't have
  that preview.
- **An approval takes only what was sent.** When a curator opens a review, the
  creator's unsent files stay private, the curator sees the approved version,
  and `/create` refuses the approval before any signature. It pins a smart
  wearable's new video only once it was sent.

## Consequences

- A creator who undoes a change has no unsent files, though the set stays
  until the next review request.
- An unsent file counts toward its uploader's unpublished uploads.
- A chain copy that is behind shows a collection's first approval late. A save
  until then counts as part of the first review, so its files are public.
- A creator or manager gets 503 for an unsent file while the chain copy is
  stale. Public files still open.
- A validator that claims a request after its review was rejected and the
  creator saved new files gets 404 for those. The request then settles like
  any other it can't finish.
- A change saved before this decision has no set, so its files stay public.

## Feasibility

The [design feasibility gate](../design-feasibility.md) applies, since the
answer depends on the chain copy and on every replica. Outcome: READY, with
any number of replicas. The rule is SQL over rows written in the transaction
of each save and request, so no replica keeps state for it.

## Alternatives considered

- **A `sent` mark on each file name.** A replaced file's row is gone, so an
  approved video or a reverted change would lose its mark.
- **Comparing with the deployed entity.** The content server can be behind or
  unreachable, and an item under review differs from it by design.
- **Keeping the approved copy in the builder.** The content server already
  holds it.
- **Hiding the flag from people without a role.** The hashes are in the body
  already, and a client would only learn the same from a 404.
