import { gaspPoseBlend } from './gasp-pose.ts'

type Kind = 'idle' | 'start' | 'loop' | 'turn' | 'stop' | 'gait' | 'arc' | 'jump' | 'land'
type Segment = {id: string, kind: Kind, from: number, to: number, angle: number, first: number, count: number,
  direction?: number, air?: number[], entryVelocity?: [number, number]}
export type GaspData = {version: number, rate: number, movement?: 'Mover' | 'CMC', poseEncoding?: 'i16',
  bones: string[], parents: number[], feet: number[], names: string[], segments: Segment[],
  airLimits?: [gait: number, direction: number, speed: number][]}

const DT = 1/60
const TAU = 2*Math.PI
const wrap = (x: number) => x - TAU*Math.round(x/TAU)
const weight = (t: number) => { const x = Math.min(1,Math.max(0,t)); return x*x*(3-2*x) }

export function gaspPlayer(data: GaspData, binary: Uint8Array) {
  if (data.version !== 1 || data.rate !== 60 || !data.segments.length) throw Error('Invalid GASP motion bank')
  const n = data.bones.length
  const channels = 7*n, stride = 5+channels
  const bytes = binary.byteOffset%4 === 0 ? binary : binary.slice()
  const packed = data.poseEncoding==='i16'
  const frameCount = bytes.byteLength/(packed ? 20+2*channels : 4*stride)
  if (!Number.isInteger(frameCount) || data.segments.some(segment => segment.count<1 ||
      segment.first<0 || segment.first+segment.count>frameCount)) throw Error('Truncated GASP motion bank')
  const scalars = new Float32Array(bytes.buffer,bytes.byteOffset,frameCount*(packed ? 5 : stride))
  const transforms = packed ? new Int16Array(bytes.buffer,bytes.byteOffset+frameCount*20,frameCount*channels) : undefined
  const scalar = (frame:number,channel:number) => scalars[frame*(packed ? 5 : stride)+channel]
  const coordinate = (frame:number,channel:number) => transforms ? transforms[frame*channels+channel]*.0001 : scalars[frame*stride+5+channel]
  const rotation = (frame:number,channel:number) => transforms ? transforms[frame*channels+channel]/32767 : scalars[frame*stride+5+channel]
  const settings = {speedScale:1, response:1, blend:.12, turnThreshold:50, steering:11.8, facing:1}
  const cmc = data.movement==='CMC'
  const speedByGait = cmc ? [2,5,7] : [1.65,3.75,5.85]
  const state = new Float32Array(7+3*n)
  const orientations = new Float32Array(4*n)
  const pose = new Float32Array(7*n)
  const poseBlend = gaspPoseBlend(data.parents)
  const path = new Float32Array(12)
  const joints = data.bones.map(name => ({name}))
  const segmentGroups = new Map<Kind, number[]>()
  for (const [index,row] of data.segments.entries()) {
    const group = segmentGroups.get(row.kind) ?? []
    group.push(index)
    segmentGroups.set(row.kind,group)
  }
  let index = segmentGroups.get('idle')![0], cursor = 0, transition = 1000, changed = 0
  let x = 0, z = 0, vx = 0, vz = 0, heading = 0, anchor = 0, trim = 0
  let enteringX = 0, enteringZ = 0, enteringYaw = 0
  let curveTarget = 0, curveFirst = 0, curveVelocity = 0, curveFacing = 0, curveRate = 0
  let target = 0, goal = 0, gait = -1, clip = -1, phase = 0, displayTime = 0
  let controlDirection = 0
  let visibleTake = -1, fadeAge = 1000, arcDirection = 0, arcInput = 0, arcClock = -1
  let jumpHeld = false, jumpTake = -1, jumpTick = 0, jumpHeading = 0, vy = -1.5
  let airX = 0, airZ = 0, airSpeed = 0

  function locate(segment: Segment, at: number) {
    return segment.first+Math.max(0,Math.min(segment.count-1,at))
  }

  function pick(kind: Kind, from: number, to: number, basis: number, command: number) {
    let best = Infinity, choice = index, at = 0
    const sine = Math.sin(basis), cosine = Math.cos(basis)
    for (const id of segmentGroups.get(kind) ?? []) {
      const segment = data.segments[id]
      const angle = Math.abs(wrap(command-basis-segment.angle))
      const relative = cmc && segment.direction!==undefined ? wrap(controlDirection-segment.direction) : 0
      const penalty = (segment.from!==from ? 4 : 0)+(segment.to!==to ? 9 : 0)+1.5*angle*angle
        +(kind==='jump' ? 4 : 1)*relative*relative
      const limit = kind==='loop' ? segment.count : 1
      for (let f=0;f<limit;f++) {
        const start = locate(segment,f)
        let score = penalty
        for (const foot of data.feet) {
          const i = 7*foot
          const fx = cosine*pose[i]-sine*pose[i+2]
          const fz = sine*pose[i]+cosine*pose[i+2]
          score += (fx-coordinate(start,i))**2+1.5*(pose[i+1]-coordinate(start,i+1))**2+(fz-coordinate(start,i+2))**2
        }
        if (score<best) {best=score; choice=id; at=f}
      }
    }
    return {choice,at}
  }

  function enter(kind: Kind, from: number, to: number, basis: number, command: number, keepCurve = false,
                 selection?: ReturnType<typeof pick>) {
    if (!keepCurve) curveTarget=curveFirst=curveVelocity=curveFacing=curveRate=0
    const {choice,at} = selection ?? pick(kind,from,to,basis+curveFacing,command)
    if (choice===index && cursor===0) return
    transition = 0
    index = choice
    cursor = at
    anchor = basis
    trim = kind==='start' || kind==='turn' || kind==='gait' ? wrap(command-basis-data.segments[index].angle) : 0
    const segment = data.segments[index]
    const init = locate(segment,at)
    const [nativeX,nativeZ] = segment.entryVelocity ?? [scalar(init,0),scalar(init,1)]
    const sine = Math.sin(anchor+curveVelocity), cosine = Math.cos(anchor+curveVelocity)
    enteringX = vx-settings.speedScale*(cosine*nativeX+sine*nativeZ)
    enteringZ = vz-settings.speedScale*(cosine*nativeZ-sine*nativeX)
    enteringYaw = wrap(heading-anchor-curveFacing-scalar(init,2))
  }

  function sample(inputX = 0, inputZ = 0, cameraHeading = heading) {
    const segment = data.segments[index]
    const loop = segment.kind==='loop' || segment.kind==='idle'
    const lower = Math.floor(cursor), u = cursor-lower
    const a = locate(segment,lower), b = locate(segment,loop ? (lower+1)%segment.count : lower+1)
    const read = (i: number) => scalar(a,i)+u*(scalar(b,i)-scalar(a,i))
    const delta = settings.facing*trim*weight(transition/30)
    const motionAngle = anchor+delta+curveVelocity
    const smoothing = Math.exp(-transition/7)
    const speedGain = settings.speedScale*(cmc ? 1 : 1-Math.min(.12,.0065*Math.abs(curveRate)))
    const vx0 = read(0)*speedGain, vz0 = read(1)*speedGain
    const velocitySine = Math.sin(motionAngle), velocityCosine = Math.cos(motionAngle)
    vx = velocityCosine*vx0+velocitySine*vz0+smoothing*enteringX
    vz = velocityCosine*vz0-velocitySine*vx0+smoothing*enteringZ
    heading = wrap(anchor+delta+curveFacing+scalar(a,2)+u*wrap(scalar(b,2)-scalar(a,2))+smoothing*enteringYaw)
    const jump = jumpTake<0 ? undefined : data.segments[jumpTake]
    const airborne = jump?.air?.[jumpTick]
    vy = airborne ?? -1.5
    if (airborne!==undefined) {
      if (cmc || jumpTick>0) {
        const acceleration = cmc ? 2 : 2.5
        airX+=inputX*acceleration*DT
        airZ+=inputZ*acceleration*DT
        const stockLimit = data.airLimits?.find(([level,direction])=>level===gait &&
          Math.abs(wrap(controlDirection-direction))<.01)?.[2] ?? speedByGait[Math.max(gait,0)]
        const cap = cmc ? Math.max(airSpeed,stockLimit*settings.speedScale)
          : airSpeed>.1 ? airSpeed : 2.5*settings.speedScale
        const speed = Math.hypot(airX,airZ)
        if (speed>cap && speed>0) {airX*=cap/speed;airZ*=cap/speed}
      }
      vx=airX;vz=airZ;heading=jumpHeading
    }
    // CMC keeps the capsule facing the camera heading, including while strafing.
    if (cmc) heading=wrap(cameraHeading)
    const arcTake = arcClock<0 ? undefined : segmentGroups.get('arc')?.find(i=>Math.sign(data.segments[i].angle)===arcDirection)
    const source = jump ?? (arcTake === undefined ? segment : data.segments[arcTake])
    const local = jump ? jumpTick : arcTake === undefined ? cursor : arcClock
    const selected = jump ? jumpTake : arcTake ?? index
    if (selected!==visibleTake) {
      if (visibleTake>=0) {poseBlend.capture(pose); fadeAge=0}
      visibleTake=selected
      changed++
    }
    const sampleTick = Math.floor(local), f = local-sampleTick
    const p0 = locate(source,sampleTick), p1 = locate(source,!jump && arcTake===undefined && loop ? (sampleTick+1)%source.count : sampleTick+1)
    const blendPose = (i: number) => coordinate(p0,i)+f*(coordinate(p1,i)-coordinate(p0,i))
    clip = scalar(p0,3)
    phase = scalar(p0,4)
    displayTime = Math.min(local,source.count-1)/60
    const fade = weight(fadeAge++/Math.max(1,settings.blend*60))
    const poseHeading = cmc ? heading-scalar(p0,2)-f*wrap(scalar(p1,2)-scalar(p0,2))
      : jump ? jumpHeading : arcTake===undefined ? anchor+delta+curveFacing : heading
    const half = poseHeading/2
    const s = Math.sin(half), c = Math.cos(half), sine = 2*s*c, cosine = 1-2*s*s
    for (let i=0; i<n; i++) {
      const p = i*7
      const px = blendPose(p), py = blendPose(p+1), pz = blendPose(p+2)
      pose[p] = cosine*px+sine*pz
      pose[p+1] = py
      pose[p+2] = cosine*pz-sine*px
      const ax=rotation(p0,p+3), ay=rotation(p0,p+4), az=rotation(p0,p+5), aw=rotation(p0,p+6)
      const bx=rotation(p1,p+3), by=rotation(p1,p+4), bz=rotation(p1,p+5), bw=rotation(p1,p+6)
      const flip = ax*bx+ay*by+az*bz+aw*bw<0 ? -1 : 1
      const qx = (1-f)*ax+f*flip*bx, qy = (1-f)*ay+f*flip*by
      const qz = (1-f)*az+f*flip*bz, qw = (1-f)*aw+f*flip*bw
      const rx = c*qx+s*qz, ry = c*qy+s*qw, rz = c*qz-s*qx, rw = c*qw-s*qy
      const length = Math.hypot(rx,ry,rz,rw) || 1
      pose[p+3] = rx/length; pose[p+4] = ry/length
      pose[p+5] = rz/length; pose[p+6] = rw/length
    }
    poseBlend.apply(pose,fade)
    for (let i=0; i<n; i++) {
      const p=i*7, to=i*3+7, q=i*4
      orientations[q]=pose[p+3]; orientations[q+1]=pose[p+4]
      orientations[q+2]=pose[p+5]; orientations[q+3]=pose[p+6]
      state[to] = x+pose[p]
      state[to+1] = pose[p+1]
      state[to+2] = z+pose[p+2]
    }
  }

  function publish() {
    state[0]=x; state[1]=z; state[2]=heading; state[3]=vx; state[4]=vz
    state[5]=visibleTake; state[6]=changed
    for (let i=0;i<3;i++) {
      const seconds = (i+1)*.2, speed = gait<0 ? 0 : speedByGait[gait]*settings.speedScale
      path[2*i] = Math.sin(target)*speed*seconds
      path[2*i+1] = Math.cos(target)*speed*seconds
      path[2*i+6] = vx*seconds
      path[2*i+7] = vz*seconds
    }
  }

  function reset(facing = 0) {
    x=z=vx=vz=enteringX=enteringZ=enteringYaw=cursor=trim=changed=0
    curveTarget=curveFirst=curveVelocity=curveFacing=curveRate=0
    arcClock=visibleTake=-1;arcInput=arcDirection=0;fadeAge=1000
    jumpHeld=false;jumpTake=-1;jumpTick=jumpHeading=airX=airZ=airSpeed=0;vy=-1.5
    heading=anchor=target=goal=facing
    controlDirection = 0
    gait=-1; index=segmentGroups.get('idle')![0]; transition=1000
    sample(); publish()
  }

  function step(inputX: number, inputZ: number, walk = false, sprint = false, jump = false, canJump = true, cameraHeading = 0) {
    const nextGait = Math.hypot(inputX,inputZ)<.05 ? -1 : sprint ? 2 : walk ? 0 : 1
    if (nextGait>=0) {
      target=Math.atan2(inputX,inputZ)
      controlDirection=wrap(target-cameraHeading)
    }
    const directionChange = wrap(target-goal)
    const pivot = Math.abs(directionChange)>settings.turnThreshold*Math.PI/180
    const airTicks = jumpTake<0 ? 0 : data.segments[jumpTake].air?.length ?? 0
    const landed = jumpTake>=0 && jumpTick===airTicks
    if (jump && !jumpHeld && canJump && jumpTick>=airTicks && segmentGroups.has('jump')) {
      jumpTake=pick('jump',nextGait,nextGait,heading,heading).choice
      jumpTick=0;jumpHeading=heading;airX=vx;airZ=vz;airSpeed=Math.hypot(vx,vz)
    }
    jumpHeld=jump
    if (jumpTake>=0 && jumpTick<(data.segments[jumpTake].air?.length ?? 0)) {
      gait=nextGait
      sample(inputX,inputZ,cameraHeading);jumpTick++
      move()
      return
    }
    if (landed) {
      const launchGait = data.segments[jumpTake].from
      const basis = Math.hypot(vx,vz)>.1 ? Math.atan2(vx,vz) : heading
      const needsTurn = nextGait>=0 && Math.abs(wrap(target-basis))>settings.turnThreshold*Math.PI/180
      const landingGoal = nextGait<0 ? jumpHeading : target
      const match = pick('land',launchGait,nextGait,jumpHeading,landingGoal)
      const landing = data.segments[match.choice]
      if (landing.kind==='land' && landing.to===nextGait &&
          Math.abs(wrap(landingGoal-jumpHeading-landing.angle))<Math.PI/6) {
        enter('land',launchGait,nextGait,jumpHeading,landingGoal,false,match)
        jumpTake=-1
      } else {
        const kind = nextGait<0 ? Math.hypot(vx,vz)<.1 ? 'idle' : 'stop' : needsTurn ? 'turn' : 'loop'
        enter(kind,gait,nextGait,basis,target)
        if (needsTurn) jumpTake=-1
      }
      goal=target
    } else if (nextGait!==gait) {
      const kind = nextGait<0 ? 'stop' : gait<0 ? 'start' : pivot ? 'turn' : 'gait'
      const basis = gait<0 ? heading : Math.hypot(vx,vz)>.1 ? Math.atan2(vx,vz) : heading
      enter(kind,gait,nextGait,basis,target)
      goal=target
      arcClock=-1;arcInput=0
    } else if (gait>=0 && pivot) {
      const basis = Math.hypot(vx,vz)>.15 ? Math.atan2(vx,vz) : heading
      enter('turn',gait,gait,basis,target)
      goal=target
      arcClock=-1;arcInput=0
    } else if (gait>=0) {
      curveTarget+=directionChange
      goal=target
      if (gait===1 && Math.abs(directionChange)>=.02 && Math.abs(directionChange)<=.20) {
        const sign = Math.sign(directionChange)
        if (arcDirection!==sign) arcClock=-1
        arcDirection=sign;arcInput=0
        if (arcClock===-1) arcClock=0
      } else if (arcClock>=0 && ++arcInput>12 && Math.abs(curveTarget)<.3) arcClock=-1
    }
    gait=nextGait
    // The Mover camera-circle capture separates the input, velocity and facing responses.
    const response = settings.steering*DT
    curveFirst=cmc ? curveTarget : curveFirst+(curveTarget-curveFirst)*(1-Math.exp(-response))
    const last = curveVelocity
    curveVelocity+=(curveFirst-curveVelocity)*(1-Math.exp(-response*(cmc ? .563 : .425)))
    curveFacing=cmc ? curveTarget : curveFacing+(curveVelocity-curveFacing)*(1-Math.exp(-response*.57))
    curveRate=(curveVelocity-last)/DT
    let segment=data.segments[index]
    if (segment.kind!=='idle' && segment.kind!=='loop' && cursor>=segment.count) {
      const keepCurve = gait>=0 && Math.abs(curveTarget)>1e-5
      enter(gait<0 ? 'idle' : 'loop',gait,gait,gait<0 ? heading : keepCurve ? anchor : target,target,keepCurve)
      segment=data.segments[index]
    }
    sample(inputX,inputZ,cameraHeading)
    if (jumpTake>=0 && ++jumpTick>=data.segments[jumpTake].count) jumpTake=-1
    if (arcClock>=0) {
      const arc = data.segments[visibleTake]
      arcClock = arc.kind==='arc' && arcClock+1<arc.count ? arcClock+1 : -1
    }
    transition++
    cursor+=settings.response
    if (segment.kind==='loop' || segment.kind==='idle') cursor%=segment.count
    move()
  }

  function move() {
    x+=vx*DT; z+=vz*DT
    for (let i=0;i<n;i++) { state[i*3+7]=x+pose[i*7]; state[i*3+9]=z+pose[i*7+2] }
    publish()
  }

  reset()
  return {state,orientations,path,joints,settings,reset,step,
    get verticalSpeed() {return vy},
    get time() {return displayTime},
    get clip() {return data.names[clip] ?? ''}, get phase() {return phase},
    get segment() {return data.segments[visibleTake]}}
}
