# Applies the final horizontal-model change to a copy of movement-scene/src.
# usage: python make_final.py <src dir>
import sys, os

d = sys.argv[1]


def edit(name, pairs):
    p = os.path.join(d, name)
    s = open(p, encoding='utf8').read()
    for old, new in pairs:
        if old not in s:
            raise SystemExit(f'{name}: not found: {old[:60]!r}')
        s = s.replace(old, new, 1)
    open(p, 'w', encoding='utf8', newline='\r\n').write(s)


H_DAMP_OLD_START = "// Damps horizontal axes always"
H_DAMP_OLD_END = "export var targetOrientation"

NEW_MODEL = '''// Horizontal velocity has two parts. `moveVelocity` is the part driven by movement input; the
// rest of `velocity` is carried velocity: impulses, forces and anything else the engine added.
// On the ground, input velocity stops as soon as input is released, while carried velocity slides
// out under damping and a constant deceleration. In the air both parts are damped together.
export var moveVelocity = Vector3.Zero();

// Called when the engine applied a velocity other than the one we published (see initFrame): the
// applied velocity becomes input velocity, with nothing carried.
export function resyncMoveVelocity() {
  moveVelocity.x = velocity.x;
  moveVelocity.z = velocity.z;
}

// Damps the carried horizontal velocity (all horizontal velocity in the air) and the upward Y
// component only, so impulses fade but gravity-driven falling isn't capped to a slow terminal
// velocity. On the ground a fixed (speed-independent) deceleration is also taken off the carried
// velocity, so small pushes settle quickly without weakening fast impulses. Called from
// applyMovement before vertical/horizontal so jump-rise overrides aren't damped after being set.
export function dampVelocity() {
  // a zero publish (or a resync to rest) leaves no input velocity behind
  if (velocity.x === 0 && velocity.z === 0) {
    moveVelocity.x = 0;
    moveVelocity.z = 0;
  }
  let carryX = velocity.x - moveVelocity.x;
  let carryZ = velocity.z - moveVelocity.z;

  const tau = grounded ? settings.dampTimeGround : HORIZONTAL_DAMP_TIME_AIR;
  const damp = Math.exp(-tickTime / tau);
  carryX *= damp;
  carryZ *= damp;
  if (!grounded) {
    moveVelocity.x *= damp;
    moveVelocity.z *= damp;
  }
  if (velocity.y > 0) velocity.y *= damp;

  const stopDecel = grounded ? HORIZONTAL_STOP_DECEL_GROUND : HORIZONTAL_STOP_DECEL_AIR;
  if (stopDecel > 0) {
    // ground: the carried velocity; air: the whole horizontal velocity
    const x = grounded ? carryX : carryX + moveVelocity.x;
    const z = grounded ? carryZ : carryZ + moveVelocity.z;
    const speed = Math.sqrt(x * x + z * z);
    if (speed > 0) {
      const factor = Math.max(0, speed - stopDecel * tickTime) / speed;
      carryX *= factor;
      carryZ *= factor;
      if (!grounded) {
        moveVelocity.x *= factor;
        moveVelocity.z *= factor;
      }
    }
  }
  velocity.x = moveVelocity.x + carryX;
  velocity.z = moveVelocity.z + carryZ;

  if (velocity.y > 0) {
    velocity.y = Math.max(0, velocity.y - VERTICAL_STOP_DECEL * tickTime);
  }
}

// The previous tick's movement input and stepTime, for the ground input delay in updateVelocity.
var prevAxis = Vector3.Zero();
var prevTargetSpeed = 0;
var groundAxis = Vector3.Zero();
var lastStepTime = 0;

export var horizontalVelocity = Vector3.Zero();
function updateVelocity() {
  // While gliding, gliding_speed overrides the walk/jog/run selection — input
  // accelerates toward gliding_speed rather than the ground move speed (the
  // clamp in updateHorizontalVelocity still trims faster entry momentum).
  let targetSpeed = isGliding ? glidingSpeed
    : inputSystem.isPressed(InputAction.IA_MODIFIER) ? sprintSpeed
    : inputSystem.isPressed(InputAction.IA_WALK) ? walkSpeed
    : jogSpeed;

  // Hard-landing recovery: ignore movement input for a beat after a heavy
  // touchdown (set in index.ts landingAnimation), so the recover clip plays in
  // place instead of the avatar sliding away under input.
  if (time < landRecoverUntil) targetSpeed = 0;

  const carryX = velocity.x - moveVelocity.x;
  const carryZ = velocity.z - moveVelocity.z;

  // Ground input delay. previousStepTime is the engine time since the previous
  // tick. When it is about the previous tick's stepTime, the scene was sent on
  // consecutive frames: each reply lands in the frame its input was read, so
  // input would act with no frame of delay. The ground model then follows the
  // previous tick's input, so velocity changes one frame after the input at any
  // frame rate. When replies take a frame or more to land, that delay is already
  // there and the current input is used.
  const consecutive = prevStepTime < INPUT_DELAY_TICK_RATIO * lastStepTime;
  lastStepTime = stepTime;
  let axis = movementAxis;
  let groundTarget = targetSpeed;
  if (consecutive) {
    Vector3.copyFrom(prevAxis, groundAxis);
    axis = groundAxis;
    groundTarget = prevTargetSpeed;
  }
  Vector3.copyFrom(movementAxis, prevAxis);
  prevTargetSpeed = targetSpeed;

  if (!grounded) {
    // Air control: accelerate along the input, without exceeding targetSpeed
    // along it, so input never fights faster momentum.
    if (Vector3.lengthSquared(movementAxis) > 0 && targetSpeed > 0) {
      const accel = targetSpeed / HORIZONTAL_ACCEL_TIME_AIR + HORIZONTAL_STOP_DECEL_AIR;
      const along = velocity.x * movementAxis.x + velocity.z * movementAxis.z;
      const headroom = Math.max(0, targetSpeed - along);
      const delta = Math.min(accel * tickTime, headroom);
      moveVelocity.x += movementAxis.x * delta;
      moveVelocity.z += movementAxis.z * delta;
    }
  } else if (Vector3.lengthSquared(axis) === 0 || groundTarget === 0) {
    // Released: input velocity stops at once.
    moveVelocity.x = 0;
    moveVelocity.z = 0;
  } else {
    // Velocity follows the input direction. Its speed moves toward the gait
    // speed at a constant acceleration: the default jog speed over
    // accelTimeGround, the same for every gait. Pressing the opposite direction
    // keeps the speed and reverses the motion; a sideways part is dropped.
    let along = Math.abs(moveVelocity.x * axis.x + moveVelocity.z * axis.z);
    const step = (settings.jogSpeed / settings.accelTimeGround) * tickTime;
    along = Math.abs(groundTarget - along) <= step ? groundTarget
      : along + Math.sign(groundTarget - along) * step;
    moveVelocity.x = axis.x * along;
    moveVelocity.z = axis.z * along;
  }

  velocity.x = moveVelocity.x + carryX;
  velocity.z = moveVelocity.z + carryZ;
  Vector3.multiplyToRef(velocity, VEC3_HORIZONTAL_MASK, horizontalVelocity);
}

'''

p = os.path.join(d, 'horizontal.ts')
s = open(p, encoding='utf8').read()
a = s.index(H_DAMP_OLD_START)
b = s.index(H_DAMP_OLD_END)
s = s[:a] + NEW_MODEL + s[b:]
open(p, 'w', encoding='utf8', newline='\r\n').write(s)

edit('horizontal.ts', [
    ("import { GLIDER_TURN_MAX_DEGREES_SEC, HORIZONTAL_ACCEL_TIME_AIR, HORIZONTAL_ACCEL_TIME_GROUND, HORIZONTAL_DAMP_TIME_AIR, HORIZONTAL_DAMP_TIME_GROUND, HORIZONTAL_STOP_DECEL_AIR, HORIZONTAL_STOP_DECEL_GROUND, TURN_FULL_TIME, TURN_MAX_DEGREES_SEC,",
     "import { GLIDER_TURN_MAX_DEGREES_SEC, HORIZONTAL_ACCEL_TIME_AIR, HORIZONTAL_DAMP_TIME_AIR, HORIZONTAL_STOP_DECEL_AIR, HORIZONTAL_STOP_DECEL_GROUND, INPUT_DELAY_TICK_RATIO, TURN_FULL_TIME, TURN_MAX_DEGREES_SEC,"),
    ("import { landRecoverUntil, playerRotation, tickTime, time, velocity } from '.';",
     "import { landRecoverUntil, playerRotation, prevStepTime, stepTime, tickTime, time, velocity } from '.';"),
    ("""      velocity.x *= factor;
      velocity.z *= factor;
    }
  }
  setOrientation();""", """      velocity.x *= factor;
      velocity.z *= factor;
      moveVelocity.x *= factor;
      moveVelocity.z *= factor;
    }
  }
  setOrientation();"""),
])

edit('index.ts', [
    ("import { dampVelocity, movementAxis,", "import { dampVelocity, movementAxis, resyncMoveVelocity,"),
    ("""    Vector3.copyFrom(prevActualVelocity, prevRequestedVelocity);
  }""", """    Vector3.copyFrom(prevActualVelocity, prevRequestedVelocity);
    resyncMoveVelocity();
  }"""),
])

edit('constants.ts', [
    ("export const WALK_SPEED = 2.5; // max walk speed\nexport const JOG_SPEED = 8.18; // max run speed\nexport const SPRINT_SPEED = 11; // max sprint speed",
     "export const WALK_SPEED = 1.5; // max walk speed\nexport const JOG_SPEED = 8; // max jog speed\nexport const SPRINT_SPEED = 10; // max sprint speed"),
    ("""// Horizontal damping time constants (e-folding). All horizontal velocity
// (player input + impulses) decays toward zero with these time constants;
// input-axis acceleration counteracts the decay to maintain target speed.
// Grounded value is small for snappy stop on input release.
""", """// Horizontal damping time constants (e-folding). On the ground they apply to
// carried velocity (impulses, forces), not to input velocity, which stops on
// release; in the air they apply to all horizontal velocity.
"""),
    ("""// Constant horizontal deceleration — independent of current speed, so it
// dominates at walk speeds (snappy stop) and is relatively small for
// impulses (preserves push distance). Air value is usually small/zero so
// horizontal impulses can carry through air freely.
""", """// Constant horizontal deceleration — independent of current speed, so small
// pushes settle quickly while fast impulses keep most of their distance. On the
// ground it applies to carried velocity only. Air value is usually small/zero
// so horizontal impulses can carry through air freely.
"""),
    ("""// Time to reach target horizontal speed from rest (input acceleration).
// Independent of damp τ so accel feel doesn't change when tuning impulse decay.
export const HORIZONTAL_ACCEL_TIME_GROUND = 0.25;
""", """// Ground: time to reach the default jog speed from rest. The resulting
// acceleration (20 m/s²) is the same for every gait. Air: time to reach the
// target speed from rest.
export const HORIZONTAL_ACCEL_TIME_GROUND = 0.4;
"""),
    ("""export const HORIZONTAL_ACCEL_TIME_AIR = 0.75;
""", """export const HORIZONTAL_ACCEL_TIME_AIR = 0.75;
// Ground input delay: when previousStepTime is below this multiple of the
// previous tick's stepTime, the scene was sent on consecutive frames and the
// ground model uses the previous tick's input (see updateVelocity). The ratio is
// 1 for consecutive frames and about 2 when a frame is skipped.
export const INPUT_DELAY_TICK_RATIO = 1.5;
"""),
])
print('ok')
