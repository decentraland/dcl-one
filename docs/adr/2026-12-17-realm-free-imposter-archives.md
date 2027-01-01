# ADR: Imposter archives belong to no realm

- Status: Proposed
- Date: 2026-12-17
- Amends: [Shared files, pod-local work and retained node state](2026-11-24-node-volume-layout.md) (the imposter keys)

## Context

The Explorer draws distant parts of the world as imposters: baked tiles of
`2^level` parcels a side, level 0 to 5. A tile's key derives from the scenes
at its parcels. The key was a 32-bit CRC of the scene's entity id for a
level-0 tile, and for a larger tile an exclusive or of its four children's
keys, each rotated by a different amount. That combination is linear: a
scene that repeats across children can cancel out of a larger tile's key, and
Genesis City has hundreds of such scenes, some leaving a tile keyed 0 (no
scenes). Because 32 bits collide across realms, the store also kept each
realm's archives apart, under `realms/<name>/`, with a table of realm names
and spellings that said which directory a request read.

## Decision

- **The key** is the first 16 bytes of a SHA-256 digest: of the scene's
  entity id for a level-0 tile, and of the four children's keys (16 bytes
  each, at (0, 0), (1, 0), (0, 1) and (1, 1) of x and y) for a larger one, 0
  only when all four are. File names and the database write it as the
  digest's first 32 lowercase hex digits. The Explorer and the node compute it
  with one crate, `library/dcl-imposter-tiles`, which also writes and reads
  an archive's path, its spec and the value of `impost --expect-key`.
- **The path** is `v<version>/<level>/<x>,<y>.<key>.zip`, the same in the
  Explorer's requests, `impost`'s output, the node's local store and its
  publications. `<version>` is the engine's bake version: the key names the
  scenes alone, so a change to what a bake makes of the same scenes takes a
  new version, and every tile is baked again under it. A node queues bakes
  only in the version its own renderer writes, and serves the archives it
  holds in any: after a bump an older client keeps those it had and gets no
  new ones. The Explorer's unpacked cache keeps one tile of each place, whose
  spec names its version, so one of another version is fetched again.
- **What an archive holds.** The tile's spec, which names its key and bake
  version, and its two textures. The node serves and publishes none that
  holds another file: the Explorer unpacks an archive among the realm's other
  tiles of the level.
- **No realm in the path.** An archive belongs to no realm: every realm with
  the same scenes at a tile is answered from the same archive. A request
  names its realm in `?realm=` only so that the node knows where the scenes
  are, and the realm table decides which realms' misses may queue a bake.
- **A bake loads the realm the request named.** A miss whose `?realm=` is a
  URL of a realm in the table is queued under that URL, and the renderer
  loads it (`impost --server`): the scenes it bakes are the ones the client
  derived the key from. The table is the only list of addresses a bake
  loads; a realm's bare name, or an address the table lacks, queues
  nothing.
- **The node checks a key before it queues a bake.** It reads the realm's
  scenes as the Explorer does: a World's own list (its about document's, or
  its `GET /scenes` when that counts another number, since the about names
  only the newest scene), else the content server's
  `GET /entities/active/scenes`, else `POST /entities/active` for the tile's
  parcels. A miss whose key those scenes don't give its tile
  queues nothing. Scenes are held for a minute, and read again after 10
  seconds for a key they don't give, so a redeployed scene's new key is taken
  soon. A realm whose scenes cannot be read queues nothing.
- **A bake names the archive asked for.** The queue holds archives, not
  tiles: two worlds with other scenes at one tile wait, bake and fail apart,
  and realms with the same scenes there share one bake. A realm's miss of
  another key of a tile it has queued replaces the older one. If the
  previous key is baking, the new key can share that tile's queue slot.
  A running parent suppresses child requests because the renderer also
  requests its missing children. Interactive clients retry visible misses
  with jittered exponential backoff through the normal download queue.
  This lets a changed child recover after the older parent finishes.
  The renderer is given the key (`impost --expect-key`): when the
  realm's scenes give the tile another key, or the renderer writes another
  version, it bakes nothing. Only the stale archive key rests for the realm
  retry interval (60 seconds), without counting a failure. A new key for
  the same tile can queue immediately. The renderer never downloads
  the tile it was asked for, only those below it. A claimed archive
  already published is skipped if its archive still verifies. A damaged
  publication can be baked again. A read error defers the bake because the
  publication may still be valid. The renderer downloads the tiles the node
  already holds and bakes only the missing ones.
- **A bake that cannot run scenes fails whole.** `impost` starts its scene
  host as the satellite capture does: confined (seccomp, `no_new_privs` and
  Landlock ABI 3 or later, so Linux only) and compiling the scene
  interpreter before any scene starts. Without a usable interpreter, or on a
  host that cannot confine it, it exits with an error, so the bake counts as
  failed and publishes nothing.
- **A scene that fails is marked, not fatal.** A scene that breaks, never
  loads or never gets ready, or whose models or shaders are not all ready to
  draw when its picture is taken, is baked with what it had, and the tile is
  published. The archives holding it, its own tiles and every tile baked from
  one of them, say so in their spec (`degraded`), so the mark goes wherever
  the archive does: a tile built on a downloaded one is marked too. No table
  lists them. A recovery finds them by reading the published specs.
  This includes content outages after the realm and its scene pointers
  have loaded. The first renderer context starts a 120 s wait for the
  scene's files. Retrying the main script cannot extend that wait. An
  outage that prevents loading the realm or resolving its pointers instead
  returns exit 41 and the worker retries after 60 s.
- **A bake that does not finish keeps what it finished.** When the renderer
  fails or runs past the timeout, the archives it completed are published.
  An archive gets its spec last and is refused without one, so a partial one
  never is. A timeout that published something new is not counted as a
  failure of the tile: the next bake downloads those archives when the node
  has a `PUBLIC_URL`, and goes on from there. A lost lease or a shutdown
  still drops the bake's work.

## Alternatives considered

- **Keep the realm in the path.** A tile's archive would be baked and stored
  once per realm although its bytes are the same.
- **64-bit keys.** A forged key would take a second preimage of about 2^64
  tries, which can be bought; one realm's scene could then stand in for
  another's tile. 128 bits put that out of reach, so the realm table needs to
  be no security boundary.
- **Leaving the key's check to the renderer alone.** The renderer finds a
  wrong key only once it runs and knows the realm's scenes, so anyone could
  ask for made-up keys, spend the one bake slot on them and, with the rest
  that kept this from repeating, keep a tile from its real key.

## Consequences

- Every archive of the 32-bit keys is unreachable: the Explorer asks only
  for `v1/…`, and the node never reads `realms/`. Every tile is baked or
  fetched again.
- The Explorer's web build and the node ship together.
- A world with the same scenes at a tile as Genesis City is served Genesis
  City's archive.
- Removing the archives of an earlier version, or of the per-realm layout,
  is the operator's.
- A marked archive is served like any other, and nothing bakes it again yet:
  the marks are what a later recovery reads.
