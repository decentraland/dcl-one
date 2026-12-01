import {add,inverse,mul,normal,rotate,type Quat,type Vec} from '../itsashn-math.ts'

export type GaspOrientationWarpMotion = {x:number,y:number,z:number,yaw:number,hasMotion:boolean}

export type GaspOrientationWarpInput = {
  frame:number
  dt:number
  alpha:number
  rootYaw:number
  velocityX:number
  velocityY:number
  active?:boolean
  slot?:number
}

const radians=Math.PI/180
const minimumMotionSpeed=10
const directionFlipThreshold=135*radians
const maxOrientationCorrection=Math.PI
const maxCompensatedChange=45*radians
const interpolationSpeed=5
const counterInterpolationSpeed=45
const bodyShare=Math.fround(.6)
const spineBones=['spine_01','spine_02','spine_03','spine_04','spine_05','neck_01','neck_02','head']
const ikBones=['ik_foot_l','ik_foot_r']
const clamp=(value:number,min:number,max:number)=>Math.max(min,Math.min(max,value))
const wrap=(angle:number)=>Math.atan2(Math.sin(angle),Math.cos(angle))
const yawRotation=(angle:number):Quat=>[0,0,Math.sin(angle/2),Math.cos(angle/2)]
const position=(pose:Float32Array,index:number):Vec=>[pose[index*7],pose[index*7+1],pose[index*7+2]]
const rotation=(pose:Float32Array,index:number):Quat=>[pose[index*7+3],pose[index*7+4],pose[index*7+5],pose[index*7+6]]
const interpolate=(source:number,target:number,dt:number,speed:number)=>
  Math.abs(target-source)<.0001 ? target : source+(target-source)*clamp(dt*speed,0,1)

/** World XY velocity supplied by the Mover Blueprint's Get_StrafeWarpDirection. */
export function gaspOrientationWarpVelocity(lastX:number,lastY:number,nearX:number,nearY:number,
  angularVelocityDegrees:number) {
  const blend=clamp((Math.abs(angularVelocityDegrees)-20)/80,0,1)
  return {velocityX:lastX+(nearX-lastX)*blend,velocityY:lastY+(nearY-lastY)*blend}
}

type PlayerOrientation = {
  frame:number
  angle:number
  counter:{remaining:number}
  direction:number|undefined
  motionYaw:number
  velocityX:number
  velocityY:number
}

/** Graph-driven horizontal orientation for the stock GASP 5.8 Mover Blend Stack sample. */
export function createGaspOrientationWarp(bones:readonly string[],parents:readonly number[]) {
  const spine=spineBones.map(name=>bones.indexOf(name)).sort((a,b)=>a-b)
  const feet=ikBones.map(name=>bones.indexOf(name))
  const ikRoot=bones.indexOf('ik_foot_root')
  const directChildren=parents.flatMap((parent,index)=>parent===0?[index]:[])
  if(bones[0]!=='root'||bones.length!==parents.length||ikRoot<0||
      [...spine,...feet].some(index=>index<0)||feet.some(index=>parents[index]!==ikRoot)) {
    throw new Error('Unsupported GASP orientation warp hierarchy')
  }
  const axes:Array<Quat|undefined>=new Array(bones.length)
  let players=new WeakMap<object,PlayerOrientation>()
  const counters=new Map<number,PlayerOrientation['counter']>()

  function reset() {
    players=new WeakMap()
    counters.clear()
  }

  function warpPose(pose:Float32Array,angle:number) {
    const bodyAngle=angle*bodyShare
    const ikAngle=angle*(1-bodyShare)
    if(Math.abs(bodyAngle)>.0001) pose.set(normal(mul(yawRotation(bodyAngle),rotation(pose,0))),3)
    axes.fill(undefined)

    function componentRotation(index:number):Quat {
      return axes[index]??=(parents[index]<0 ? rotation(pose,index) :
        mul(componentRotation(parents[index]),rotation(pose,index)))
    }

    function rotateComponent(index:number,delta:Quat) {
      const desired=normal(mul(delta,componentRotation(index)))
      const parent=componentRotation(parents[index])
      pose.set(normal(mul(inverse(parent),desired)),index*7+3)
      axes[index]=desired
    }

    const spineCounter=yawRotation(-bodyAngle/spine.length)
    for(const index of spine) rotateComponent(index,spineCounter)
    rotateComponent(ikRoot,yawRotation(ikAngle))
    const footCounter=yawRotation(-ikAngle)
    for(const index of feet) rotateComponent(index,footCounter)
  }

  function apply(player:object,pose:Float32Array,motion:GaspOrientationWarpMotion,
    input:Readonly<GaspOrientationWarpInput>) {
    let state=players.get(player)
    if(!state) {
      const {slot}=input
      const counter=(slot===undefined ? undefined : counters.get(slot))??{remaining:0}
      if(slot!==undefined) counters.set(slot,counter)
      state={frame:-Infinity,angle:0,counter,direction:undefined,motionYaw:0,velocityX:0,velocityY:0}
      players.set(player,state)
    }
    // The Blueprint direction pin is updated in the active sample context. The
    // outgoing sample still evaluates against a new root basis and curve alpha.
    if(input.active!==false) {
      state.velocityX=input.velocityX
      state.velocityY=input.velocityY
    }
    const alpha=clamp(input.alpha,0,1)
    if(alpha<=1e-5) return 0
    const first=state.frame!==input.frame-1
    state.frame=input.frame
    if(first) {
      state.angle=0
      state.direction=undefined
    }
    if(!motion.hasMotion) return state.angle

    const previousMotionYaw=state.motionYaw
    state.motionYaw=motion.yaw
    let target=0
    if(Math.hypot(motion.x,motion.y)>=minimumMotionSpeed*input.dt) {
      const previousDirection=state.direction
      const moving=Math.hypot(state.velocityX,state.velocityY)>1e-4
      const locomotion=moving ? Math.atan2(state.velocityY,state.velocityX)-input.rootYaw : Math.PI/2
      let direction=Math.atan2(motion.y,motion.x)
      target=wrap(locomotion-direction)
      if(Math.abs(target)>directionFlipThreshold) {
        direction=wrap(direction+Math.PI)
        target=wrap(target+Math.PI)
      }
      state.direction=direction
      if(previousDirection!==undefined) {
        const change=wrap(previousDirection-previousMotionYaw-direction)
        if(Math.abs(change)<maxCompensatedChange) {
          state.counter.remaining+=change
          const correction=interpolate(0,state.counter.remaining,input.dt,counterInterpolationSpeed)
          state.angle=wrap(state.angle+correction)
          state.counter.remaining-=correction
        }
      }
      const cos=Math.cos(target),sin=Math.sin(target)
      const x=motion.x*cos-motion.y*sin
      motion.y=motion.x*sin+motion.y*cos
      motion.x=x
      motion.z=0
    }

    const smoothed=first ? target : interpolate(state.angle,target,input.dt,interpolationSpeed)
    state.angle=clamp(smoothed,-maxOrientationCorrection,maxOrientationCorrection)*alpha
    if(Math.abs(state.angle)>1e-8) warpPose(pose,state.angle)
    return state.angle
  }

  function resetSampleRoot(pose:Float32Array) {
    const p=position(pose,0),q=rotation(pose,0)
    if(p.every(value=>value===0)&&q[0]===0&&q[1]===0&&q[2]===0&&Math.abs(q[3])===1) return
    for(const child of directChildren) {
      pose.set(add(p,rotate(q,position(pose,child))),child*7)
      pose.set(normal(mul(q,rotation(pose,child))),child*7+3)
    }
    pose.set([0,0,0,0,0,0,1])
  }

  function signal(player:object,frame:number) {
    const state=players.get(player)
    if(!state||state.frame!==frame) return undefined
    return {angle:state.angle,velocityX:state.velocityX,velocityY:state.velocityY}
  }

  return {reset,apply,resetSampleRoot,signal}
}
