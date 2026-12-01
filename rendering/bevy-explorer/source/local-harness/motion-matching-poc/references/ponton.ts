/** JLPM22 ExampleThirdPerson (MIT). Unity exports the stock JLData used by this controller. */
import { Quaternion as Q, Vector3 as V } from '@dcl/sdk/math'
import type { Quaternion, Vector3 } from '@dcl/sdk/math'

const dt = Math.fround(1 / 60)
const adjustment = (1 - fastExp(Math.LN2 * dt / (.1 + .00001)))
const forward = { x: 0, y: 0, z: 1 }

function reader(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 0
  const u = () => { const n = view.getUint32(offset, true); offset += 4; return n }
  const f = () => { const n = view.getFloat32(offset, true); offset += 4; return n }
  const str = () => {
    let len = 0, shift = 0, digit = 0
    do {
      digit = view.getUint8(offset++)
      len += (digit & 127) << shift
      shift += 7
    } while (digit & 128)
    let name = ''
    for (let i = 0; i < len; i++) name += String.fromCharCode(view.getUint8(offset++))
    return name
  }
  const vec = () => ({ x: f(), y: f(), z: f() })
  return { u, f, str, vec, skip: (n: number) => { offset += n } }
}

export function pontonDatabase(poseData: Uint8Array, featureData: Uint8Array, skeletonData: Uint8Array) {
  const sk = reader(skeletonData), n = sk.u()
  const joints = Array.from({ length: n }, () => {
    const name = sk.str()
    sk.u()
    const parent = sk.u(), offset = sk.vec()
    sk.u()
    return { name, parent, offset }
  })
  joints[0].parent = -1
  const p = reader(poseData), clips = p.u()
  if (clips !== 1) throw Error('Expected the stock single-clip JLData')
  p.u(); p.u()
  const frameTime = p.f(), samples = p.u(), bones = p.u()
  if (bones !== n || Math.round(1/frameTime) !== 60) throw Error('Unexpected JLData skeleton or frame rate')
  p.u()
  const stride = n*13
  const poses = new Float32Array(samples*stride)
  for (let i = 0; i < samples; i++) {
    for (let j = 0; j < stride; j++) poses[i*stride+j] = p.f()
    p.skip(8)
  }
  const f = reader(featureData), rows = f.u(), staticSize = f.u(), dims = f.u(), groups = f.u()
  if (rows !== samples || staticSize !== dims) throw Error('Unexpected JLData features')
  const mean = new Float32Array(dims), deviation = new Float32Array(dims)
  for (let i = 0; i < dims; i++) { mean[i] = f.f(); deviation[i] = f.f() }
  const weights = new Float32Array(dims)
  let start = 0
  for (let i = 0; i < groups; i++) {
    f.str()
    const count = f.u()*f.u()
    weights.fill(1, start, start+count)
    start += count
  }
  if (start !== dims) throw Error('Incomplete JLData feature schema')
  const features = new Float32Array(rows*dims), valid = new Uint8Array(rows)
  for (let i = 0; i < rows; i++) {
    valid[i] = f.u()
    for (let j = 0; j < dims; j++) features[i*dims+j] = f.f()
  }
  return { joints, poses, stride, features, mean, deviation, weights, valid, dims }
}

function fastExp(x: number) { return 1 / (1+x+.48*x*x+.235*x*x*x) }
function axis(position: number, velocity: number, acceleration: number, target: number, duration: number, positionHalfLife: number) {
  const y = 2*Math.LN2 / (positionHalfLife+.00001), decay = fastExp(y*duration)
  const j0 = velocity-target, j1 = acceleration+j0*y
  return [
    position+target*duration+(j1/(y*y)+j0/y)*(1-decay)-decay*j1*duration/y,
    (j0+j1*duration)*decay+target, (acceleration-j1*y*duration)*decay,
  ] as const
}

function inverse(q: Quaternion): Quaternion { return { x: -q.x, y: -q.y, z: -q.z, w: q.w } }
function angleAxis(q: Quaternion) {
  const sign = q.w < 0 ? -1 : 1
  const norm = Math.hypot(q.x,q.y,q.z)
  const factor = norm > 1e-6 ? sign*2*Math.atan2(norm,sign*q.w)/norm : sign*2
  return { x: q.x*factor, y: q.y*factor, z: q.z*factor }
}
function axisQuat(x: Vector3) {
  const angle = V.length(x)
  const s = angle > 1e-7 ? Math.sin(angle*.5)/angle : .5
  return { x:x.x*s, y:x.y*s, z:x.z*s, w:Math.cos(angle*.5) }
}
// Unity's float quaternion logarithm resolves tiny rotations to zero when w rounds to 1.
// Its adjustment clamp still applies the original slerp in that case.
function unityAngularMagnitude(q: Quaternion) {
  if (q.x*q.x+q.y*q.y+q.z*q.z<1e-16) return 2*Math.hypot(q.x,q.y,q.z)
  return 2*Math.acos(Math.min(1,Math.abs(Math.fround(q.w))))
}
// Both Unity character controllers rotate about Y. math.inverse, its float quaternion
// logarithm and Transform.rotation's normalization determine which way the
// remaining angular velocity carries an exact 180-degree input reversal.
const f32 = Math.fround
const product = (a: number, b: number) => f32(a*b)
function unityYawError(yaw: Quaternion, goal: Quaternion) {
  const y=f32(goal.y), w=f32(goal.w)
  const inverseNorm=f32(1/f32(f32(y*y)+f32(w*w)))
  const invY=f32(-y*inverseNorm), invW=f32(w*inverseNorm)
  const errorY=f32(f32(yaw.w*invY)+f32(yaw.y*invW))
  const errorW=f32(f32(yaw.w*invW)-f32(yaw.y*invY))
  const sign=errorW<0?-1:1
  return Math.abs(errorY)<1e-8 ? 2*errorY*sign :
    2*f32(Math.acos(Math.min(1,Math.abs(errorW))))*Math.sign(errorY)*sign
}
function unityYaw(angle: number, goal: Quaternion, transform = true) {
  const half=product(angle,.5), magnitude=Math.abs(half)
  const sin=magnitude<1e-8 ? half : product(f32(f32(Math.sin(magnitude))/magnitude),half)
  const cos=f32(Math.cos(magnitude))
  const y=f32(f32(cos*f32(goal.y))+f32(sin*f32(goal.w)))
  const w=f32(f32(cos*f32(goal.w))-f32(sin*f32(goal.y)))
  if (!transform) return {x:0,y,z:0,w}
  const length=f32(Math.sqrt(f32(product(y,y)+product(w,w))))
  return {x:0,y:f32(y/length),z:0,w:f32(w/length)}
}
function unityYawSpring(error: number, rate: number, halfLife: number, duration: number) {
  // In Unity the inspector stores responsiveness, then computes the half-life as 1 - responsiveness.
  const authoredHalfLife = f32(1-f32(1-halfLife))
  const damping=f32(product(2,f32(Math.LN2)) / f32(authoredHalfLife+f32(.00001)))
  const time=f32(duration), x=product(damping,time)
  const quadratic=product(product(f32(.48),x),x)
  const cubic=product(product(product(f32(.235),x),x),x)
  const attenuation=f32(1/f32(f32(f32(1+x)+quadratic)+cubic))
  const j=f32(rate+product(error,damping))
  return [product(attenuation,f32(error+product(j,time))),
    product(attenuation,f32(rate-product(product(j,damping),time)))] as const
}
function resetMotor() {
  return { x: 0, z: 0, vx: 0, vz: 0, ax: 0, az: 0, yaw: Q.Identity(), desired: Q.Identity(), yawRate: 0 }
}
type PlanarMotor = ReturnType<typeof resetMotor>

function stepMotor(motor: PlanarMotor, targetX: number, targetZ: number, relativeYaw: number,
  positionHalfLife: number, yawHalfLife: number, rootDriven: boolean) {
  const [x, vx, ax] = axis(motor.x, motor.vx, motor.ax, targetX, dt, positionHalfLife)
  const [z, vz, az] = axis(motor.z, motor.vz, motor.az, targetZ, dt, positionHalfLife)
  const [rotation, rate] = unityYawSpring(relativeYaw, motor.yawRate, yawHalfLife, dt)
  motor.vx = vx
  motor.vz = vz
  motor.ax = ax
  motor.az = az
  motor.yawRate = rate
  const moving = !rootDriven && Math.hypot(vx, vz) > .01
  if (rootDriven || moving) motor.yaw = unityYaw(rotation, motor.desired)
  if (moving) {
    motor.x = x
    motor.z = z
  }
}

function motorYaw(rotation: Quaternion) {
  const facing = V.rotate(forward, rotation)
  return Math.atan2(facing.x, facing.z)
}

function normalizePair(a: number, b: number) {
  const scale = f32(1 / f32(Math.sqrt(f32(product(a, a) + product(b, b)))))
  return [product(a, scale), product(b, scale)] as const
}

// Planar form of Unity.Mathematics.LookRotation. Float rounding affects the
// side chosen by the quaternion spring during an exact reversal.
function pontonLookRotation(right: number, forward: number): Quaternion {
  const [x, z] = normalizePair(f32(right), f32(forward))
  const [rightX, rightZ] = normalizePair(z, -x)
  const up = f32(product(z, rightX) - product(x, rightZ))
  const trace = f32(f32(1 + Math.abs(rightX)) + f32(up + Math.abs(z)))
  const cross = f32(x - rightZ)
  const negativeRight = rightX < 0 || Object.is(rightX, -0)
  const [y, w] = negativeRight ? normalizePair(trace, cross) : normalizePair(cross, trace)
  return { x: 0, y, z: 0, w }
}

export function pontonGroundMotor() {
  let motor = resetMotor()
  const result = { x: 0, z: 0, yaw: 0 }
  function sample() {
    result.x = f32(motor.x)
    result.z = f32(motor.z)
    result.yaw = motorYaw(motor.yaw)
    return result
  }
  return {
    reset() {
      motor = resetMotor()
      return sample()
    },
    step(right: number, fwd: number) {
      if (Math.hypot(right, fwd) > .0001) motor.desired = pontonLookRotation(right, fwd)
      stepMotor(motor, 2.5 * right, 2.5 * fwd, unityYawError(motor.yaw, motor.desired), .5, .2, false)
      return sample()
    },
  }
}

function decay(position: Vector3, velocity: Vector3, halfLife: number, time: number) {
  const y = 2*Math.LN2/(halfLife+.00001), e = fastExp(y*time)
  const j = V.add(velocity,V.scale(position,y))
  return [V.scale(V.add(position,V.scale(j,time)),e), V.scale(V.subtract(velocity,V.scale(j,y*time)),e)] as const
}
function limit(vector: Vector3, maximum: number) {
  const magnitude = V.length(vector)
  return magnitude > maximum ? V.scale(vector, maximum/magnitude) : vector
}

type Database = ReturnType<typeof pontonDatabase>
export type MatchingFrame = {
  position: Vector3, rotation: Quaternion, frame: number, query: Float32Array, targetSpeed: number
}
export type CrowdProfile = {
  rotation(frame: number, bone: number): Quaternion
  vector(frame: number, bone: number, block: number): Vector3
  select(frame: MatchingFrame): number
  after(frame: MatchingFrame): void
  reset(): void
}

export function pontonPlayer(db: Database, crowd?: CrowdProfile) {
  const settings = { speed: crowd ? 3 : 2.5, positionHalfLife: .5, yawHalfLife: .2, blendHalfLife: .1, searchFrames: 10 }
  const n = db.joints.length
  const state = new Float32Array(7+n*3), orientations = new Float32Array(n*4), path = new Float32Array(12)
  const first = db.valid.indexOf(1)
  const q = crowd?.rotation ?? ((f: number, b: number) => {
    const i = f*db.stride+n*3+b*4
    return { x:db.poses[i], y:db.poses[i+1], z:db.poses[i+2], w:db.poses[i+3] }
  })
  const p = (f: number, b: number, block = 0) => {
    if (crowd) return crowd.vector(f,b,block)
    const i = f*db.stride+block*n+b*3
    return { x:db.poses[i], y:db.poses[i+1], z:db.poses[i+2] }
  }
  const root = { position: V.Zero(), rotation: Q.Identity() }
  const query = new Float32Array(db.dims)
  const qOffset = db.joints.map(() => Q.Identity()), qRate = db.joints.map(() => V.Zero())
  const worldPosition = db.joints.map(() => V.Zero()), worldRotation = db.joints.map(() => Q.Identity())
  let hips = V.Zero(), hipsRate = V.Zero()
  let animationOrigin = V.Zero(), animationRotation = Q.Identity()
  let worldOrigin = V.Zero(), worldOrientation = Q.Identity()
  let motor = resetMotor(), jumps = 0
  let rootVelocity = V.Zero(), rootAngularSpeed = 0
  let current = first, timer = 0, previousX = 0, previousZ = 0

  function rebase() {
    animationOrigin = p(current,0)
    animationRotation = inverse(q(current,0))
    worldOrigin = root.position
    worldOrientation = root.rotation
  }

  function applyPose() {
    const former = root.position, formerRotation = root.rotation
    const origin = Q.multiply(worldOrientation,animationRotation)
    root.position = V.add(worldOrigin,V.rotate(V.subtract(p(current,0),animationOrigin), origin))
    // Unity's Transform normalizes the composed world rotation. This matters
    // to the next tick's small-angle clamp after the character comes to rest.
    root.rotation = crowd ? Q.multiply(origin,q(current,0)) :
      Q.normalize(Q.multiply(worldOrientation,Q.multiply(animationRotation,q(current,0))))
    rootVelocity = V.scale(V.subtract(root.position, former),1/dt)
    const delta = Q.multiply(root.rotation,inverse(formerRotation))
    rootAngularSpeed = unityAngularMagnitude(delta)/dt
    worldPosition[0] = root.position
    worldRotation[0] = root.rotation
    ;[hips,hipsRate] = decay(hips,hipsRate,settings.blendHalfLife,dt)
    for (let bone = 1; bone < n; bone++) {
      const parent = db.joints[bone].parent
      const [axis, rate] = decay(angleAxis(qOffset[bone]),qRate[bone],settings.blendHalfLife,dt)
      qOffset[bone] = axisQuat(axis)
      qRate[bone] = rate
      const local = Q.multiply(q(current,bone),qOffset[bone])
      const offset = bone === 1 ? V.add(p(current,1),hips) : db.joints[bone].offset
      worldPosition[bone] = V.add(worldPosition[parent],V.rotate(offset,worldRotation[parent]))
      worldRotation[bone] = Q.multiply(worldRotation[parent],local)
    }
  }

  function transition(next: number) {
    for (let i = 1; i < n; i++) {
      qOffset[i] = Q.normalize(Q.multiply(inverse(q(next,i)),Q.multiply(q(current,i),qOffset[i])))
      qRate[i] = V.add(qRate[i],V.subtract(p(current,i,10),p(next,i,10)))
    }
    hips = V.add(hips,V.subtract(p(current,1),p(next,1)))
    hipsRate = V.add(hipsRate,V.subtract(p(current,1,7),p(next,1,7)))
    current = next
    rebase()
    jumps++
  }

  function output(dx: number,dz: number) {
    const facing = V.rotate(forward,root.rotation)
    state.set([motor.x,motor.z,Math.atan2(facing.x,facing.z),dx/dt,dz/dt,current,jumps])
    for (let i = 0; i < n; i++) {
      const position = worldPosition[i], rotation = worldRotation[i]
      state.set([position.x,position.y,position.z],7+i*3)
      orientations.set([rotation.x,rotation.y,rotation.z,rotation.w],4*i)
    }
  }

  function reset() {
    jumps = previousX = previousZ = 0
    motor = resetMotor()
    current = first
    crowd?.reset()
    timer = 0
    hips = hipsRate = V.Zero()
    root.position = V.Zero()
    root.rotation = Q.Identity()
    qOffset.forEach((_, i) => { qOffset[i] = Q.Identity(); qRate[i] = V.Zero() })
    rebase()
    applyPose()
    rootVelocity = V.Zero()
    rootAngularSpeed = 0
    output(0,0)
  }
  reset()
  return { state, orientations, path, joints: db.joints, reset, settings,
    get movementYaw() {
      return motorYaw(motor.yaw)
    },
    step(right: number, fwd: number, walk = false) {
      const { positionHalfLife, yawHalfLife } = settings
      const speed = crowd && walk ? settings.speed/2 : settings.speed
      if (right !== previousX || fwd !== previousZ) {
        if (right*previousX + fwd*previousZ < .5) timer = 0
        if (crowd && (right || fwd)) motor.desired = axisQuat({ x:0, y:Math.atan2(right,fwd), z:0 })
        else if (!crowd && Math.hypot(right,fwd) > .0001) motor.desired = pontonLookRotation(right,fwd)
        previousX = right; previousZ = fwd
      }

      const {x,z,vx,vz,ax,az,yawRate,desired} = motor
      const relative = unityYawError(motor.yaw,desired)
      const invRoot = inverse(root.rotation)
      query.set(db.features.subarray(current*db.dims,(current+1)*db.dims))
      let px = [x,vx,ax] as readonly [number,number,number]
      let pz = [z,vz,az] as readonly [number,number,number]
      for (let i = 0; i < 3; i++) {
        px = axis(...px,right*speed,20*dt,positionHalfLife)
        pz = axis(...pz,fwd*speed,20*dt,positionHalfLife)
        const future = V.rotate(V.subtract({ x:px[0], y:0, z:pz[0] },root.position), invRoot)
        const [rot] = unityYawSpring(relative,yawRate,yawHalfLife,20*(i+1)*dt)
        const aim = V.rotate(forward,Q.multiply(invRoot,unityYaw(rot,desired,false)))
        query[2*i] = future.x
        query[2*i+1] = future.z
        query[6+2*i] = aim.x
        query[7+2*i] = aim.z
        path[2*i] = px[0]
        path[2*i+1] = pz[0]
      }

      stepMotor(motor,right*speed,fwd*speed,relative,positionHalfLife,yawHalfLife,!!crowd)
      if (!crowd) {
        worldOrigin = V.add(worldOrigin,limit(V.scale(V.subtract({x:motor.x,y:0,z:motor.z},root.position),adjustment),.1*V.length(rootVelocity)*dt))
        const correction = Q.normalize(Q.slerp(Q.Identity(),Q.multiply(inverse(root.rotation),motor.yaw),adjustment))
        const maximum = .1*rootAngularSpeed*dt
        const limited = unityAngularMagnitude(correction) > maximum
          ? axisQuat(V.scale(V.normalize(angleAxis(correction)),maximum)) : correction
        worldOrientation = Q.multiply(limited,worldOrientation)
      }

      if (timer <= 0 || current+1 >= db.valid.length) {
        for (let i = 0; i < 12; i++) query[i] = (query[i]-db.mean[i])/db.deviation[i]
        let best = current, cost = db.valid[current] ? 0 : Infinity
        if (crowd) {
          best = crowd.select({ ...root, frame: current, query, targetSpeed: Math.hypot(px[1],pz[1]) })
        } else {
        if (Number.isFinite(cost)) for (let i = 0; i < 12; i++) {
          const difference = query[i]-db.features[current*db.dims+i]
          cost += difference*difference
        }
        for (let i = 0; i < db.valid.length; i++) {
          if (!db.valid[i]) continue
          let sum = 0
          for (let j = 0; j < db.dims && sum < cost; j++) {
            const difference = query[j]-db.features[i*db.dims+j]
            sum += difference*difference*db.weights[j]
          }
          if (sum < cost) { best = i; cost = sum }
        }
        }
        if (Math.abs(best-current) > 20) transition(best)
        timer = Math.fround(settings.searchFrames/60)
      } else timer = Math.fround(timer-dt)
      current = Math.min(current+1,db.valid.length-1)
      applyPose()
      if (crowd) {
        motor.x = root.position.x
        motor.z = root.position.z
        crowd.after({ ...root, frame: current, query, targetSpeed: Math.hypot(px[1],pz[1]) })
      }
      for (let i=0; i<3; i++) {
        path[2*i] -= motor.x
        path[2*i+1] -= motor.z
        const k=2*i, row=current*db.dims
        const match = V.rotate({ x: db.features[row+k]*db.deviation[k]+db.mean[k], y:0,
          z: db.features[row+k+1]*db.deviation[k+1]+db.mean[k+1] },root.rotation)
        path[6+k] = match.x+root.position.x-motor.x
        path[7+k] = match.z+root.position.z-motor.z
      }
      output(motor.x-x,motor.z-z)
    },
  }
}
