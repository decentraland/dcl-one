/** Flat-ground port of the Voxell Bevy demo's default BruteForceKNN mode. */
import { Quaternion as Q, Vector3 as V } from '@dcl/sdk/math'
import type { Quaternion, Vector3 } from '@dcl/sdk/math'

type Joint = { name: string, offset: number[], parent_index: number | null,
  pose_refs: {pose_index: number, data_type: string}[] }
type Data = {
  hipBindXZ: [number, number]
  joints: Joint[]
  trajectory_data: {points: { matrix: number[] }[], offsets: number[], config: { interval_time: number }}
  pose_data: { poses: number[][], offsets: number[], loopables: boolean[], interval_time: number }
  animation_file: string[]
}
type Take = { clip: number, time: number, age: number, anchor: Vector3, anchorYaw: number,
  bindPoint: Vector3, bindRotation: Quaternion }
type Root = { point: Vector3, turn: number, pelvis: Quaternion }
const dt = 1/60
const last = (a: number[], i: number) => a[i+1]
const lerp = (a: number,b: number,t: number) => a+(b-a)*t
const fwd = {x:0,y:0,z:1}
const vec = ([x,y,z]:number[]): Vector3 => ({x,y,z})
const invert = (q: Quaternion): Quaternion => ({x:-q.x,y:-q.y,z:-q.z,w:q.w})
const yawQuat = (y: number): Quaternion => ({x:0,y:Math.sin(y*.5),z:0,w:Math.cos(y*.5)})
const wrapped = (x: number) => Math.atan2(Math.sin(x),Math.cos(x))

function yaw(q: Quaternion) {
  const f = V.rotate(fwd,q)
  return Math.atan2(f.x,f.z)
}
function euler(x: number,y: number,z: number) {
  const h = Math.PI/360
  return Q.multiply(Q.multiply({x:Math.sin(x*h),y:0,z:0,w:Math.cos(x*h)},yawQuat(y*Math.PI/180)),
    {x:0,y:0,z:Math.sin(z*h),w:Math.cos(z*h)})
}
function angle(a: Quaternion,b: Quaternion) {
  return 2*Math.acos(Math.min(1,Math.abs(a.x*b.x+a.y*b.y+a.z*b.z+a.w*b.w)))
}

export function voxellPlayer(data: Data) {
  const settings = { walk: 2, run: 2.5, response: 10, blend: .3333, threshold: .3, predictionThreshold: .15, preset: 0 }
  const directions = [[0,1],[1,0],[0,-1],[-1,0]]
  let presetFrame = 0
  const jn = data.joints.length
  const state = new Float32Array(7+jn*3), orientations = new Float32Array(jn*4), path = new Float32Array(20)
  const candidates: Float32Array[] = []
  let candidateOrigin = V.Zero()
  let posePreview: {points: Vector3[], selected: boolean}[] | undefined
  const hipBind = { x: data.hipBindXZ[0], y: 0, z: data.hipBindXZ[1] }
  const source = data.pose_data
  const database = data.trajectory_data
  const step = database.config.interval_time
  const joints = data.joints.map(joint=>({name:joint.name, parent:joint.parent_index ?? -1, offset:vec(joint.offset)}))
  const channels = data.joints.map(joint=>['PositionX','PositionY','PositionZ','RotationX','RotationY','RotationZ']
    .map(name=>joint.pose_refs.find(channel=>channel.data_type===name)?.pose_index ?? -1))
  const localPositions = joints.map(joint=>joint.offset)
  const localRotations = joints.map(()=>Q.Identity())
  const worldPositions = joints.map(()=>V.Zero())
  const worldRotations = joints.map(()=>Q.Identity())
  const all = database.offsets.slice(0,-1).flatMap((start,clip)=>
    Array.from({length:Math.max(0,last(database.offsets,clip)-start-6)},(_,offset)=>({clip,offset,points:segments(start+offset,1,7)})))
  const history: Vector3[] = []
  const takes: [Take?,Take?] = []
  let target = 0, blend = 0, switches = 0
  let clipTime = 0
  let position = V.Zero(), velocity = V.Zero(), facing = 0, direction = V.Zero(), pace = 0

  function segments(first: number, center: number, count: number) {
    const pivot = database.points[first+center].matrix
    const values = []
    for (let i=1;i<count;i++) {
      const a = database.points[first+i-1].matrix, b = database.points[first+i].matrix
      const x=b[12]-a[12],y=b[13]-a[13],z=b[14]-a[14]
      values.push(.01*(x*pivot[0]+y*pivot[1]+z*pivot[2]),.01*(x*pivot[8]+y*pivot[9]+z*pivot[10]))
    }
    return values
  }

  function sample(take: Take,bone: number,channelsOffset: number) {
    const first = source.offsets[take.clip], end = last(source.offsets,take.clip)-1
    const frame = Math.min((end-first)-.0001/source.interval_time,take.time/source.interval_time)
    const lo = Math.max(0,Math.floor(frame))
    const a = source.poses[first+lo], b = source.poses[first+lo+1]
    const indices = channels[bone]
    return indices.slice(channelsOffset,channelsOffset+3).map(index=>index<0 ? 0 : lerp(a[index],b[index],frame-lo))
  }

  function captureRoot(take: Take): Root {
    const local = vec(sample(take,0,0))
    const rot = euler(...sample(take,0,3) as [number,number,number])
    const inverse = invert(take.bindRotation)
    const offset = V.rotate(V.rotate(V.subtract(local,take.bindPoint),inverse),yawQuat(take.anchorYaw))
    return {
      point:{x:take.anchor.x+offset.x*.01,y:local.y*.01,z:take.anchor.z+offset.z*.01},
      turn:wrapped(take.anchorYaw+yaw(Q.multiply(inverse,rot))),
      pelvis:Q.multiply(yawQuat(-yaw(rot)),rot),
    }
  }

  function rebase(take: Take) {
    take.anchor = position
    take.anchorYaw = facing
    take.bindPoint = vec(sample(take,0,0))
    take.bindRotation = euler(...sample(take,0,3) as [number,number,number])
  }

  function distance(a:number[],b:number[],offset=0) {
    let cost = 0
    for (let i=0;i<b.length;i+=2) cost += Math.hypot(a[offset+i]-b[i],a[offset+i+1]-b[i+1])
    return cost/(b.length/2)
  }

  function previewPose(clip: number, offset: number, slot: number) {
    const frame = source.poses[source.offsets[clip]+offset]
    const points: Vector3[] = [], rotations: Quaternion[] = []
    for (const [i,joint] of joints.entries()) {
      const [px,py,pz,rx,ry,rz] = channels[i]
      const local = V.scale({x:frame[px] ?? joint.offset.x,y:frame[py] ?? joint.offset.y,
        z:frame[pz] ?? joint.offset.z},.01)
      const rotation = euler(frame[rx] ?? 0,frame[ry] ?? 0,frame[rz] ?? 0)
      if (joint.parent < 0) {
        const turn = yawQuat(facing)
        points.push(V.rotate({ ...local, x: local.x+slot },turn))
        rotations.push(Q.multiply(turn,rotation))
      } else {
        points.push(V.add(points[joint.parent],V.rotate(local,rotations[joint.parent])))
        rotations.push(Q.multiply(rotations[joint.parent],rotation))
      }
    }
    return points
  }

  function matching(query: number[], drawCandidates: boolean, drawPoses: boolean) {
    const take = takes[target]
    if (take && take.age < 5*step-settings.blend) return
    if (take) {
      const first = database.offsets[take.clip], count=last(database.offsets,take.clip)-first
      let offset = Math.floor(take.time/step)
      if (count-offset<6 && source.loopables[take.clip]) offset = 0
      if (count-offset>=6 && distance(query,segments(first+offset,0,6),2) <= settings.predictionThreshold) return
    }
    const nearest: {clip:number,offset:number,cost:number,points:number[]}[] = []
    for (const entry of all) {
      const cost = distance(query,entry.points)
      if (cost>settings.threshold || (nearest.length===5 && cost>=nearest[4].cost)) continue
      nearest.push({...entry,cost})
      nearest.sort((a,b)=>a.cost-b.cost)
      if (nearest.length>5) nearest.pop()
    }
    let best = Infinity
    let frame: typeof nearest[number] | undefined
    for (const candidate of nearest) {
      // Upstream pose refinement indexes the pose chunk by the trajectory offset.
      const match = source.poses[source.offsets[candidate.clip]+candidate.offset]
      let cost = 0
      for (let bone=0;bone<jn;bone++) {
        const values = channels[bone].map(index=>index<0?0:match[index])
        const q = euler(values[3],values[4],values[5])
        const p = vec(values)
        cost += V.distance(localPositions[bone],p)+angle(localRotations[bone],q)
      }
      cost = cost*.01/jn+candidate.cost
      if (cost<best) { best=cost; frame=candidate }
    }
    candidates.length = 0
    posePreview = undefined
    if (!frame) return
    candidateOrigin = position
    if (drawPoses) posePreview = nearest.map((entry,i)=>({
      points:previewPose(entry.clip,entry.offset,i), selected:entry === frame,
    }))
    if (drawCandidates) {
      const rotation = yawQuat(facing)
      for (const candidate of nearest) {
        if (candidate === frame) continue
        const plot = new Float32Array(10)
        let point = V.Zero()
        for (let i = 0; i < 5; i++) {
          const x = candidate.points[(i+1)*2], z = candidate.points[(i+1)*2+1]
          point = V.add(point, V.rotate({x, y:0, z}, rotation))
          plot[i*2] = point.x
          plot[i*2+1] = point.z
        }
        candidates.push(plot)
      }
    }
    target=1-target
    const next: Take = {clip:frame.clip,time:frame.offset*step,age:0,anchor:position,anchorYaw:facing,
      bindPoint:V.Zero(),bindRotation:Q.Identity()}
    rebase(next)
    takes[target]=next
    switches++
  }

  function reset(angle=0) {
    velocity = position = direction = V.Zero()
    pace = blend = target = switches = 0
    clipTime = 0
    facing = angle
    presetFrame = 0
    takes.length = history.length = 0
    for (let i=0;i<jn;i++) {
      localPositions[i]=joints[i].offset
      localRotations[i]=Q.Identity()
    }
    state.fill(0); orientations.fill(0); path.fill(0); candidates.length = 0
    posePreview = undefined
  }
  reset()
  return { state, orientations, path, candidates, settings, get clipTime() { return clipTime }, get posePreview() { return posePreview },
    get candidateOffset() { return V.subtract(candidateOrigin,position) }, joints, reset, clips:data.animation_file,
    step(x:number,z:number,run:boolean,drawCandidates=false,drawPoses=false) {
      const former = position
      const damping = (x||z) ? .9 : .6
      if (settings.preset) {
        presetFrame = (presetFrame+1)%480
        ;[x,z] = directions[Math.floor(presetFrame/120)]
      }
      direction=V.lerp(direction,{x,y:0,z},Math.min(1,settings.response*dt))
      pace=lerp(pace,run?settings.run:settings.walk,settings.response*dt)
      // The upstream recorder inserts the current root before querying its history.
      const past = history.length + 1 - step/dt
      const recent = (i: number) => i === history.length ? position : history[Math.max(0,i)] ?? position
      const points = [V.lerp(recent(Math.floor(past)),recent(Math.ceil(past)),past-Math.floor(past)),position]
      let projected=position, movement=velocity
      for (let i=0;i<5;i++) {
        movement=V.add(movement,V.scale(direction,pace))
        const magnitude=V.length(movement)
        if (magnitude>pace) movement=V.scale(movement,pace/magnitude)
        projected=V.add(projected,V.scale(movement,step))
        movement=V.scale(movement,damping)
        points.push(projected)
        path[2*i]=projected.x-position.x;path[2*i+1]=projected.z-position.z
      }
      const query:number[]=[]
      const local = yawQuat(-facing)
      for (let i=1;i<points.length;i++) {
        const delta=V.rotate(V.subtract(points[i],points[i-1]),local)
        query.push(delta.x,delta.z)
      }
      matching(query,drawCandidates,drawPoses)
      const current=takes[target]
      if (!current) return
      const a=takes[0]??current,b=takes[1]??current
      const rootA=captureRoot(a),rootB=captureRoot(b)
      const root=V.lerp(rootA.point,rootB.point,blend)
      facing=wrapped(rootA.turn+wrapped(rootB.turn-rootA.turn)*blend)
      position={x:root.x,y:0,z:root.z}
      velocity=V.scale(V.subtract(position,former),1/dt)
      history.push(former)
      if (history.length>40) history.shift()
      const prior = worldRotations[0]
      // The source writes only hips Y. Pose refinement reads the skinned
      // model's bind XZ in centimetres, which differs from the BVH offset.
      localPositions[0]={x:hipBind.x*100,y:root.y*100,z:hipBind.z*100}
      localRotations[0]=Q.slerp(rootA.pelvis,rootB.pelvis,blend)
      worldPositions[0]=V.add(root,V.rotate(hipBind,yawQuat(facing)))
      worldRotations[0]=Q.multiply(yawQuat(facing),localRotations[0])
      if (!Number.isFinite(worldRotations[0].w)) worldRotations[0]=prior
      for (let i=1;i<jn;i++) {
        const mix=(o:number)=>{
          if (blend===0) return sample(a,i,o)
          if (blend===1) return sample(b,i,o)
          const second=sample(b,i,o)
          return sample(a,i,o).map((v,k)=>lerp(v,second[k],blend))
        }
        localPositions[i]=V.add(joints[i].offset,vec(mix(0)))
        localRotations[i]=euler(...mix(3) as [number,number,number])
        const parent=joints[i].parent
        worldPositions[i]=V.add(worldPositions[parent],V.rotate(V.scale(localPositions[i],.01),worldRotations[parent]))
        worldRotations[i]=Q.multiply(worldRotations[parent],localRotations[i])
      }
      const offset = Math.floor(current.time/step)
      const start=database.offsets[current.clip]
      const end=last(database.offsets,current.clip)-1
      const matched=segments(Math.min(start+offset,end-5),0,6)
      let match=V.Zero()
      for (let i=0;i<5;i++) {
        match=V.add(match,V.rotate({x:matched[2*i],y:0,z:matched[2*i+1]},yawQuat(facing)))
        path[10+2*i]=match.x;path[11+2*i]=match.z
      }
      state.set([position.x,position.z,facing,velocity.x,velocity.z,current.clip,switches])
      clipTime = current.time
      for (let i=0;i<jn;i++) {
        const p=worldPositions[i],q=worldRotations[i]
        state.set([p.x,p.y,p.z],7+i*3)
        orientations.set([q.x,q.y,q.z,q.w],4*i)
      }
      const duration=(last(source.offsets,current.clip)-source.offsets[current.clip]-1)*source.interval_time
      if (source.loopables[current.clip] && current.time>=duration) {
        current.time%=duration
        rebase(current)
      }
      for (const take of takes) if (take) { take.age+=dt; take.time+=dt }
      blend=Math.min(1,Math.max(0,blend+(target?1:-1)*dt/settings.blend))
    },
  }
}
