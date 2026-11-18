// wmt3: how much of a rotating platform's turn reaches a standing avatar (no keys) in the Bevy pipeline, by code
// reading of avatar_movement.rs (apply_rotation every frame with the last reply's orientation, then
// apply_ground_collider_movement adds this frame's platform delta) and the movement scene (no keys: orientation =
// the rotation it was sent). Unity carries the full delta (CharacterPlatformSystem: forward and LookDirection follow).
//   node platform-sim.mjs
// Model per frame f: Update - the scene is dispatched if not in flight, sent the transform rotation (or, for a
// re-dispatch after a late reply, that reply's orientation); replies due this frame are applied (O = sent rotation);
// PostUpdate - rot = O, then rot += platform delta. A reply is due `lag` frames after dispatch (0 = same frame).
const PHASE = +process.env.PHASE || 0;
const OMEGA = 90; // deg/s platform yaw rate
const FPS = 60, FRAMES = 120;
function run({ lag, platformEvery = 1, redispatch = false, lagPattern = null }) {
  let rot = 0, O = 0, platform = 0, inflight = null, n = 0;
  for (let f = 0; f < FRAMES; f++) {
    const l = lagPattern ? lagPattern[n % lagPattern.length] : lag;
    if (!inflight) { inflight = { due: f + l, sent: rot }; n++; }
    if (inflight && inflight.due === f) {
      O = inflight.sent;
      const late = inflight.due > f - 0 && l > 0;
      inflight = null;
      if (redispatch && late) { const l2 = lagPattern ? lagPattern[n % lagPattern.length] : lag; inflight = { due: f + l2, sent: O }; n++; if (l2 === 0) { O = inflight.sent; inflight = null; } }
    }
    rot = O;
    if ((f + PHASE) % platformEvery === 0) { const d = OMEGA / FPS * platformEvery; rot += d; platform += d; }
  }
  return `avatar ${rot.toFixed(1).padStart(6)} of platform ${platform.toFixed(1)} deg (${(100 * rot / platform).toFixed(0)}%)`;
}
const cases = [
  ['reply in the same frame, platform every frame', { lag: 0 }],
  ['every reply 1 frame late (tick every 2nd frame)', { lag: 1 }],
  ['every reply 1 frame late, platform scene ticks every 2nd frame', { lag: 1, platformEvery: 2 }],
  ['every reply 1 frame late + re-dispatch landing in its frame', { lag: 1, redispatch: true, lagPattern: [1, 0] }],
  ['half the replies late (pattern 0,1)', { lagPattern: [0, 1] }],
];
for (const [name, c] of cases) console.log(`${name.padEnd(66)} ${run(c)}`);
