// Our glue around a creator's movement cell (JS / QuickJS): unpack IO slots into SDK objects, call step, pack.
import * as cell from '@creator'

const io = new Float64Array(64)
const ANIMS = ['idle', 'walk', 'jog', 'run', 'jump', 'fall', 'jetpack']
let accepted = cell.initialState()
let pending = accepted

const v3 = (o: number) => ({ x: io[o], y: io[o + 1], z: io[o + 2] })

function step(): void {
  if (io[0] === 1) accepted = pending
  const zones = []
  for (let i = 0; i < io[22]; i++) {
    const o = 23 + i * 6
    zones.push({ kind: io[o] === 0 ? ('boost' as const) : ('water' as const), center: v3(o + 1), radius: io[o + 4], strength: io[o + 5] })
  }
  const input = { move: { x: io[1], y: io[2] }, cameraYaw: io[3], jump: io[4] !== 0, sprint: io[5] !== 0, walk: io[6] !== 0, jetpack: io[7] !== 0 }
  const world = { position: v3(8), velocity: v3(11), grounded: io[14] !== 0, groundNormal: v3(15), platformVelocity: io[18] !== 0 ? v3(19) : undefined, zones }
  const r = cell.step(input, world, accepted, io[47])
  pending = r.next
  io[48] = r.intent.velocity.x
  io[49] = r.intent.velocity.y
  io[50] = r.intent.velocity.z
  io[51] = r.intent.yaw
  io[52] = ANIMS.indexOf(r.intent.animation)
}

;(globalThis as any).__cell = { io, step }
