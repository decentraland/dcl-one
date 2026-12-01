import { Quaternion, Vector3 } from '@dcl/sdk/math'

type Clip = { name: string, first: number, count: number, duration: number, loop: boolean }
export type SousaData = {
  rig: { name: string, parent: number, rest: number[] }[]
  clips: Clip[]
  rate: number
  frames: number
  rows: number
  mean: number[]
  deviation: number[]
  weight: number[]
  rootYawF32?: boolean
}

const tick = 1/60
const pi = Math.PI
const wrap = (x: number, length: number) => ((x % length) + length) % length
const angle = (x: number) => wrap(x + pi, 2*pi) - pi
const yawOf = (q: Quaternion) => Math.atan2(2*(q.w*q.y+q.x*q.z), 1-2*(q.y*q.y+q.x*q.x))
const blend = (a: number, b: number, weight: number) => a+(b-a)*weight
const smooth = (x: number, v: number, target: number, halfLife: number, dt: number) => {
  const damping = 2*Math.LN2/(halfLife+1e-5)
  const h = damping*dt
  const decay = 1/(1+h+.48*h*h+.235*h*h*h)
  const error = x-target
  const derivative = v+error*damping
  return [decay*(error+derivative*dt)+target, decay*(v-derivative*h)]
}

// Search the native pre-order kd-tree with the original weighted distance and
// near/far traversal. Keeping its order also preserves ties in the baked data.
export function sousaSearch(data: SousaData, features: Float32Array, tree: Int32Array) {
  const count = data.weight.length
  const right = new Int32Array(tree.length)
  function link(index: number): number {
    if (index >= tree.length) throw Error('Incomplete Sousa search tree')
    if (tree[index] < 0) return index+1
    if (tree[index] >= data.rows) throw Error('Invalid Sousa feature index')
    right[index] = link(index+1)
    return link(right[index])
  }
  if (link(0) !== tree.length || features.length !== count*data.rows) throw Error('Invalid Sousa feature data')
  return (query: Float32Array) => {
    let best = -1, distance = Infinity
    function visit(i: number, axis: number) {
      const row = tree[i]
      if (row < 0) return
      let cost = 0
      const offset = row*count
      for (let k=0; k<count; k++) {
        const d = features[offset+k]-query[k]
        cost += d*d*data.weight[k]
      }
      if (cost < distance) { distance = cost; best = row }
      const diff = query[axis]-features[offset+axis]
      const next = (axis+1)%count
      visit(diff < 0 ? i+1 : right[i], next)
      if (diff*diff*data.weight[axis] < distance) visit(diff < 0 ? right[i] : i+1, next)
    }
    visit(0,0)
    return best
  }
}

type Playback = { take: number, time: number, weight: number, derivative: number }
export function sousaPlayer(data: SousaData, features: Float32Array, choices: Int32Array, times: Float32Array,
  tree: Int32Array, samples: Uint8Array) {
  const { rig, clips, rate } = data
  const stride = 24+rig.length*8
  if (choices.length !== data.rows || times.length !== data.rows || samples.byteLength !== data.frames*stride ||
      rig[0].name !== 'Root' || rig[1].name !== 'Hips' || data.weight.length !== 54) {
    throw Error('Invalid Sousa portable bank')
  }
  const find = sousaSearch(data,features,tree)
  const bytes = new DataView(samples.buffer,samples.byteOffset,samples.byteLength)
  const state = new Float32Array(7+3*rig.length)
  const orientations = new Float32Array(4*rig.length)
  const path = new Float32Array(12)
  const query = new Float32Array(data.weight.length)
  const rotations = rig.map(() => Quaternion.Identity())
  const points = rig.map(() => Vector3.Zero())
  const featureBones = ['LeftUpperLeg','LeftLowerLeg','LeftFoot','RightUpperLeg','RightLowerLeg','RightFoot']
    .map(name => rig.findIndex(joint => joint.name===name))
  const settings = { speed: 3, halfLife: .5, blend: .1, frequency: 2, rootMotion: .45 }
  const buffer: Playback[] = []
  let current: Playback
  let vx = 0, vz = 0, ax = 0, az = 0, yaw = 0, searchAge = 0
  let rootX = 0, rootZ = 0
  let lastInputX = 0, lastInputZ = 0
  let motionX = 0, motionZ = 0, turn = 0
  let started = false
  let selections = 0

  function spans(play: Playback) {
    const clip = clips[play.take]
    const time = Math.min(play.time*rate,clip.count-1)
    const a = Math.min(Math.floor(time),clip.count-1)
    return [(clip.first+a)*stride, (clip.first+Math.min(a+1,clip.count-1))*stride, time-a]
  }
  function position([a,b,t]: number[], offset: number) {
    return { x:blend(bytes.getFloat32(a+offset,true), bytes.getFloat32(b+offset,true), t),
      y:blend(bytes.getFloat32(a+offset+4,true), bytes.getFloat32(b+offset+4,true), t),
      z:blend(bytes.getFloat32(a+offset+8,true), bytes.getFloat32(b+offset+8,true), t) }
  }
  function rotation([a,b,t]: number[], offset: number) {
    if (offset===24 && data.rootYawF32) {
      const root = (p: number) => ({x:0,y:bytes.getFloat32(p+offset,true),z:0,w:bytes.getFloat32(p+offset+4,true)})
      return Quaternion.slerp(root(a),root(b),t)
    }
    const read = (p: number) => ({x:bytes.getInt16(p,true)/32767, y:bytes.getInt16(p+2,true)/32767,
      z:bytes.getInt16(p+4,true)/32767, w:bytes.getInt16(p+6,true)/32767})
    return Quaternion.slerp(read(a+offset),read(b+offset),t)
  }
  function readPose(restPose = false) {
    const active = [...buffer,current].map(play=>({ sample: spans(play), weight: play.weight }))
    for (let i=0; i<rig.length; i++) {
      const { parent, rest } = rig[i]
      let point = {x:rest[0],y:rest[1],z:rest[2]}
      const bind = {x:rest[3],y:rest[4],z:rest[5],w:rest[6]}
      let q = bind
      if (!restPose && i>0) for (const {sample,weight} of active) {
        if (weight<=0) continue
        const next = rotation(sample,24+8*i)
        const delta=Quaternion.multiply({x:-bind.x,y:-bind.y,z:-bind.z,w:bind.w},next)
        q = Quaternion.multiply(q,Quaternion.slerp(Quaternion.Identity(),delta,weight))
        if (i===1) {
          const p=position(sample,12)
          point.x+=(p.x-rest[0])*weight
          point.y+=(p.y-rest[1])*weight
          point.z+=(p.z-rest[2])*weight
        }
      }
      points[i] = parent<0 ? point : Vector3.add(points[parent],Vector3.rotate(point,rotations[parent]))
      rotations[i] = parent<0 ? q : Quaternion.multiply(rotations[parent],q)
    }
    const facing = {x:0,y:Math.sin(yaw/2),z:0,w:Math.cos(yaw/2)}
    for (let i=0; i<rig.length; i++) {
      const p = Vector3.rotate(points[i],facing)
      const q = Quaternion.multiply(facing,rotations[i])
      state.set([rootX+p.x,p.y,rootZ+p.z],7+3*i)
      orientations.set([q.x,q.y,q.z,q.w],4*i)
    }
  }

  function reset(heading=0) {
    vx=vz=ax=az=rootX=rootZ=selections=lastInputX=lastInputZ=motionX=motionZ=turn=0
    started=false
    searchAge=Infinity
    yaw=heading
    buffer.length=0
    const idle=clips.findIndex(clip=>clip.name==='Snake1')
    current={take:Math.max(idle,0),time:0,weight:1,derivative:0}
    state.set([0,0,yaw,0,0,current.take,0])
    path.fill(0)
    readPose(true)
  }

  return {
    state, orientations, path, settings, clips, joints:rig, reset,
    // The native CharacterBody velocity precedes root-motion synchronization.
    get controllerVelocity() { return [vx,vz] as const },
    get clipTime() { return Math.min(current.time,clips[current.take].duration) },
    get outgoing() { return buffer[0] },
    get incomingWeight() { return current.weight },
    // A streamed GLB can arrive after the native spring has already started.
    // Align the linear player's midpoint to the remaining native transfer of weight.
    remainingFade() {
      let weight=current.weight, speed=current.derivative, time=0
      while (weight<.5 && time<4*settings.blend) {
        const [next,velocity]=smooth(weight,speed,1,settings.blend,tick)
        if (next>=.5) return 2*(time+tick*(.5-weight)/(next-weight))
        weight=next; speed=velocity; time+=tick
      }
      return 2*time
    },
    step(inputX: number,inputZ: number) {
      // PlayerController writes the target after MMCharacter's physics update.
      const goalX=lastInputX*settings.speed, goalZ=lastInputZ*settings.speed
      lastInputX=inputX; lastInputZ=inputZ
      const previousX=vx, previousZ=vz
      ;[vx,ax]=smooth(vx,ax,goalX,settings.halfLife,tick)
      ;[vz,az]=smooth(vz,az,goalZ,settings.halfLife,tick)
      // Godot stores the node's time as float32 before adding the next delta.
      if (started) current.time=Math.fround(current.time)+tick
      if (searchAge>1/settings.frequency+1e-6) {
        searchAge=0
        let px=0,pz=0,ux=previousX,uz=previousZ,dx=ax,dz=az
        const c=Math.cos(yaw), s=Math.sin(yaw)
        for (let k=0; k<4; k++) {
          ;[ux,dx]=smooth(ux,dx,goalX,settings.halfLife,.5)
          ;[uz,dz]=smooth(uz,dz,goalZ,settings.halfLife,.5)
          px+=ux*.5; pz+=uz*.5
          const facing = ux*ux+uz*uz>1e-8 ? Math.atan2(ux,uz) : 0
          query.set([c*px-s*pz,s*px+c*pz,angle(facing-yaw)],3*k)
          if (k<3) path.set([px,pz],k*2)
        }
        for (const [k,i] of featureBones.entries()) {
          const {x,y,z}=points[i], q=rotations[i]
          // Godot obtains the query quaternion from a pose matrix. Its
          // trace/diagonal branches pick a sign independently of track keys.
          const component = Math.abs(q.w)>.5 ? q.w :
            Math.abs(q.x)>Math.abs(q.y) && Math.abs(q.x)>Math.abs(q.z) ? q.x :
            Math.abs(q.y)>Math.abs(q.z) ? q.y : q.z
          const sign = component<0 ? -1 : 1
          query.set([x,y,z,sign*q.x,sign*q.y,sign*q.z,sign*q.w],12+7*k)
        }
        // The demo's 0.2.1 feature schema skips near-zero deviations. Adding
        // an epsilon from a later plugin version changes which row wins.
        for (let i=0; i<query.length; i++) {
          const deviation=data.deviation[i]
          if (deviation>=1e-8) query[i]=(query[i]-data.mean[i])/deviation
        }
        const row=find(query)
        for (let k=0;k<3;k++) {
          const p=3*k, x=features[row*query.length+p]*data.deviation[p]+data.mean[p]
          const z=features[row*query.length+p+1]*data.deviation[p+1]+data.mean[p+1]
          path.set([c*x+s*z,-s*x+c*z],6+2*k)
        }
        const next=choices[row], time=times[row], distance=Math.abs(time-current.time)
        if (!started || next!==current.take || distance>=.05) {
          if (started) buffer.unshift(current)
          current={take:next,time,weight:0,derivative:current.derivative}
          started=true
          selections++
        }
      }
      searchAge+=tick
      ;[current.weight,current.derivative]=smooth(current.weight,current.derivative,1,settings.blend,tick)
      let fadingWeight=0
      for (const play of buffer) {
        ;[play.weight,play.derivative]=smooth(play.weight,play.derivative,0,settings.blend,tick)
        fadingWeight+=play.weight
      }
      if (fadingWeight>1e-8) {
        for (const play of buffer) play.weight*=(1-current.weight)/fadingWeight
      }
      // Godot consumes the previous AnimationTree result in the physics pass.
      yaw=angle(yaw+turn)
      const x=blend(vx,motionX/tick,settings.rootMotion)
      const z=blend(vz,motionZ/tick,settings.rootMotion)
      rootX+=x*tick; rootZ+=z*tick
      let localX=0,localZ=0,accumulatedYaw=0
      turn=0
      for (const play of [...buffer,current]) {
        if (play.weight <= .0001) continue
        const before=spans({...play,time:Math.max(0,play.time-tick)})
        const after=spans(play)
        const a=position(before,0), b=position(after,0)
        const rootYaw=yawOf(rotation(after,24))
        localX+=play.weight*(b.x-a.x)
        localZ+=play.weight*(b.z-a.z)
        accumulatedYaw+=play.weight*rootYaw
        turn+=play.weight*angle(rootYaw-yawOf(rotation(before,24)))
      }
      const c=Math.cos(yaw+turn-accumulatedYaw),s=Math.sin(yaw+turn-accumulatedYaw)
      motionX=c*localX+s*localZ
      motionZ=-s*localX+c*localZ
      for (let i=buffer.length-1;i>=0;i--) if (buffer[i].weight<=.0001) buffer.splice(i,1)
      state.set([rootX,rootZ,yaw,x,z,current.take,selections])
      readPose()
    },
  }
}
