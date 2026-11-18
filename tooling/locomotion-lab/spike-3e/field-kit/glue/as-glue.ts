// Our AssemblyScript glue around the converted creator controller (SDK side, not creator code).
// Same IO layout and behaviour as glue/cell-glue.ts (web/layout.js); slot numbers are repeated here
// because AssemblyScript cannot import the JS layout. The cell keeps no state between calls.
import { step as creatorStep, State } from './controller'
import { MovementInput, WorldObservation, Zone } from '__AS_MOVEMENT__'
import { Vector3 } from '__AS_MATH__'

const io = new StaticArray<f64>(72)
export function ioPtr(): usize {
  return changetype<usize>(io)
}

const MODES: string[] = ['ground', 'air', 'jetpack']
const GAITS: string[] = ['walk', 'jog', 'run']
const ANIMS: string[] = ['idle', 'walk', 'jog', 'run', 'jump', 'fall', 'jetpack']
const PREV: i32 = 36
const NEXT: i32 = 55

let bias: f64 = 0
let spin: i32 = 0
const keep: Array<Vector3> = []

function v3(o: i32): Vector3 {
  return Vector3.create(io[o], io[o + 1], io[o + 2])
}

function readState(o: i32): State {
  const s = new State()
  s.mode = MODES[<i32>io[o]]
  s.gait = GAITS[<i32>io[o + 1]]
  s.velocity = v3(o + 2)
  s.yaw = io[o + 5]
  s.jumpHeld = io[o + 6] != 0
  s.jetpackHeld = io[o + 7] != 0
  s.fuel = io[o + 8]
  s.airTime = io[o + 9]
  s.time = io[o + 10]
  s.lastGroundedAt = io[o + 11] != 0 ? io[o + 12] : NaN
  return s
}

function writeState(o: i32, s: State): void {
  io[o] = <f64>MODES.indexOf(s.mode)
  io[o + 1] = <f64>GAITS.indexOf(s.gait)
  io[o + 2] = s.velocity.x
  io[o + 3] = s.velocity.y
  io[o + 4] = s.velocity.z
  io[o + 5] = s.yaw
  io[o + 6] = s.jumpHeld ? 1 : 0
  io[o + 7] = s.jetpackHeld ? 1 : 0
  io[o + 8] = s.fuel
  io[o + 9] = s.airTime
  io[o + 10] = s.time
  const has = !isNaN(s.lastGroundedAt)
  io[o + 11] = has ? 1 : 0
  io[o + 12] = has ? s.lastGroundedAt : 0
}

export function step(): void {
  const test = <i32>io[0]
  if (test == 1) while (true) spin++
  if (test == 2) while (true) keep.push(Vector3.create(1, 2, 3))
  if (test == 3) {
    bias = 1000
    unreachable()
  }
  const input = new MovementInput()
  input.move.x = io[1]
  input.move.y = io[2]
  input.cameraYaw = io[3]
  input.jump = io[4] != 0
  input.sprint = io[5] != 0
  input.walk = io[6] != 0
  input.jetpack = io[7] != 0
  const world = new WorldObservation()
  world.position = v3(8)
  world.velocity = v3(11)
  world.grounded = io[14] != 0
  world.groundNormal = v3(15)
  world.platformVelocity = io[18] != 0 ? v3(19) : null
  const zc = <i32>io[22]
  for (let i = 0; i < zc; i++) {
    const o = 23 + i * 6
    const z = new Zone()
    z.kind = io[o] == 0 ? 'boost' : 'water'
    z.center = v3(o + 1)
    z.radius = io[o + 4]
    z.strength = io[o + 5]
    world.zones.push(z)
  }
  const r = creatorStep(input, world, readState(PREV), io[35])
  io[50] = r.intent.velocity.x + bias
  io[51] = r.intent.velocity.y
  io[52] = r.intent.velocity.z
  io[53] = r.intent.yaw
  io[54] = <f64>ANIMS.indexOf(r.intent.animation)
  writeState(NEXT, r.next)
  if (test == 4) io[51] = NaN
}

// no host imports: abort traps
export function cellAbort(msg: string | null, file: string | null, line: u32, col: u32): void {
  unreachable()
}
