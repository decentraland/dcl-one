import {
  AssetLoad, AvatarMovement, AvatarMovementInfo, engine, InputAction, inputSystem,
  PointerFilterMode, Transform, UiText, UiTransform, YGPositionType, YGUnit,
} from '@dcl/sdk/ecs'
import { Quaternion } from '@dcl/sdk/math'
import library from './library.ts'

const fps = 60
const horizons = [20, 40, 60]
const poses = library.map(c => ({ ...c, root: new Float32Array(c.root), feet: new Float32Array(c.feet) }))
const speeds = [1, 1.66, 2.2]
const angle = (v: number) => Math.atan2(Math.sin(v), Math.cos(v))
const src = (i: number) => 'assets/animations/' + (i < 0 ? 'Idle' : poses[i].name) + '.glb'
const count = (i: number) => poses[i].root.length / 3
function sample(a: Float32Array, t: number, k: number, stride: number, angular = false) {
  t = Math.min(a.length / stride - 1, Math.max(0, t))
  const lo = Math.floor(t) * stride + k
  const delta = a[Math.min(lo + stride, a.length - stride + k)] - a[lo]
  return a[lo] + (t % 1) * (angular ? angle(delta) : delta)
}

// Candidate trajectory and ankle pose/velocity in the simulation root's coordinate system.
const dimensions = 26
function row(i: number, f: number, out: Float32Array) {
  const { root, feet } = poses[i]
  const yaw = root[f*3+2], c = Math.cos(yaw), s = Math.sin(yaw)
  for (let h = 0; h < 3; h++) {
    const p = Math.min(count(i)-1, f+horizons[h])*3
    const dx = root[p]-root[f*3], dz = root[p+1]-root[f*3+1]
    out[h*4] = dx*c-dz*s
    out[h*4+1] = dx*s+dz*c
    out[h*4+2] = Math.sin(root[p+2]-yaw)
    out[h*4+3] = Math.cos(root[p+2]-yaw)
  }
  for (let k = 0; k < 6; k++) {
    out[12+k] = feet[f*6+k]
    out[18+k] = (feet[Math.min(count(i)-1,f+1)*6+k] - feet[Math.max(0,f-1)*6+k]) * fps * .5
  }
  const next = Math.min(count(i)-1,f+1)*3
  const dx = (root[next]-root[f*3])*fps, dz = (root[next+1]-root[f*3+1])*fps
  out[24] = dx*c-dz*s
  out[25] = dx*s+dz*c
}
const tables = poses.map((_, i) => {
  const a = new Float32Array(count(i) * dimensions)
  for (let f = 0; f < count(i); f++) row(i, f, a.subarray(f*dimensions,(f+1)*dimensions))
  return a
})
const query = new Float32Array(dimensions)
const weights = new Float32Array([3,3,1,1, 4,4,1.4,1.4, 5,5,2,2, 3,3,3,3,3,3, .07,.07,.07,.07,.07,.07, 2,2])
const velocity = { x: 0, y: -1.5, z: 0 }
const down = { x: 0, y: -1, z: 0 }
const axis = (a: InputAction, b: InputAction) => +inputSystem.isPressed(a) - +inputSystem.isPressed(b)

export function main() {
  AssetLoad.create(engine.addEntity(), { assets: [src(-1), ...poses.map((_,i) => src(i))] })
  const panel = engine.addEntity()
  UiTransform.create(panel)
  Object.assign(UiTransform.getMutable(panel), {positionType: YGPositionType.YGPT_ABSOLUTE, positionTop: 15,
    positionTopUnit: YGUnit.YGU_POINT, positionLeft: 32, positionLeftUnit: YGUnit.YGU_PERCENT,
    pointerFilter: PointerFilterMode.PFM_NONE})
  UiText.create(panel, {value:'Simple · Live search · F for replay', fontSize:16})
  let clip = -1, cursor = 0, yaw = 0, alignment = 0, due = 0, previousKey = -1
  let replay = false, held = false, armed = true, quiet = 0
  let lastPace = 1, lastHeading: number | undefined
  let turnTarget: number | undefined
  engine.addSystem(systemDt => {
    const info = AvatarMovementInfo.getOrNull(engine.PlayerEntity)
    const player = Transform.getOrNull(engine.PlayerEntity), camera = Transform.getOrNull(engine.CameraEntity)
    if (!info || !player || !camera) return
    const dt = Math.min(.12, info.previousStepTime || info.stepTime || systemDt)
    if (dt <= 0) return
    let seek: number | undefined
    if (clip < 0) yaw = -Quaternion.toEulerAngles(player.rotation).y * Math.PI/180
    const toggle = inputSystem.isPressed(InputAction.IA_SECONDARY)
    if (toggle && !held) {
      replay = !replay
      clip = -1
      armed = true
      previousKey = -1
      UiText.getMutable(panel).value = replay ? 'Simple · Reference replay · D to start · F for live' : 'Simple · Live search · F for replay'
      console.log('[simple-study] mode=' + (replay ? 'replay' : 'live'))
    }
    held = toggle
    const fwd = axis(InputAction.IA_FORWARD, InputAction.IA_BACKWARD)
    const right = axis(InputAction.IA_RIGHT, InputAction.IA_LEFT)
    const moving = !!(fwd || right)
    const pace = moving ? (inputSystem.isPressed(InputAction.IA_WALK) ? 0 : inputSystem.isPressed(InputAction.IA_MODIFIER) ? 2 : 1) : lastPace
    const key = ((fwd+1)*3+right+1)*3+pace
    const heading = -Quaternion.toEulerAngles(camera.rotation).y*Math.PI/180 - Math.atan2(right, fwd)
    const limit = speeds[pace]
    function enter(i: number, frame: number, offset: number) {
      clip = i
      cursor = frame
      alignment = offset
      seek = frame/fps
    }
    if (replay) {
      if (!moving && clip < 0) armed = true
      if (moving && armed && clip < 0) {
        const i = poses.findIndex(p => p.reference && p.pace === pace)
        // Fixed native camera in the source trace. Use the incoming stick direction.
        const initial = Math.atan2(82.533562, -56.464249)
        enter(i,0,heading-initial)
        armed = false
      }
    } else {
      const reversed = moving && clip >= 0 && quiet < .10 && lastHeading !== undefined
        && Math.cos(heading-lastHeading)<-.85 && Math.hypot(velocity.x,velocity.z)>.45
      quiet = moving ? 0 : quiet+dt
      due -= dt
      if (turnTarget !== undefined && (!moving || Math.abs(angle(heading-turnTarget))>.45)) due = 0
      if (due <= 0) turnTarget = undefined
      if (!moving && (clip < 0 || quiet > .85)) clip = -1
      else if (due <= 0 || key !== previousKey || reversed || clip < 0 || cursor >= count(clip)-2) {
        due = 10/fps
        const dir = angle(heading-yaw), c = Math.cos(yaw), s = Math.sin(yaw)
        const actual = info.actualVelocity
        const vx = -(actual?.x ?? velocity.x), vz = actual?.z ?? velocity.z
        const lx = vx*c-vz*s, lz = vx*s+vz*c
        const speed = moving ? limit : 0
        const gx = speed*Math.sin(dir), gz = speed*Math.cos(dir)
        if (clip >= 0) row(clip, Math.min(Math.floor(cursor),count(clip)-1), query)
        else row(0,0,query)
        query[24] = lx
        query[25] = lz
        for (let h=0;h<3;h++) {
          const t = horizons[h]/fps, k = 5, lag = (1-Math.exp(-k*t))/k
          query[h*4] = gx*t+(lx-gx)*lag
          query[h*4+1] = gz*t+(lz-gz)*lag
          const future = moving ? dir*(1-Math.exp(-3*t)) : 0
          query[h*4+2] = Math.sin(future)
          query[h*4+3] = Math.cos(future)
        }
        function cost(i: number, f: number, bound: number) {
          let sum = 0
          const table = tables[i], start = f*dimensions
          for (let k=0;k<dimensions && sum<bound;k++) {
            const d = query[k]-table[start+k]
            sum += weights[k]*d*d
          }
          return sum
        }
        const canContinue = !reversed && clip >= 0 && poses[clip].pace === pace && cursor < count(clip)-12
        let best = canContinue ? cost(clip,Math.floor(cursor),Infinity)*.82 : Infinity
        let index = -1, frame = 0
        for (let i=0;i<poses.length;i++) {
          // A seek within the playing GLB teleports its pose. Continue it or
          // transition to a distinct take so the avatar player can blend both.
          if (poses[i].pace !== pace || i === clip) continue
          // Opposed input must enter a captured braking step while it still carries
          // incoming momentum. Both native takes compete on trajectory and pose.
          const event = poses[i].reference ? 90 : 360
          const first = reversed ? event-6 : 0
          const last = reversed ? event : count(i)-31
          for (let f=first;f<=last;f+=reversed ? 1 : 3) {
            const score = cost(i,f,best)
            if (score < best) { best = score; index = i; frame = f }
          }
        }
        if (index >= 0) {
          enter(index,frame,yaw-poses[index].root[frame*3+2])
          if (reversed) {
            due = .95
            turnTarget = heading
          }
        }
      }
    }
    previousKey = key
    lastPace = pace
    if (moving) lastHeading = heading
    velocity.x = velocity.z = 0
    if (clip >= 0) {
      const r = poses[clip].root, end = Math.min(count(clip)-1,cursor+dt*fps)
      const dx = sample(r,end,0,3)-sample(r,cursor,0,3), dz = sample(r,end,1,3)-sample(r,cursor,1,3)
      const error = angle(heading-yaw)
      if (!replay && moving && Math.abs(error)<.74 && (turnTarget === undefined || due<.33)) {
        alignment += error*(1-Math.exp(-dt*3))
      }
      const c = Math.cos(alignment), s = Math.sin(alignment)
      // DCL world +X points right. The GLB skeleton has anatomical left at +X.
      velocity.x = -(dx*c+dz*s)/dt
      velocity.z = (dz*c-dx*s)/dt
      yaw = angle(alignment+sample(r,end,2,3,true))
      cursor = end
      if (end >= count(clip)-1 && replay) clip = -1
    }
    AvatarMovement.createOrReplace(engine.PlayerEntity, {
      velocity, orientation: (yaw*180/Math.PI+360)%360, groundDirection: down,
      animation: { src: src(clip), playbackTime: seek, transitionSeconds: replay ? .035 : .11,
        loop: clip<0, speed: 1, idle: clip<0, sounds: [] },
    })
  })
}
