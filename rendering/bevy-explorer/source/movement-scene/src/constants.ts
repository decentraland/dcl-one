import { Vector3 } from "@dcl/sdk/math";

// m/s^2. A jump's rise slows at JUMP_RISE_DECEL, not at this.
export const GRAVITY = Vector3.scale(Vector3.Down(), 10.0);

export const WALK_SPEED = 1.5; // max walk speed
export const JOG_SPEED = 8; // max run speed
export const SPRINT_SPEED = 10; // max sprint speed

export const MAX_STEPS = 16; // steps per tick at most. A longer hitch takes longer steps.
// Acceleration of each input axis (m/s^2). It rises from the low to the max value as the input-hold weight goes from
// ACCEL_CURVE_START to ACCEL_CURVE_END.
export const GROUND_ACCEL = 20;
export const GROUND_MAX_ACCEL = 25;
export const AIR_ACCEL = 15;
export const AIR_MAX_ACCEL = 20;
export const ACCEL_CURVE_START = 0.1;
export const ACCEL_CURVE_END = 0.9;
export const HORIZONTAL_ACCEL_TIME_GROUND = 0.5; // s for the input-hold weight to go 0 -> 1
// s for a released axis to settle. 0 stops the axis within one step.
export const HORIZONTAL_DAMP_TIME_GROUND = 0;
// 1/m, airborne: dv/dt = -AIR_DRAG * |v| * v.
export const AIR_DRAG = 0.2;
// 1/s, damping of the horizontal velocity of scene pushes.
export const EXTERNAL_ENV_DRAG = 1.5;
export const EXTERNAL_GROUND_FRICTION = 4;
export const MAX_EXTERNAL_SPEED = 50;
export const MAX_TICK_TIME = 0.25; // s, longest tick the model integrates
// While the vertical speed of pushes and gravity points up, it fades with VERTICAL_DAMP_TIME (s). Outside the glide a fall is not damped.
export const VERTICAL_DAMP_TIME = 0.55;

// m/s, cap on the speed sent each frame, the player's own and pushes together, on the horizontal
// speed and the vertical speed apart. A fall stops speeding up at it (vertical.ts), after 5 s from rest.
export const MAX_SPEED = 50;

// Apex (m) of a jump released at once, standing and at full sprint speed. AvatarLocomotionSettings overrides both.
export const JUMP_HEIGHT = 1;
export const JUMP_HEIGHT_SPRINT = 1.5;
export const JUMP_RISE_DECEL = 40; // m/s^2, the jump's own slowdown up to the apex
// For JUMP_HOLD_TIME (s) after the press, a held key scales the jump's slowdown, and then the fall, by JUMP_HOLD_SCALE.
export const JUMP_HOLD_TIME = 0.52; // s
export const JUMP_HOLD_SCALE = 0.5;
// A press up to JUMP_BUFFER_TIME before a landing jumps on the landing. A press up to JUMP_COYOTE_TIME after the
// avatar leaves the ground still jumps from the ground. Neither applies while the avatar moves up.
export const JUMP_BUFFER_TIME = 0.16; // s
export const JUMP_COYOTE_TIME = 0.14; // s
// Air jump: a fresh press in the air holds the height for AIR_JUMP_HOVER_TIME, then launches to DOUBLE_JUMP_HEIGHT.
export const DOUBLE_JUMP_HEIGHT = 2; // m, AvatarLocomotionSettings overrides it
export const AIR_JUMP_COUNT = 1; // air jumps per airtime
export const AIR_JUMP_COOLDOWN = 0.32; // s from the previous jump's press before an air jump can start
export const AIR_JUMP_HOVER_TIME = 0.2; // s the height is held from the end of the press step to the launch step
export const AIR_JUMP_HOVER_SPEED = 0; // m/s
export const AIR_JUMP_IMPULSE = 8; // m/s, the least horizontal speed of an air jump's launch
// m/s, the glide's sink speed: the glider fades the vertical speed, pushes included, with time constant sink / g
// (src/vertical.ts, glideMove)
export const GLIDE_FALL_SPEED = 1;
export const GLIDE_HORIZONTAL_SPEED = 6; // horizontal speed limit while gliding (m/s)
export const GLIDE_MIN_GROUND_DISTANCE = 0.12; // m above the ground that the glider needs to open and to stay open
export const JUMP_TO_GLIDE_TIME = 0.52; // s from the latest jump's press before the glider can open
export const GLIDE_COOLDOWN = 0.22; // s from the glider's close before it can open again
// s from the press to the first gliding step: the length of the opening clip, plus one frame
export const GLIDE_OPEN_TIME = 0.36;
export const GLIDE_CLOSE_TIME = 0.28; // s, the length of the closing clip
export const GLIDE_TILT_DAMP_TIME = 0.3; // time constant for the glide tilt (animation playback time) to drift toward its target
export const GLIDE_TILT_FULL_ANGLE = 20; // orientation delta (degrees) at which the glide tilt reaches its full-left/full-right pose
// Landing stun: a landing more than LANDING_STUN_DROP below the top of the airtime stops horizontal movement for
// hardLandingCooldown (AvatarLocomotionSettings), or LANDING_STUN_TIME by default. Jumping is still allowed.
export const LANDING_STUN_DROP = 8; // m
export const LANDING_STUN_TIME = 0.76; // s from the landing step

// The facing takes TURN_SHARE of its remaining turn toward the heading every TURN_STEP (src/turn.ts)
export const TURN_SHARE = 1 / 6;
export const TURN_STEP = 1 / 60; // s

export const GROUNDED_HEIGHT = 0.05; // distance from surface at which player is considered "grounded"
// Steepest walkable slope in degrees (can jump, will not slide). The half degree absorbs single-precision normals, so
// 46 degrees is walkable and 47 is not.
export const GROUNDED_ANGLE = 46.5;
// On a steeper face the avatar slides down at an acceleration of g along it (src/slope.ts). A face SLIDE_ANGLE (degrees)
// or steeper sets the slide pose's target.
export const SLIDE_ANGLE = 80;
// On a steep face, an avatar that moves at most STUCK_SPEED (m/s) over a tick is stuck there, which counts as ground. A
// stuck avatar presses down the face at STUCK_PRESS_SPEED, so it slides again once the faces no longer hold it. The press
// clears the threshold with room for a frame shorter than the tick the scene measures the move over.
export const STUCK_SPEED = 0.19;
// A move up a steep face faster than STUCK_RISE_SPEED (m/s) is a rise. The avatar is stuck only once it has not risen
// for STUCK_REST_TIME (s), over two ticks or more, so the top of a jump against a face, where the move stops before the
// slide gathers speed, is no stuck. It is a time, not a count of ticks, since the slide gathers speed in time: at g it
// takes 0.019 s to reach STUCK_SPEED, a tick at 60 fps and five at 240. 1/30 s is two ticks at 60 fps, so up to 60 fps
// the rule is the two ticks; above it the slide has 1/30 s, three ticks or more, to move faster than STUCK_SPEED over
// the last one. Jumps into a face pressed at every tick, simulated at 10 to 300 fps, climb it at 75 fps with 0.025 s and
// at no rate with 0.027 s or more. A held avatar moves at 0 at any rate, and the engine's jitter, a distance, reads under
// 0.003 m/s at 240 fps, short of STUCK_RISE_SPEED.
export const STUCK_RISE_SPEED = 0.01;
export const STUCK_REST_TIME = 1 / 30;
export const STUCK_PRESS_SPEED = 0.3;
// A slide that leaves a steep face and reaches one again within SLIDE_CARRY_TIME (s) carries its speed onto it. It is
// the coyote time, over which a lost contact still counts as the ground for a jump, so a bump or a seam in the face, or
// a tick the casts miss it, keeps the slide whole. Past it the avatar is falling: the air move does not keep the
// slide's horizontal speed, so the next face starts from the fall speed alone.
export const SLIDE_CARRY_TIME = JUMP_COYOTE_TIME;
// On the ground the gait speed scales by 1 - SLOPE_SPEED_FACTOR * angle / SLOPE_SPEED_MAX_ANGLE. The angle is the
// slope along the move: positive uphill, clamped to +-SLOPE_SPEED_MAX_ANGLE.
export const SLOPE_SPEED_FACTOR = 0.35;
export const SLOPE_SPEED_MAX_ANGLE = 55; // degrees
export const MAX_STEP_HEIGHT = 0.45; // highest step player can walk up (player may still walk up slightly higher steps if approached at an angle)
export const MIN_STEP_HEIGHT = 0.05; // rises up to this need no step (the capsule slides over them)
export const STEP_UP_PLAN_SPEED = 5.5; // m/s, the least speed that plans the climb ahead of the riser
export const STEP_UP_REACH_TIME = 0.1; // s ahead of the riser
export const STEP_UP_TIME = 0.1; // s, a slower climb from the riser's face
export const GROUND_SNAP_HEIGHT = 0.40 // drop ahead at which the engine walk stops (walk.ts)
// m. On the ground the avatar follows a drop under its centre up to this much beyond the slope. A larger drop is an edge.
export const GROUND_SNAP_STEP_DROP = 0.15;
// m below the capsule that the ground casts reach. The landing prediction, the glide's least height and the landing
// stun measure from that ground. Further down the world floor (y 0) stands in.
export const GROUND_CAST_RANGE = 3.6;


// don't edit

export const PLAYER_COLLIDER_RADIUS = 0.3;
export const VEC3_ZERO = Vector3.Zero();
export const VEC3_UP = Vector3.Up();
export const VEC3_DOWN = Vector3.Down();
export const VEC3_FORWARD = Vector3.Forward();
export const VEC3_RIGHT = Vector3.Right();
export const VEC3_HORIZONTAL_MASK = Vector3.create(1, 0, 1);
