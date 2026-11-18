Статус и история: Kata dmax "TASK: locomotion — сценарии итерации 1 и сравнение Unity ↔ Bevy" (решения формата — комментарий «Тулинг сравнения и формат трейсов»).

# Locomotion trace and scenario format (v1)

Shared by the Unity recorder (Kata v6ac), the Bevy recorder (Kata vg9g) and the compare script (Kata dmax).
Change only here; bump `format` on a breaking change.

## Coordinates and units

- Positions in **scene/world space as the SDK sees it**: metres, y up, x east, z north (same numbers
  `Transform.position` of the player gives an SDK7 scene). Each client converts from its engine space.
- Velocities m/s, times s, angles degrees, yaw: 0 = facing +z (north), positive clockwise seen from above
  (towards +x). Normalise to (-180, 180].

## Scenario file (input), JSON

```json
{
  "format": 1,
  "id": "jog-W-hold2.0-release",
  "seed": 12345,
  "fps": 60,                     // target frame rate; recorder locks it (vsync off)
  "camera_yaw": 0,               // camera yaw held for the whole run; movement is camera-relative
  "settle": 1.0,                 // seconds idle before t=0 (grounded, zero velocity)
  "duration": 6.0,               // seconds recorded after t=0
  "events": [                    // step function: input holds until the next event
    { "t": 0.0, "fwd": 1, "right": 0, "walk": false, "sprint": false },
    { "t": 2.0, "fwd": 0, "right": 0, "walk": false, "sprint": false }
  ]
}
```

`fwd`, `right` are digital key axes in {-1, 0, 1} (W = fwd 1, S = -1, D = right 1, A = -1). `walk` and
`sprint` are the modifier keys; neither = jog.

`jump` (optional, default false) is the jump key's held state (Space by default), a step function like the
other keys: an event without it releases the key. A tap is `"jump": true` at t, then `"jump": false` at a
later event:

```json
    { "t": 1.0, "fwd": 1, "right": 0, "walk": false, "sprint": false, "jump": true },
    { "t": 1.1, "fwd": 1, "right": 0, "walk": false, "sprint": false, "jump": false }
```

Jump suites (`scenarios-jump/`): one press per airtime (never pressed again while airborne), >= 0.6 s between
presses, recorded >= 1.5 s after the last input change and the landing.

A suite is a directory of scenario files, or one JSON array of them.

## Trace file (output), JSON Lines

First line, the header:

```json
{"type":"header","format":1,"client":"unity","client_version":"<build/commit>","scenario":"jog-W-hold2.0-release",
 "seed":12345,"fps_target":60,"animations":false,"position":"<scene/world name and parcel>","started_utc":"..."}
```

Then one line per rendered frame from t=0 to `duration`:

```json
{"type":"frame","i":0,"t":0.0,"dt":0.0167,
 "in":{"fwd":1,"right":0,"walk":false,"sprint":false,"jump":false},
 "pos":[x,y,z],
 "vel":[x,y,z],           // the client's own movement velocity this frame, if it has one; null otherwise
 "grounded":true,
 "yaw_avatar":0.0,        // visible avatar model yaw
 "yaw_camera":0.0}
```

- `t` is time since the scenario's t=0 as the client's frame clock sees it; `dt` that frame's delta.
- `in` is the input the movement code actually consumed this frame (after any injection), not the scenario.
  `in.jump` is the jump state the input manager handed to scenes this frame, at Scene priority, read the same
  way as walk/sprint (but independent of a direction being held). The Bevy recorder writes `in.jump` only
  when the scenario has a jump event, so traces of scenarios without jumps keep their earlier bytes; readers
  treat a missing `in.jump` as false.
- `pos` is the player's position after this frame's movement; the compare script derives velocity from it.
- Optional extra keys are allowed (`extra: {...}`), e.g. internal acceleration or speed state.

Last line: `{"type":"footer","frames":N,"dropped":0}`.

## Settled conventions (from the Unity recorder, v6ac; Bevy must match)

- `pos` is relative to the scene's base parcel (what the SDK sees), not absolute world.
- `in` holds the consumed values: a diagonal reads 0.7071, not ±1. `walk`/`sprint` come from the consumed
  movement kind, so both are false while no movement key is held.
- Footer: `dropped` = frames with dt > 1.5/fps; `input_mismatch_frames` = frames where consumed input ≠ scenario
  (jump included: a frame whose `in.jump` differs from the scenario's jump state counts).
- At spawn the avatar faces `camera_yaw`. A frame within 0.1 ms before an event's `t` counts as reaching it.
- Unity computes velocity on a fixed 50 Hz tick from the previous frame's input; position moves every rendered frame.
- Measurement spots differ per recording (from trace headers, 2026-11-17): Unity horizontal dt-real reference
  (`traces/unity-standalone-realdt-empty/unity`): realm `main`, "no scene, parcel -105,-141", base [0,0], absolute world
  coordinates (spawn about [-1666.04, 0.08, -2246.66]), DroneView camera. Unity jump/double-jump (`unity-jump`, `unity-dj`):
  launched with `--realm sdk7testscenes.dcl.eth --position -105,-141`, but a world realm snaps the player to the scene
  spawn: recorded at world spawn 87,-1 (base 85,-2), flat ground; acceptable. Bevy: -105,-141 in sdk7testscenes.dcl.eth (empty parcel, floating base).
  The partial run `unity-standalone-realdt` ("86,-6 Custom Fonts") was really realm main, no scene, base [0,0], spawn [32,0,8].
  Decided 2026-11-17: all new Unity recordings use the 20,40 locomotion track in sdk7testscenes.dcl.eth on zone
  (`--dclenv zone --realm sdk7testscenes.dcl.eth --position 20,40`; verified loading in Unity); local-served scene is a fallback only (Kata dbxf).

File name: `<client>/<scenario id>__fps<fps>__r<repeat>.jsonl`.

## Jump metrics (compare/analyze)

Computed per jump press for traces where some frame has `in.jump` true (`bevy-drive/analyze.mjs`); traces without
jumps get none of these. Speeds are horizontal, from `pos` differences over `dt`.

- **Press**: a frame where `in.jump` turns true. `pressT` its t.
- **Takeoff time** `takeoffT`: the first frame from the press (up to the next press) that is not `grounded`.
  `takeoffLatency` = takeoffT − pressT. No such frame = the press did not jump (takeoffT null).
- **Ground y**: `pos.y` of the last grounded frame before takeoff.
- **Landing time** `landT`: the first grounded frame after takeoff. **Airtime** = landT − takeoffT.
- **Apex height** `apex` = max `pos.y` while airborne − ground y; `apexT` from takeoff.
- **Air distance** `airDist`: horizontal distance from the last grounded position to the landing frame's position.
- **Speed at takeoff** `takeoffSpeed`: of the last grounded frame before takeoff (`takeoffFrameSpeed`: of the
  takeoff frame). **Speed at landing** `landSpeed`: of the last airborne frame (`landFrameSpeed`: of the
  landing frame).
- **Stop after landing**, only when no movement key is held on the landing frame (`keysAtLanding` false):
  `stopT` = t of the last frame faster than 0.05 m/s − landT, `stopDist` = horizontal distance from the landing
  position to the position where the window ends; the window runs from landing to the next press, the next
  movement key or the end.
- `airSegments`: every airborne stretch in the trace; `unpressed`: those no press accounts for (a held key
  re-jumping on landing, a ledge). `airbornePresses`: presses made while airborne (the frame before the press not grounded; the scenario
  broke the one-press-per-airtime rule on this client; its re-press came before the landing).
- Summary: per scenario × fps × jump number, mean and spread (max − min) over repeats.
