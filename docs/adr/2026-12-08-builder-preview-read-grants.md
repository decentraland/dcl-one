# ADR: A preview grant reads an unpublished collection's files for its signer

- Status: Accepted
- Date: 2026-12-08
- Amends: [Builder item files and documents](2026-11-19-builder-item-files-and-documents.md),
  "Files are private until published"

## Context

Item files are private until their item is published: a draft's file opens
only to a signed request from a wallet the file rule admits
(`access::read_file`). The Explorer previews a collection's draft wearables
and emotes at `/play`. Its asset pipeline fetches plain URLs, built as a
base URL followed by the file's hash, and holds no identity; the player's
identity signs only from the system scene. Signing every asset read would
spread identity handling across the asset pipeline.

## Decision

- **Who gets a grant.** `GET /v1/collections/{idOrContractAddress}/preview-grant`,
  signed, also under `/builder-api`. It is decided as the collection's item
  listing (`access::collection_items`) is, with the listing's errors, with one
  exception: a signer whose only standing on a collection not yet submitted
  for review is the committee is refused with the listing's 403. Such a
  collection is refused to any signer without a role before the committee is
  read, so while the committee can't tell, the mint answers 403 where the
  listing answers 503. The file rule
  gives the committee only published files, so such a grant would open
  nothing; refusing it lets a client show that the account has no access
  instead of items whose files all fail. A collection under review is
  published, so a curator gets a grant for it, and its files are public anyway.
  `access::preview_grant` decides. One grant covers one collection, because
  a signed request binds only its method and path.
- **What a grant is.** The token `v1.<payload>.<mac>`: the payload is
  base64url JSON naming the collection's id, the signer's lowercase address
  and the expiry in Unix seconds; the mac is an HMAC-SHA256 under
  `BUILDER_PREVIEW_GRANT_SECRET` over a domain prefix and the payload. A grant
  lives 10 minutes; the answer gives its expiry so the client mints the next
  one before then. The node stores nothing for a grant.
- **What a grant opens.** `GET` and `HEAD
  /v1/storage/preview/{grant}/contents/{hash}` serve a file only while an item
  of the granted collection names the hash, in its contents or as its video,
  and `access::read_file` would open it to a request the grant's signer had
  signed (`access::read_granted_file`). A grant never opens a file its signer
  couldn't read with a signature, so the committee, on-chain managers and other
  wallets still read only published files. The decision is made on every read
  against current rows and the current registry.
- **Answers.** A grant that doesn't verify, has expired, or reaches a node
  without the secret answers 401 (`Invalid grant` or `Expired grant`) before
  anything about the hash is read. Every other refusal is the file routes' one
  404. Every answer on the granted route is `Cache-Control: private, no-store`
  and `Referrer-Policy: no-referrer`, and a served file keeps the file routes'
  type, `nosniff` and sandbox headers. Signature headers on that route are
  ignored: the grant alone names the signer.
- **Budgets.** A granted read spends its source's read budget and the grant
  signer's wallet read budget, so a token is worth no more requests than its
  wallet.
- **Configuration.** A node without `BUILDER_PREVIEW_GRANT_SECRET` (at least
  32 bytes, the same on every replica) answers 503 to the mint after the
  signature and issues no grant.
- **Origins.** Both routes keep the builder's listed origins; the granted file
  route is not one of the routes every origin may read.
  `/v1/storage/contents/{hash}` is unchanged.

## Consequences

- Revocation is live. A signer that loses ownership or stops managing the
  provider, an item that stops naming the file, a deleted collection and a
  withheld hash all refuse the next read; a change to the third-party registry
  shows within the 5-second window signed reads already accept. A single grant
  can't be revoked; it expires within 10 minutes. Rotating the secret ends
  every grant.
- A leaked grant URL reads, for at most 10 minutes, the files one collection's
  items name that its signer could read anyway, within the signer's budget. It
  lists nothing and writes nothing. Its reads spend the signer's wallet read
  budget, so a holder can exhaust it and make the signer's own builder reads
  answer 429 until the grant expires. The node logs failures by route, never the
  URI, but a reverse proxy's access log holds the token until it expires.
- Every replica must hold the same secret: with different ones, a grant minted
  on one replica answers 401 on another. Clock skew between replicas lengthens
  or shortens a grant by the skew.
- The client must keep granted bytes out of any cache shared across accounts:
  the Explorer gives a previewed collection's files no cache key, so draft
  bytes never land in the hash-keyed cache of a browser profile.
- `/create` reads only the node that serves it
  ([serving node ADR](2026-12-08-web-consumes-its-serving-node.md)), so the
  Explorer mints and reads grants at that node; no builder-server fallback is
  involved.
- Each granted read runs one indexed statement before `read_file`'s
  (`DATABASE.md`, "Builder item files workload"); no table, job or release is
  added.
- The [design feasibility gate](../design-feasibility.md) applies, as the
  outcome depends on the Explorer's asset pipeline and on every replica.
  Outcome: READY. A creator signed in at `/play` loads the files of an
  unpublished collection it owns or manages without the engine signing asset
  requests, and nobody gains a read. Platforms: Explorer web and native
  against a node with any number of replicas. Evidence: the mint reuses the listing's decision, the
  read reuses `read_file` for the grant's signer plus a collection check, and
  the engine fetches `{base}{hash}`, so a base URL that carries the grant needs
  no URL change in the engine; both routes are reads, so they answer with
  creator writes off. Counterexample tried: a curator on an unsubmitted
  collection is refused a grant, and a grant minted for a stranger opens only
  published files. Conditions: operators set the secret on every replica; the
  Explorer keeps granted bytes out of its shared cache and renews a grant
  before it expires.

## Alternatives considered

- **The engine signs asset reads.** It would put the identity in the asset
  pipeline and widen what the scene sandbox can reach.
- **The bridge scene fetches signed and hands bytes to the engine.** Web only,
  and it needs a binary transfer the bridge lacks.
- **A `builder.preview_grants` table.** A write on a read route, blocked while
  creator writes are off, a sweep job and a lookup per file, for revocation the
  read-time decision already gives.
- **A list of hashes inside the token.** Stale after an edit, and long URLs.
- **One grant for several collections.** The signature covers only the path.
- **`?grant=` on the public file route.** It would mix private answers into a
  route cached publicly for a year and needs a URL suffix the engine doesn't
  build.
- **Reusing `WEARABLE_VALIDATOR_CALLBACK_SECRET`.** An outside party holds it
  and could forge grants.
