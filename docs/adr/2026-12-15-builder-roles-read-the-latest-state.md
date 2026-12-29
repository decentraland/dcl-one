# ADR: Everyone with a role on a Builder collection reads its latest items and files

- Status: Accepted; amended by [A published item's changes stay private until its creator sends them to review](2026-12-16-builder-unsent-files-stay-private.md)
- Date: 2026-12-15
- Amends: [Builder access decisions](2026-11-19-builder-access-decisions.md),
  [Builder item files and documents](2026-11-19-builder-item-files-and-documents.md),
  [Builder review flow](2026-11-21-builder-review-flow.md),
  [Builder registry from the registry index](2026-12-04-builder-registry-from-the-registry-index.md)
  and [Preview read grants](2026-12-08-builder-preview-read-grants.md)

## Context

The owner, a collaborator (an on-chain manager), a manager of a linked
collection's provider and a curator work on the same collection. Who uploaded
a file decided part of what they read: a file one role holder named and
another uploaded opened to neither, and a preview grant
opened a draft's file to its uploader whether or not it had a role. Curators
also read drafts nobody had submitted, and a failed third-party registry read
failed the listings of wallets that hold standard collections only.

## Decision

- **One rule.** Everyone with a role on a collection reads the same latest
  items, pending changes and files. Who uploaded or edited something never
  matters.
- **Submitted opens a collection to the committee.** A collection is submitted
  when `chain_state::published` holds: a standard one is on chain, or the node
  holds its publication receipt or an item's on-chain id; a linked one has an
  item curation. It is decided for the whole collection, so a curator also
  reads the items of a linked collection that were not submitted yet, without
  their private files. Before
  that, the committee reads nothing of the collection, doesn't find it in its
  listings, and can't comment on it, sync its owner or reply in its forum
  topic. Reading such a collection needs no committee read. An item with
  changes not sent to review shows it the approved version.
- **A minter reads what any signer reads.** It keeps the collection in its own
  list, which is how it reaches the mint flow.
- **An upload takes over a name nobody backs.** When a role holder uploads a
  file to an item, each of the item's names for that hash whose wallet holds
  no upload record passes to the uploader. A video's name passes only through
  the videos route, and an item's `video` opens only with that route's record;
  a `video.mp4` entry opens with any record of its writer, though no
  publication takes it without the videos route's. Naming a hash
  still opens nothing, and a name whose wallet holds the bytes never moves.
- **Files open by role.** A signed read opens a file a counting name, the
  item's video included, gives to someone with a role on its collection. A
  wallet still reads its own uploads at the hash route.
- **The committee opens no private file.** The files its creator sent to
  review are public, so a review needs none. An approval deploys every file the item
  names from the curator's browser, so a curator who could open private files
  would publish one whose hash somebody copied into an item of their own.
- **A grant opens by role on its collection.** The granted route decides its
  signer's role on the granted collection and serves any file a counting name
  of it holds; a signer without a role, a curator included, gets public files only. An
  uploader without a role learns nothing about which collection names its
  file. While the role can't be told, published items' files still open and
  every other hash answers 503.
- **A registry outage leaves standard collections alone.** A wallet's own
  listings wait at most 2 seconds for the registry, then answer 200 with the
  standard rows. `GET /v1/{address}/collections` and `GET /v1/curations` add
  `third_parties_unavailable: true` beside `data`, and no field otherwise.
  The wallet's item listing and drafts leave linked rows out without saying so,
  and the committee's listing and the public search answer linked rows without
  `is_programmatic`.
  Reads and writes of a linked collection by id still answer 503.
- **`/create` shows the outage under the Linked filter.** The Linked and All
  chips drop their counts and the Linked filter says that linked collections
  can't be loaded. The main view says it only when it has no collection to
  list, instead of claiming there are none. Each outage is reported once.

## Consequences

- A name that no wallet's bytes back, saved before this decision, stays closed
  until a role holder uploads the file again.
- A file read checks a signer against at most 20 providers, so a manager
  can miss a file that linked items of more providers name.
- A granted read decides the role on every request, from a registry read at
  most 5 seconds old. No standing is cached.
- A client that ignores `third_parties_unavailable` shows a wallet's linked
  collections as missing during an outage.
- A wallet with no collection at all sees the outage instead of the main
  view's empty state, since the node can't tell it holds no linked ones.

## Feasibility

The [design feasibility gate](../design-feasibility.md) applies, since the
answers depend on the registry and committee indexes and on every replica.
Outcome: READY for `/create` and the Explorer preview, with any number of
replicas.

| Failure | Signal | What happens |
| --- | --- | --- |
| The registry can't tell, or hangs | The read fails or passes 2 seconds | Own listings answer without linked rows and say so; linked reads by id answer 503 |
| The committee index can't tell | The read fails | A curator reads submitted collections as any signer |
| The chain copy is stale | The decision view refuses | Granted files of published items and an owner's drafts still open; others answer 503 |

No state is shared between replicas, so each decides alone from the database.

## Alternatives considered

- **The committee opens the files of every submitted linked collection.** The
  hash route can't tell which item the curator is reviewing.
- **A stored "bytes held" flag per name.** It needs a migration and a backfill
  for the same two write rules.
- **A name that takes a sibling item's writer on save.** Any role holder's
  upload already repairs it.
- **A cached standing per grant.** The registry read is already shared for
  5 seconds.
- **503 for a whole listing during a registry outage.** It hides a creator's
  standard collections, which the registry can't change.
