# ADR: The Explorer can hold back scene ticks with a Scene Update Limit

- Status: Accepted
- Date: 2026-11-24
- Supersedes in part: [nearest-first priority](2026-11-02-explorer-nearest-first-priority.md). With
  the limit on, an eligible scene can wait while frame time is spare; and, at every level, the
  behind test needs a near-level camera.

## Context

The scene loop sends the eligible scene with the lowest tick key first: squared distance over the
time since it was last sent, four times farther behind the camera. While frame time is spare it
sends every eligible scene, so each scene in range costs scene-thread time, and main-thread time to
receive and apply its reply, whether or not the player can see the change. Some players would
rather have that CPU time back; others would rather keep the scenes around them smooth.

## Decision

- **A setting, Off by default.** Scene Update Limit, in the Performance category, is Off, Normal or
  High. Off holds nothing.
- **A threshold on the tick key.** A scene waits while its key is over the level's threshold
  (`max_tick_key`): 40 × 16² for Normal, 24 × 16² for High. One number decides who is held and who
  goes first. The key falls as the scene ages, so a scene just released ranks behind those that
  have already waited longer for their distance.
- **A floor of one parcel.** For the threshold, a scene nearer than 16 m counts as 16 m away and
  never as behind the camera: the player can back into its colliders and hears its audio. At 60 fps
  such a scene ticks every second frame on Normal and every third on High.
- **A maximum hold of half a second** (`MAX_TICK_HOLD_SECS`), however far the scene is. A released
  scene still waits for a scene thread like any other.
- **Never held:** the player's scene, also while the player is still arriving in it; portable and
  global scenes; the named priority scenes and the system scene; a scene under the inspector; the
  scene being baked into an imposter; and a scene before `SCENE_LOADED_TICK`, since loading waits
  on its first ticks. Nothing is held without a rendering camera (the headless server), in photo
  mode, or while a scene's cinematic camera has the view, since those cameras can frame scenes far
  from the player.
- **One behind test, for a near-level camera.** `Partition::is_behind` holds only while the height
  of the camera's unit forward direction is under 0.5 (`behind_test_applies`). A steeper camera
  shows what lies beneath or above it on every side, so nothing is behind it. The tick key,
  download order, spawn order, scene stand-ins and the limit all read this one value.
- **Inspectable.** The runtime debug panel's "Scene Update Limit" section shows the level and the
  scene-frames held since startup.

## The nearest-first ADR's rejections

- **Distance buckets and a tick-rate table** stay rejected. The threshold reads the existing key, so
  it adds no distance grouping, and the maximum hold means no scene is frozen. The aging key
  shares ticks by distance only when frame time runs short; the threshold extends that to spare
  time, for players who ask for it.
- **A once-a-second cap behind the camera** stays rejected. The rate falls with distance instead of
  stepping to a cap, a reply carries the changes of a shorter wait, and the nearest parcel is not
  slowed for being behind.
- **Settings for the penalty and the key** stay rejected: both remain constants. The setting picks
  only the threshold.

## Consequences

- With the limit on, distant scenes animate in visible steps, and a click or message can reach a
  held scene up to half a second later, plus any wait for a scene thread.
- A scene drains its global updates only when it ticks, from a channel of about 1,000 entries that
  drops the oldest. A half-second hold overflows it only above about 2,000 updates a second. The
  limit adds no resynchronization for updates lost that way.
- A scene's texture camera does not lift the limit, so a screen or mirror can show a distant scene
  at its held rate.
- The photo and cinematic exemptions lift the limit for every scene, not only those in the frame.
- The near-level behind test applies at Off too: while the player looks steeply up or down, scenes
  behind them lose the tick penalty and their lower download and spawn rank.

## Evidence

Tests cover the ticks each level allows by distance and facing, the maximum hold and each
exemption. The saving in ticks and CPU time and the effect on frame time have not been measured for
Normal or High, on native or web; nor has the near-level behind test.

## Rejected

- **A maximum rate per distance band.** It is a second distance rule beside the tick key. It needs
  its own queue age so that held scenes do not rank as starved, and its slowest rates need a
  release on unread messages.
- **On by default.** It trades the smoothness of scenes the player can see for CPU time that many
  machines have to spare.
