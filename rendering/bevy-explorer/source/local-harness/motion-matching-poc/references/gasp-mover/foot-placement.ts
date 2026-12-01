import {add,cross,dot,inverse,length,mul,normal,rotate,scale,sub,unit,type Quat,type Vec} from '../itsashn-math.ts'
import {createGaspPlanarFootPin,type GaspFootPinSettings} from './foot-pin.ts'
import {gaspInvExp} from './offset-root.ts'
import {mixGaspLocalJoint} from './blend.ts'

export type GaspFootPlacementSettings = GaspFootPinSettings & {
  useIKTargets:boolean
  maxLegExtension:number
  minToeHeightCm?:number
  pelvisSmoothingSeconds?:number
  legLengthsCm?:readonly [number,number]
}

type Leg = {thigh:number,calf:number,foot:number,ball:number,ik:number}
// Stock Mover's mesh origin on its level floor before and after the first
// walking floor adjustment. These are offsets from the collision surface.
export const gaspSpawnMeshHeightCm = 2
const gaspWalkingMeshHeightCm = .275
const rootDampingStrength = Math.fround(2 / Math.fround(.15))
const rootDampingFadeSeconds = Math.fround(.05)
const clamp=(value:number,min:number,max:number)=>Math.max(min,Math.min(max,value))
const zRotation=(yaw:number):Quat=>[0,0,Math.sin(yaw/2),Math.cos(yaw/2)]
const p=(pose:Float32Array,index:number):Vec=>[pose[index*7],pose[index*7+1],pose[index*7+2]]
const q=(pose:Float32Array,index:number):Quat=>[pose[index*7+3],pose[index*7+4],pose[index*7+5],pose[index*7+6]]

function rotationBetween(a:Vec,b:Vec):Quat {
  const u=unit(a),v=unit(b),cosine=dot(u,v)
  let axis=cross(u,v)
  if(cosine<-.999999) {
    axis=unit(cross(u,Math.abs(u[1])<.9?[0,1,0]:[1,0,0]))
    return [axis[0],axis[1],axis[2],0]
  }
  return normal([axis[0],axis[1],axis[2],1+cosine])
}

function toeYaw(orientation:Quat) {
  const side=rotate(orientation,[0,0,1])
  return Math.atan2(side[1],side[0])
}

/** Basic IK aligns each leg bone to the solved ray and the pole plane. */
export function gaspAlignLegBone(source:Quat,primary:Vec,plane:Vec,right:boolean):Quat {
  const primaryAxis:Vec=[right?1:-1,0,0]
  const secondaryAxis:Vec=[0,right?-1:1,0]
  const aim=normal(mul(rotationBetween(rotate(source,primaryAxis),primary),source))
  const secondary=unit(cross(primary,plane))
  return normal(mul(rotationBetween(rotate(aim,secondaryAxis),secondary),aim))
}

type PelvisLeg = {hip:Vec,ankleGoal:Vec,animatedToe:Vec,targetToe:Vec,maximumReach:number}

/** Native flat-ground pelvis target in a common frame with both ankle controls. */
export function gaspPelvisTarget(pelvis:Vec,animatedPelvis:Vec,legs:ReadonlyArray<Readonly<PelvisLeg>>,rootOffset=0):Vec {
  const left=sub(legs[0].targetToe,legs[0].animatedToe)
  const right=sub(legs[1].targetToe,legs[1].animatedToe)
  let delta=add(sub(animatedPelvis,pelvis),[(left[0]+right[0])/2,(left[1]+right[1])/2,Math.max(left[2],right[2])-rootOffset])
  for(const {hip,ankleGoal,maximumReach} of legs) {
    const fromAnkle=sub(add(hip,delta),ankleGoal)
    fromAnkle[2]+=rootOffset
    const distance=length(fromAnkle)
    if(distance>maximumReach)delta=add(delta,scale(fromAnkle,maximumReach/distance-1))
  }
  return add(pelvis,delta)
}

export function gaspDampPelvis(previous:Vec,target:Vec,dt:number,time:number):Vec {
  const alpha=time>.0001?1-gaspInvExp(Math.fround(dt/Math.fround(time))):1
  return add(previous,scale(sub(target,previous),alpha))
}

/** Foot placement on a level, static playfield, without slope raycasts. */
export function createGaspFlatFootPlacement(bones:readonly string[],parents:readonly number[],settings:Readonly<GaspFootPlacementSettings>,
  writeSolvedPositions=false) {
  const pelvis=bones.indexOf('pelvis')
  let pelvisOffset:Vec=[0,0,0]
  let meshHeight=gaspSpawnMeshHeightCm, supportHeight=0, rootHeight=meshHeight, rootVelocity=0
  let rootDampingWeight=1, rootOffset=0
  const legs=['l','r'].map(side=>{
    const leg:Leg={
      thigh:bones.indexOf('thigh_'+side),calf:bones.indexOf('calf_'+side),
      foot:bones.indexOf('foot_'+side),ball:bones.indexOf('ball_'+side),ik:bones.indexOf('ik_foot_'+side),
    }
    if(Object.values(leg).some(index=>index<0)||parents[leg.calf]!==leg.thigh||
        parents[leg.foot]!==leg.calf||parents[leg.ball]!==leg.foot) throw new Error('Unsupported GASP leg hierarchy')
    return {leg,pin:createGaspPlanarFootPin(settings),curve:'contact_'+side,side,
      animatedToe:[0,0,0] as Vec,targetToe:[0,0,0] as Vec,contact:0,
      hip:[0,0,0] as Vec,ankleGoal:[0,0,0] as Vec,maximumReach:0,ankleRotation:[0,0,0,1] as Quat}
  })
  if(pelvis<0||parents[pelvis]<0)throw new Error('Unsupported GASP pelvis hierarchy')
  const placementBones=[0,pelvis,...legs.flatMap(({leg})=>[leg.thigh,leg.calf,leg.foot])]
  let airBlendPose:Float32Array|undefined

  function reset(height = gaspSpawnMeshHeightCm) {
    for (const {pin} of legs) pin.reset()
    pelvisOffset=[0,0,0]
    meshHeight=rootHeight=height
    rootVelocity=rootOffset=0
    rootDampingWeight=1
  }

  function updateGround(moving:boolean,dt:number,airHeight?:number,surfaceHeight=0) {
    if(moving)meshHeight=gaspWalkingMeshHeightCm
    supportHeight=surfaceHeight
    // RigVM's Critical Spring Damp smooths the root's world height as the
    // movement component settles. The foot targets keep the undamped height.
    const target=airHeight??(supportHeight+meshHeight)
    const delta=Math.fround(dt), offset=rootHeight-target
    if(airHeight!==undefined)rootDampingWeight=Math.fround(rootDampingWeight*gaspInvExp(Math.fround(delta/rootDampingFadeSeconds)))
    if(rootDampingWeight<=.01) {
      rootHeight=target
      rootVelocity=rootOffset=0
      return meshHeight
    }
    const rate=rootVelocity+offset*rootDampingStrength
    const decay=gaspInvExp(Math.fround(rootDampingStrength*delta))
    rootHeight=target+decay*(offset+rate*delta)
    rootVelocity=decay*(rootVelocity-rate*rootDampingStrength*delta)
    rootOffset=(rootHeight-target)*rootDampingWeight
    return meshHeight
  }

  function solve(local:Float32Array,world:Float32Array,curve:(name:string)=>number,dt:number,meshYaw:number,
    grounded:boolean) {
    for(const [index,sample] of legs.entries()) {
      const {leg,pin,curve:contactName}=sample
      const oldFoot=p(world,leg.foot), oldToe=p(world,leg.ball), oldFootRotation=q(world,leg.foot)
      const footToToe=rotate(inverse(oldFootRotation),sub(oldToe,oldFoot))
      const ikFoot=settings.useIKTargets?p(world,leg.ik):oldFoot
      const ikRotation=settings.useIKTargets?q(world,leg.ik):oldFootRotation
      const animatedToe=add(ikFoot,rotate(ikRotation,footToToe))
      const animatedToeRotation=mul(ikRotation,mul(inverse(oldFootRotation),q(world,leg.ball)))
      const animatedYaw=toeYaw(animatedToeRotation)
      const contact=curve(contactName)
      const target=pin.step({x:animatedToe[0],y:animatedToe[1],z:animatedToe[2],yaw:animatedYaw},contact,grounded,dt)
      const targetToe:Vec=[target.x,target.y,grounded
        ? Math.max(supportHeight+(settings.minToeHeightCm??-Infinity),target.z-meshHeight) : target.z]
      sample.animatedToe=animatedToe
      sample.targetToe=targetToe
      sample.contact=contact
      sample.ankleRotation=normal(mul(zRotation(target.yaw-animatedYaw),ikRotation))
      sample.ankleGoal=sub(targetToe,rotate(sample.ankleRotation,footToToe))
      sample.hip=p(world,leg.thigh)
      const calf=p(world,leg.calf)
      const legLength=settings.legLengthsCm?.[index]??(length(sub(calf,sample.hip))+length(sub(oldFoot,calf)))
      sample.maximumReach=Math.max(length(sub(oldFoot,sample.hip)),legLength*settings.maxLegExtension)
    }
    local[2]+=rootOffset
    let worldPelvisOffset:Vec=[0,0,0]
    if(settings.pelvisSmoothingSeconds!==undefined){
      const animated=p(world,pelvis)
      const target=gaspPelvisTarget(animated,animated,legs,grounded ? rootOffset : 0)
      // The control rig stores the damping state in mesh component space.
      const meshRotation=zRotation(meshYaw)
      const targetOffset=rotate(inverse(meshRotation),sub(target,animated))
      pelvisOffset=gaspDampPelvis(pelvisOffset,targetOffset,dt,settings.pelvisSmoothingSeconds)
      worldPelvisOffset=rotate(meshRotation,pelvisOffset)
      local.set(add(p(local,pelvis),rotate(inverse(q(world,parents[pelvis])),worldPelvisOffset)),pelvis*7)
    }
    if(grounded)worldPelvisOffset[2]+=rootOffset
    for(const {leg,ankleGoal,ankleRotation,targetToe,maximumReach,side} of legs){
      solveLeg(local,world,parents,leg,ankleGoal,ankleRotation,targetToe,maximumReach,worldPelvisOffset,side==='r',writeSolvedPositions)
    }
  }

  function apply(local:Float32Array,world:Float32Array,curve:(name:string)=>number,dt:number,meshYaw:number,
    walkingWeight=1, grounded=true) {
    if(walkingWeight>=1 && grounded) {
      solve(local,world,curve,dt,meshYaw,true)
      return
    }
    if(walkingWeight>0) {
      airBlendPose??=new Float32Array(local.length)
      airBlendPose.set(local)
      solve(airBlendPose,world,curve,dt,meshYaw,grounded)
    }
    for (const {leg} of legs) solveBasicAirLeg(local,world,parents,leg)
    if(walkingWeight>0) {
      for (const index of placementBones) mixGaspLocalJoint(local,airBlendPose!,index*7,walkingWeight)
    }
  }

  function signals() {
    return legs.map(({side,animatedToe,targetToe,contact,pin})=>({side,animatedToe,targetToe,contact,
      locked:pin.locked,weight:pin.weight}))
  }

  return {reset,updateGround,apply,signals}
}

function solveBasicAirLeg(local:Float32Array,world:Float32Array,parents:readonly number[],leg:Leg) {
  const hip=p(world,leg.thigh), knee=p(world,leg.calf), foot=p(world,leg.foot)
  const sourceUpper=sub(knee,hip), sourceLower=sub(foot,knee)
  const current=sub(foot,hip), target=sub(p(world,leg.ik),hip)
  const a=length(sourceUpper), b=length(sourceLower), distance=length(target)
  if(a<1e-5||b<1e-5||distance<1e-5||length(current)<1e-5)return
  const axis=scale(target,1/distance)
  const orientation=rotationBetween(current,target)
  const upper=rotate(orientation,sourceUpper), lower=rotate(orientation,sourceLower)
  const reach=clamp(distance,Math.abs(a-b)+1e-5,a+b)
  const along=(a*a-b*b+reach*reach)/(2*reach)
  const bendHeight=Math.sqrt(Math.max(0,a*a-along*along))
  const bend=unit(sub(upper,scale(axis,dot(upper,axis))))
  const solvedUpper=add(scale(axis,along),scale(bend,bendHeight))
  const solvedLower=sub(scale(axis,reach),solvedUpper)
  const thigh=normal(mul(rotationBetween(upper,solvedUpper),mul(orientation,q(world,leg.thigh))))
  const calf=normal(mul(rotationBetween(lower,solvedLower),mul(orientation,q(world,leg.calf))))
  local.set(normal(mul(inverse(q(world,parents[leg.thigh])),thigh)),leg.thigh*7+3)
  local.set(normal(mul(inverse(thigh),calf)),leg.calf*7+3)
  local.set(normal(mul(inverse(calf),q(world,leg.ik))),leg.foot*7+3)
}

function solveLeg(local:Float32Array,world:Float32Array,parents:readonly number[],leg:Leg,
  desired:Vec,ankleRotation:Quat,targetToe:Vec,maximumReach:number,pelvisOffset:Vec,right:boolean,writeSolvedPositions:boolean) {
  const hip=add(p(world,leg.thigh),pelvisOffset), knee=add(p(world,leg.calf),pelvisOffset), foot=add(p(world,leg.foot),pelvisOffset)
  const upper=sub(knee,hip), lower=sub(foot,knee)
  const a=length(upper), b=length(lower)
  const ray=sub(desired,hip), range=length(ray)
  if (a<1e-5 || b<1e-5 || range<1e-5) return
  const axis=scale(ray,1/range)
  const reach=clamp(range,Math.abs(a-b)+1e-5,Math.min(a+b-1e-5,maximumReach))
  const ankle=add(hip,scale(axis,reach))
  const along=(a*a-b*b+reach*reach)/(2*reach)
  const bendHeight=Math.sqrt(Math.max(0,a*a-along*along))
  const calfSide=rotate(q(world,leg.calf),[0,0,1])
  let pole=cross(axis,calfSide)
  if(length(pole)<1e-5)pole=sub(upper,scale(axis,dot(upper,axis)))
  if (length(pole)<1e-5) return
  const bent=add(add(hip,scale(axis,along)),scale(unit(pole),bendHeight))
  const plane=unit(cross(pole,axis))
  const thighRotation=gaspAlignLegBone(q(world,leg.thigh),unit(sub(bent,hip)),plane,right)
  const calfRotation=gaspAlignLegBone(q(world,leg.calf),unit(sub(ankle,bent)),plane,right)
  if(range>reach+1e-4){
    const toeDirection=sub(targetToe,ankle)
    const uncorrected=sub(targetToe,desired)
    if(length(toeDirection)>1e-4&&length(uncorrected)>1e-4){
      ankleRotation=normal(mul(rotationBetween(uncorrected,toeDirection),ankleRotation))
    }
  }
  const pelvisRotation=q(world,parents[leg.thigh])
  if(writeSolvedPositions) {
    local.set(rotate(inverse(thighRotation),sub(bent,hip)),leg.calf*7)
    local.set(rotate(inverse(calfRotation),sub(ankle,bent)),leg.foot*7)
  }
  local.set(normal(mul(inverse(pelvisRotation),thighRotation)),leg.thigh*7+3)
  local.set(normal(mul(inverse(thighRotation),calfRotation)),leg.calf*7+3)
  local.set(normal(mul(inverse(calfRotation),ankleRotation)),leg.foot*7+3)
}
