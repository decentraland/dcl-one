# ADR: A preview grant reads an unpublished collection's files for its signer

- Status: Accepted; amended by [Everyone with a role on a Builder collection reads its latest items and files](2026-12-15-builder-roles-read-the-latest-state.md)
  and [A published item's changes stay private until its creator sends them to review](2026-12-16-builder-unsent-files-stay-private.md)
- Date: 2026-12-08
- Amends: [Builder item files and documents](2026-11-19-builder-item-files-and-documents.md),
  "Files are private until published"

## Context

Item files are private until their item is published: a draft's file opens
only to a signed request from a wallet the file rule admits
(`access::read_file`). The Explorer previews a collection's draft wearables
and emotes at `/play`. Its asset pipeline fetches plain URLs, built as a
base URL followed by the file's hash, and signs no asset request. Signing
every asset read would spread identity handling across the asset pipeline.

## Decision

- **What a grant is.** A token the player's own identity signs, with no node
  secret. The ephemeral key of the player's login delegation signs, with
  EIP-191 `personal_sign`, this message (LF separators, no trailing newline;
  the collection id lowercase and hyphenated, times in decimal Unix seconds):

  ```
  Decentraland Builder Preview Grant v1
  Collection: <collection id>
  Issued: <issued>
  Expires: <issued + ttl>
  ```

  The token packs that signature with the delegation that authorizes the key,
  as unpadded canonical base64url (no dots, one path segment), at most 576
  characters. Its 174-byte header is: `kind` (1 byte), `flags` (1), the
  collection id (16), `issued` (u32 big-endian), `ttl` (u16 big-endian,
  1 to 600 seconds), the signer's address (20), the login signature (65,
  `r‖s‖v`) and the grant signature (65). Two kinds exist:
  - `0x01`, compact: the tail is one length byte (1 to 64) and the
    delegation's `Expiration` literal, printable ASCII. The node recovers the
    ephemeral address from the grant signature and rebuilds the login
    delegation `Decentraland Login\nEphemeral address: <address>\nExpiration:
    <literal>`, with the address lowercase or EIP-55 as flag bit 0 says; the
    other flag bits are 0. A token from a 24-character ISO expiration is 266
    characters.
  - `0x02`, full: the tail is a u16 big-endian length (1 to 256) and the
    delegation payload itself, for a delegation the compact form can't
    rebuild. Its flags are 0.

  `0x03` and `0x04` are reserved for contract wallets, and every other kind is
  refused. The fixed vectors in
  `services/catalyst/builder/src/tests/preview-grant-vectors.json` are the
  wire contract a client reproduces byte for byte.
- **How a node verifies one.** `preview_grant::verify` is synchronous and
  reads no state. It refuses a token over 576 characters before decoding it,
  then the layout, a `ttl` outside 1 to 600 and an `issued` more than 60 seconds
  ahead of the node's clock (the window a signed request's timestamp gets).
  It then rebuilds the auth chain `[SIGNER, ECDSA_EPHEMERAL(delegation),
  ECDSA_SIGNED_ENTITY(grant message)]` and verifies it with
  `dcl_auth::verify_login_chain`: the delegation is a `Decentraland Login`
  that has not expired, its signature recovers the token's signer, and the
  grant signature recovers the delegated key, with low `s` and `v` in 0, 1,
  27 or 28. The delegation is held to what the builder's signed requests
  accept: exactly three lines, no carriage return, and an expiration
  `Date.parse` reads. Only then is the grant's own expiry checked, so
  `Expired grant` is said only to a token its signer made. Because the node
  rebuilds the message, a token whose `ttl` disagrees with the signed
  `Expires`, or that names another collection, fails its signature.
- **Who may pre-check.** `GET
  /v1/collections/{idOrContractAddress}/preview-access`, signed, also under
  `/builder-api`, answers `{"ok":true,"data":{"collectionId":"<id>"}}` when a
  grant the signer makes for that collection would open files. It grants
  nothing: any identity can sign a grant for any collection, and every read
  decides again. It is decided as the collection's item listing
  (`access::collection_items`) is, with the listing's errors. The committee is
  refused a collection not yet submitted for review, with the listing's 403,
  and previews one under review. One grant covers one collection: its id is
  inside the signed message.
- **What a grant opens.** `GET` and `HEAD
  /v1/storage/preview/{grant}/contents/{hash}` serve a file only while an item
  of the granted collection names the hash, in its contents or as its video,
  in a name that counts. A signer with a role on the collection (its owner or
  a manager) reads every such file; another signer, a curator or the file's
  uploader included, reads a published item's public ones alone
  (`access::read_granted_file`). The decision is made on every read against
  current rows and the current registry.
- **Answers.** A grant that doesn't verify answers 401 `Invalid grant`, and a
  verified one past its expiry 401 `Expired grant`, before anything about the
  hash is read. A delegation that has expired makes the grant invalid, not
  expired, since a new grant from the same delegation would fail too. While the
  chain copy or the registry can't tell the signer's role, a published item's
  public file still opens and any other hash answers 503. A grant
  or hash segment that doesn't percent-decode answers 400, as on the file
  routes; every other refusal is the file routes' one 404. Every answer on the granted route
  is `Cache-Control: private, no-store` and `Referrer-Policy: no-referrer`,
  and a served file keeps the file routes' type, `nosniff` and sandbox
  headers. Signature headers on that route are ignored: the grant alone names
  the signer.
- **Budgets.** A granted read spends its source's read budget and the grant
  signer's wallet read budget, so a token is worth no more requests than its
  wallet. A token that doesn't verify spends no wallet budget.
- **Origins.** Both routes keep the builder's listed origins; the granted file
  route is not one of the routes every origin may read.
  `/v1/storage/contents/{hash}` is unchanged.
- **The engine alone holds a grant.** The Explorer engine builds the token
  with the player's identity and uses it only in the asset URLs it fetches
  itself. No scene, the bridge scene included, receives the token or asks for
  a signature over a message it supplies; a scene names at most which
  collections to preview. This keeps the engine's rule that nothing derived
  from the key reaches a scene. The engine emits the compact form when the
  rebuilt delegation matches its own byte for byte, otherwise the full form
  when the delegation fits, otherwise no grant.
- **What an ephemeral key signs.** The grant message can't be read as any
  other message an ephemeral key signs:
  - a signed request signs `method:path:timestamp:metadata`: the engine and the
    web clients lowercase the method and path, the timestamp is digits between
    two colons, and the metadata is JSON. The grant message starts with an
    uppercase letter, follows every colon with a space and holds no `{`;
  - the engine and the web clients sign a comms server's challenge only when it
    starts with `dcl-`, and the grant message doesn't;
  - an entity deployment signs a CID, with no space or line feed;
  - the grant message is not a login delegation (its first line is neither
    `Decentraland Login` nor `Decentraland Scoped Login`), so it can't extend a
    chain.

  The web shell signs what the app page asks, and the sites sign a caller's
  entity id; both are page code trusted as much as a signed request is. A
  client that signs any text a server sends, without the `dcl-` check, would
  sign the grant message for that server, as it would a signed request: no
  new kind of exposure, but a grant reads for up to 10 minutes where a signed
  request lasts 60 seconds. The engine and the web clients in this repository
  refuse such text; the Unity explorer was not checked. The unit test
  `the_grant_message_is_no_other_signed_message` holds these properties.

## Consequences

- No node holds a grant secret, so replicas need no shared setting and any
  replica verifies any grant. A single grant can't be revoked; it expires
  within 10 minutes, and its delegation's expiry bounds it too.
- Revocation is live. A signer that loses ownership or stops managing the
  provider, an item that stops naming the file, a deleted collection and a
  withheld hash all refuse the next read; a change to the third-party registry
  shows within the 5-second window signed reads already accept.
- A grant names no node. A token sent to one node reads on any node where its
  signer has a role on a collection with that id, for the rest of its life.
  This is accepted for the first version; a node binding would add an
  audience line to the signed message.
- A leaked grant URL reads, for at most 10 minutes, the files one collection's
  items name that its signer could read anyway, within the signer's budget. It
  lists nothing and writes nothing. Its reads spend the signer's wallet read
  budget, so a holder can exhaust it and make the signer's own builder reads
  answer 429 until the grant expires. The token holds the login delegation and
  its signature, which sign nothing new without the ephemeral private key;
  every server that receives a signed request already holds the same. The
  node logs failures by route, never the URI, but a reverse proxy's access log
  holds the token until it expires.
- The grant's times come from the client's clock. A client more than 60
  seconds ahead gets `Invalid grant`, as its signed requests are refused; one
  more than the `ttl` behind gets `Expired grant`. Answers expose `Date` to
  pages of an allowed origin, so a web client can sign on the node's clock
  after its pre-check. A node reads a grant for at
  most 660 seconds. Clock skew between replicas moves those edges by the skew.
- `v` has two spellings, so one signature has two token strings; nothing keys
  on a token's identity.
- A compact token costs three signature recoveries and a full one two, all
  before any SQL (an estimate, not measured: well under a millisecond). They
  run on the request's task, as signed requests' recoveries do. The per-source
  read budget runs before the route only where the node knows the client's
  address from its gateway; elsewhere signed routes and this one are bounded
  by the request rate alone.
- The client must keep granted bytes out of any cache shared across accounts:
  the Explorer gives a previewed collection's files no cache key, so draft
  bytes never land in the hash-keyed cache of a browser profile.
- `/create` reads only the node that serves it
  ([serving node ADR](2026-12-08-web-consumes-its-serving-node.md)), so the
  Explorer pre-checks and reads at that node. A node that answers the
  pre-check 404 or 405 has no grants. Decentraland's own builders have no
  grant route; the Explorer reads their draft files through the unsigned
  `/v1/storage/contents/` route instead ([self-preview
  ADR](2026-12-09-explorer-self-preview.md)).
- Each granted read decides the collection as its item listing does, then runs
  one statement (`DATABASE.md`, "Builder item files workload"); no table, job, setting or
  release is added.
- Contract wallets are refused: they could pre-check, but the client emits no
  token for them, and a node answers kinds `0x03` and `0x04` 401
  `Invalid grant`. Adding them is a change to the node alone, once a `/play`
  client can emit them: the chain would use `ECDSA_EIP_1654_EPHEMERAL` and
  `dcl_auth::verify_login_chain_async` with the node's existing EIP-1654
  validator, its 60-second cache of acceptances and its per-source budget,
  and the signature becomes variable-length.
- The server and the Explorer client land together: the client's pull request
  moves to the `preview-access` route and its `{collectionId}` answer, builds
  the token in the engine, and takes a grant's expiry from its own `issued` and
  `ttl`, renewing before it.

## Feasibility

The [design feasibility gate](../design-feasibility.md) applies, as the
outcome depends on the Explorer's signing and asset pipeline and on every
replica.

Outcome: READY. A creator signed in at `/play` loads the files of an
unpublished collection it owns or manages through plain URLs, no node holds a
grant secret, and nobody gains a read. Platforms: Explorer web and native
against a node with any number of replicas.

Evidence: `dcl_auth::verify_login_chain` checks exactly the chain a grant
rebuilds, and its delegation rules plus the three strictness checks match the
builder's signed requests. The engine signs an arbitrary message with the
identity and returns the chain (`Wallet::sign_message` in the engine's wallet
crate); on web the shell signs it. The read reuses the item listing's
decision for the grant's signer plus one statement over the collection, and
the engine fetches `{base}{hash}`, so a
base URL that carries the grant needs no URL change in the engine; both
routes are reads, so they answer with creator writes off.

| Environment | Covered | How, or what the user sees |
| --- | --- | --- |
| Explorer web | Yes | The shell holds the key and signs the grant message for the engine (`remote_signer`); the engine builds the token. |
| Explorer native | Yes | The engine's wallet signs the grant message in the engine process. |
| Guest with a delegation | Yes | Its delegation carries an EIP-55 address; flag bit 0 rebuilds it. A guest owns no collection, so its grants open published files only. |
| Guest without a delegation | No | No ephemeral key to sign with; no grant. A random key owns no collection, so nothing is lost. |
| Contract wallet | No, by decision | No `/play` client emits its chain (Creator Hub, which does, is not a `/play` client). The collection's previews show unavailable. Decided by the repository owner, 2026-12-15. |
| Chain with more than one delegation | No, by decision | The engine emits no grant for it; previews show unavailable. Decided by the repository owner, 2026-12-15. |
| Several replicas | Yes | No shared state or secret; each replica verifies alone. Clock skew moves a grant's edges by the skew. |

Counterexamples tried: a grant message starting `dcl-` could be signed by any
comms server through its challenge, so the message starts otherwise; a client
clock more than 60 seconds ahead makes every token invalid, and that client's
signed requests already fail, so its listing fails first; a wrongly rebuilt
delegation recovers another address and is refused by the signer match, never
read as that wallet; a curator on an unsubmitted collection is refused the
pre-check, and a grant a stranger signs opens only published files.

Conditions: the Explorer client lands with this change, keeps the token in
the engine, keeps granted bytes out of its shared cache and renews a grant
before it expires.

## Alternatives considered

- **An HMAC under an operator secret.** Every replica must hold the same key,
  an operator setting for a per-user read, and the token binds to the node
  that issued it. A token the user signs needs no setting and verifies on any
  replica.
- **The engine signs every asset read.** It would put the identity in every
  asset request; the grant is one signature per collection and ten minutes.
- **The bridge scene fetches signed and hands bytes to the engine.** Web only,
  and it needs a binary transfer the bridge lacks.
- **The bridge scene builds or holds the token.** It would hand a scene a
  value derived from the key.
- **A `builder.preview_grants` table.** A write on a read route, blocked while
  creator writes are off, a sweep job and a lookup per file, for revocation the
  read-time decision already gives.
- **A list of hashes inside the token.** Stale after an edit, and long URLs.
- **One grant for several collections.** Longer messages for a case the
  preview doesn't have.
- **A `dcl-` prefixed grant message.** A comms server could have it signed
  through its challenge.
- **Parsing the expiration and re-rendering it.** The literal is what was
  signed; rendering it again would have to match every client's format.
- **`?grant=` on the public file route.** It would mix private answers into a
  route cached publicly for a year and needs a URL suffix the engine doesn't
  build.
