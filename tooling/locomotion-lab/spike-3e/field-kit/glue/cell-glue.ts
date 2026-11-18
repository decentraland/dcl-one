// Our JS glue around the creator's controller (SDK side, not creator code): IO slots -> SDK objects,
// creator step(input, world, previousState, dt), intent + next state -> IO slots. The cell keeps no
// state between calls: previousState comes from the engine. Bundled with the creator file into
// cell.js, which QuickJS evaluates, the postMessage worker runs, and the engine uses as its own
// default controller. `bias` + the TEST slot are the kit's fault injection.
import * as creator from '@creator'
import { IO, ST_, MODES, GAITS, ANIMS, SLOTS, STATE_SLOTS } from '../web/layout.js'

const io = new Float64Array(SLOTS)
let bias = 0
let spin = 0
const keep: unknown[] = []

const v3 = (o: number) => ({ x: io[o], y: io[o + 1], z: io[o + 2] })

function readState(o: number): creator.State {
  return {
    mode: MODES[io[o + ST_.MODE]] as creator.State['mode'],
    gait: GAITS[io[o + ST_.GAIT]] as creator.State['gait'],
    velocity: v3(o + ST_.VEL),
    yaw: io[o + ST_.YAW],
    jumpHeld: io[o + ST_.JUMP_HELD] !== 0,
    jetpackHeld: io[o + ST_.JET_HELD] !== 0,
    fuel: io[o + ST_.FUEL],
    airTime: io[o + ST_.AIR],
    time: io[o + ST_.TIME],
    lastGroundedAt: io[o + ST_.HAS_GROUNDED_AT] !== 0 ? io[o + ST_.GROUNDED_AT] : undefined,
  }
}

function writeState(o: number, s: creator.State) {
  io[o + ST_.MODE] = MODES.indexOf(s.mode)
  io[o + ST_.GAIT] = GAITS.indexOf(s.gait)
  io[o + ST_.VEL] = s.velocity.x
  io[o + ST_.VEL + 1] = s.velocity.y
  io[o + ST_.VEL + 2] = s.velocity.z
  io[o + ST_.YAW] = s.yaw
  io[o + ST_.JUMP_HELD] = s.jumpHeld ? 1 : 0
  io[o + ST_.JET_HELD] = s.jetpackHeld ? 1 : 0
  io[o + ST_.FUEL] = s.fuel
  io[o + ST_.AIR] = s.airTime
  io[o + ST_.TIME] = s.time
  io[o + ST_.HAS_GROUNDED_AT] = s.lastGroundedAt !== undefined ? 1 : 0
  io[o + ST_.GROUNDED_AT] = s.lastGroundedAt !== undefined ? s.lastGroundedAt : 0
}

function step(): void {
  const test = io[IO.TEST]
  if (test === 1) for (;;) spin++
  if (test === 2) for (;;) keep.push({ a: 1, b: [1, 2, 3], c: 'x' + keep.length })
  if (test === 3) {
    bias = 1000
    throw new Error('cell fault after changing hidden state')
  }
  const zones = []
  for (let i = 0; i < io[IO.ZONE_COUNT]; i++) {
    const o = IO.ZONES + i * IO.ZONE_STRIDE
    zones.push({ kind: io[o] === 0 ? ('boost' as const) : ('water' as const), center: v3(o + 1), radius: io[o + 4], strength: io[o + 5] })
  }
  const input = {
    move: { x: io[IO.MOVE_X], y: io[IO.MOVE_Y] }, cameraYaw: io[IO.CAM_YAW],
    jump: io[IO.JUMP] !== 0, sprint: io[IO.SPRINT] !== 0, walk: io[IO.WALK] !== 0, jetpack: io[IO.JETPACK] !== 0,
  }
  const world = {
    position: v3(IO.POS), velocity: v3(IO.VEL), grounded: io[IO.GROUNDED] !== 0, groundNormal: v3(IO.NORMAL),
    platformVelocity: io[IO.HAS_PLATFORM] !== 0 ? v3(IO.PLATFORM) : undefined, zones,
  }
  const r = creator.step(input, world, readState(IO.PREV), io[IO.DT])
  io[IO.OUT_VEL] = r.intent.velocity.x + bias
  io[IO.OUT_VEL + 1] = r.intent.velocity.y
  io[IO.OUT_VEL + 2] = r.intent.velocity.z
  io[IO.OUT_YAW] = r.intent.yaw
  io[IO.OUT_ANIM] = ANIMS.indexOf(r.intent.animation)
  writeState(IO.NEXT, r.next)
  if (test === 4) io[IO.OUT_VEL + 1] = NaN
}

;(globalThis as any).__cell = { io, step, initialState: () => { writeState(IO.NEXT, creator.initialState()); return io.slice(IO.NEXT, IO.NEXT + STATE_SLOTS) } }
