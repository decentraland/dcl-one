# Movement and camera trace format

The scenario and trace format both recorders write: the Bevy Explorer's `/movement_trace` and the
unity-explorer locomotion recorder. Scenarios drive the player and the camera; traces record each
rendered frame. The analyzer in `analyze/` reads only what this page defines. A breaking change
bumps `format`.

## Coordinates and units

- Positions are in scene space as an SDK7 scene sees the player: metres, y up, x east, z north,
  relative to the base parcel of the scene the player stands in. Each client converts from its
  engine space.
- Velocities are m/s, times s, angles degrees.
- Yaw: 0 faces +z (north), positive turns clockwise seen from above (towards +x), normalised to
  (-180, 180].
- Pitch: 0 is level, positive looks up, within [-90, 90].
- Pointer motion (`look`, `in.look`): pointer units (pixels of mouse motion as the client's input
  system reports them, before any camera gain), x positive right, y positive up, as the Unity
  Input System's `Mouse.delta` counts them. A client whose window counts y downward (the Bevy
  Explorer's `MouseMotion`) negates it both ways, feeding a `look` track and writing `in.look`, so
  both clients read the same number for the same motion: pointer up is `dy > 0` and looks up.

## Scenario file (input), JSON

```json
{
  "format": 1,
  "id": "fov-run-hold-release",
  "seed": 4101,
  "fps": 60,
  "camera_yaw": 0,
  "settle": 1.0,
  "duration": 4.5,
  "events": [
    { "t": 0.0, "fwd": 1, "right": 0, "walk": false, "sprint": true },
    { "t": 3.0, "fwd": 0, "right": 0, "walk": false, "sprint": false }
  ]
}
```

- `fps`: the target frame rate. The unity-explorer recorder locks it from the scenario; the Bevy
  recorder takes it from `/movement_trace play --fps`.
- `camera_yaw`: the camera's yaw at the start. Without a `camera` or `look` track the recorder
  holds it for the whole run, and movement is camera-relative.
- `settle`: seconds standing still, grounded, before t = 0.
- `duration`: seconds recorded after t = 0 (at most 120 s in format 1).
- `events`: a step function; the input holds until the next event. `fwd` and `right` are digital
  key axes in {-1, 0, 1} (W = fwd 1, S = -1, D = right 1, A = -1). `walk` and `sprint` are the
  modifier keys; neither means jog. `jump` (optional, default false) is the jump key's held state:
  an event without it releases the key, so a tap is `"jump": true` at t and `"jump": false` at a
  later event.

A suite is a directory of scenario files, or one JSON array of them.

### Format 2: camera tracks

Format 2 scenarios may run up to 3600 s and carry one of two camera tracks. A client that reads
only format 1 refuses them instead of ignoring the track.

- `camera: [{t, yaw, pitch?}]`: the camera's pose by time, interpolated along the shorter arc and
  held after the last sample. `pitch` is on every sample or on none. The pose is set directly; it
  does not pass through the camera's response to input.
- `look: [{t0, t1, dx_per_s, dy_per_s}]`: pointer motion by time, in segments of constant rate
  (pointer units per second, `dy_per_s` positive up). Each frame the recorder feeds the motion of
  the segments that overlap that frame's interval, `rate × overlap` (0 on the frame at t = 0),
  through the same path real mouse motion takes, so the camera's gain, easing and pitch limits
  apply. While a scenario has a `look` track the recorder does not hold the camera's yaw.

## Trace file (output), JSON Lines

File name: `<client>/<scenario id>__fps<fps>__r<repeat>.jsonl`, repeats from 1.

The first line is the header. The run's details are under its `extra`:

```json
{"type":"header","format":1,"client":"bevy","client_version":"<build or commit>",
 "scenario":"look-yaw-step-200","seed":3101,"fps_target":60,"animations":false,
 "position":"<realm, scene and parcel>","started_utc":"...",
 "extra":{"repeat":1,"camera_yaw":0,"settle":1.5,"duration":3.5,"input_seam":"keyboard",
          "dt_mode":"real","camera_mode":"third_person","cam_sensitivity":5.0,"cam_smoothing":"Smoothed",
          "scene_base_parcel":[20,40],"spawn":[64,0,52],"spawn_yaw":0,"camera_control":"look"}}
```

- `extra.camera_mode`: the camera mode when the run starts, in the client's own words.
- `extra.cam_sensitivity`: the pointer sensitivity in effect, as each client keeps it.
  - Bevy: one number, the camera's sensitivity (5 by default).
  - unity-explorer: `{"slider", "horizontal", "vertical", "max_speed": {"first": [x, y],
    "third": [x, y], "drone": [x, y]}}`: the debug panel's camera sensitivity slider, the
    settings' horizontal and vertical mouse sensitivity sliders (null when never stored) and the
    max speed of each level's two axes derived from them. Null when it could not be read.
- `extra.cam_smoothing`: `Smoothed`, `Raw` or `Drunk` (Bevy's camera smoothing setting); null on
  unity-explorer, which has none.
- `extra.camera_control`: `look` for a run with a `look` track, `track` for a `camera` track.

Then one line per rendered frame from t = 0 to `duration`:

```json
{"type":"frame","i":0,"t":0.0,"dt":0.0167,
 "in":{"fwd":1,"right":0,"walk":false,"sprint":true,"jump":false,"look":[0,0]},
 "pos":[x,y,z],"vel":[x,y,z],"grounded":true,"yaw_avatar":0.0,"yaw_camera":0.0,
 "extra":{"cam":{"yaw":0.0,"pitch":-12.5,"fov":60.0,"pos":[x,y,z],"dist":{"desired":4.0,"actual":4.0},
                 "level":"third","blending":null,"override":null}}}
```

- `t`: time since the scenario's t = 0 on the client's frame clock; `dt`: that frame's delta.
- `in`: the input the client consumed this frame, after any injection, not the scenario's. A
  diagonal reads 0.7071; `walk` and `sprint` are false while no movement key is held. A missing
  `in.jump` reads as false.
- `in.look`: `[dx, dy]`, the pointer motion the camera received this frame, in pointer units, y
  up positive (see above). Written on every frame; null on a unity-explorer frame whose camera
  has no mouse axes.
- `pos`: the player's position after this frame's movement. `vel`: the client's own movement
  velocity this frame, or null.
- `yaw_avatar`: the visible avatar's yaw; `yaw_camera`: the rendered camera's yaw.

### Camera keys, `extra.cam`

Written every frame, after the frame's camera update, as the frame is rendered:

| Key | Meaning |
|---|---|
| `yaw`, `pitch` | The rendered view's yaw and pitch (degrees, conventions above). An orbiting level's pitch is the view's, not its orbit axis's. |
| `fov` | Vertical field of view, degrees. |
| `pos` | The camera's position, scene space. |
| `dist` | `{desired, actual}`: the distance from the camera's focus the level asks for, and the one it has after collision, metres. Bevy writes null while a scene's camera has the view; unity-explorer's members may be null. |
| `level` | `"first"`, `"third"` or `"drone"`: the player camera's level in effect, or null. |
| `blending` | The blend's weight after its curve, 0..1, while a level or camera blend is in progress; null otherwise. |
| `override` | The scene's virtual camera that holds the view (Bevy: its entity number; unity-explorer: its name), or null. Compared only as null or not and when it changes. |
| `axis` | unity-explorer only: `{x: {value, speed}, y: {value, speed}}`, the input axes of the level in effect (value and current speed, speed null when unreadable); null when the level has none. |
| `aim` | Bevy only: `{yaw, pitch}`, the aim the player's input turns; an orbiting level's pitch here is its orbit's. |

### Footer

The last line: `{"type":"footer","frames":N,"dropped":D,"extra":{"input_mismatch_frames":M}}`.

- `dropped`: frames with `dt > 1.5 / fps`.
- `extra.input_mismatch_frames`: frames whose consumed keys differ from the scenario's (jump
  included).

## Conventions both recorders keep

- At the spawn the avatar faces `camera_yaw`. A frame within 0.1 ms before an event's `t` counts as
  reaching it.
- The frame is recorded after the camera's update, so a frame's camera keys describe the image
  that frame shows.
- Movement measurements are recorded on the Locomotion Track scene (base parcel 20,40) in the
  `sdk7testscenes.dcl.eth` world on the zone environment, spawn `64,0,52` facing north: 76 m of
  flat ground ahead, 52 m behind and 64 m to either side.

## Other optional keys

A recorder may add keys under `extra` and the header's `extra`; readers ignore the ones they do not
know. The ones in use:

- `extra.anim`: `[{clip, w, t, speed}]`, the avatar's base-layer clips with weight, phase and speed,
  when the run has animations on (`"animations": true`).
- `extra.anim_state`: the animator's state and transition (unity-explorer: `{state, next,
  progress}`; Bevy: the movement scene's request `{src, transition, wsum}`).
- `extra.locomotion` (Bevy): the movement scene's own state line (gait, glide, jump count).
- `extra.glide`, `extra.jump_count`, `extra.physics_tick`, `extra.vel_external` (unity-explorer).
- `extra.cam` in format 2 runs played from a `camera` track or played freely (`--camera free`)
  carries at least `yaw` and `pitch`.
