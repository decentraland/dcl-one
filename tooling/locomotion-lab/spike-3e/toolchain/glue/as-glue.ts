// Our AssemblyScript glue (part of the SDK, not creator code): IO slots <-> SDK objects, creator step, commit.
import { step as creatorStep, initialState } from './controller'
import { MovementInput, WorldObservation, Zone } from '__AS_MOVEMENT__'
import { Vector3 } from '__AS_MATH__'

const io = new StaticArray<f64>(64)
export function ioPtr(): usize {
  return changetype<usize>(io)
}

let accepted = initialState()
let pending = accepted
const ANIMS: string[] = ['idle', 'walk', 'jog', 'run', 'jump', 'fall', 'jetpack']

function v3(o: i32): Vector3 {
  return Vector3.create(io[o], io[o + 1], io[o + 2])
}

export function step(): void {
  if (io[0] == 1) accepted = pending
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
  const r = creatorStep(input, world, accepted, io[47])
  pending = r.next
  io[48] = r.intent.velocity.x
  io[49] = r.intent.velocity.y
  io[50] = r.intent.velocity.z
  io[51] = r.intent.yaw
  io[52] = <f64>ANIMS.indexOf(r.intent.animation)
}

// no host imports: abort traps
export function cellAbort(msg: string | null, file: string | null, line: u32, col: u32): void {
  unreachable()
}
