import {composeGaspWorldPose, type GaspClipManifest} from './clip-library.ts'
import {createGaspClipTiming, type GaspClipTiming} from './clip-timing.ts'
import {createGaspMoverGroundDrive, type GaspMoverControl,type GaspMoverWalkControl} from './ground.ts'
import {createGaspMoverPlayback} from './playback.ts'
import type {GaspMoverChooserData} from './pose-chooser.ts'
import {createGaspMoverPoseRuntime} from './pose-runtime.ts'
import type {PoseBank} from './pose-selection.ts'
import type {GaspGroundPlayback} from './pose-state.ts'
import {trajectoryYaw} from './pose-history.ts'
import {sampleMoverTrajectory, type PoseTransform} from './pose-query.ts'
import {createGaspPlanarRootMotionStack,createGaspRootMotionTracks} from './root-motion.ts'
import {createGaspFlatFootPlacement,type GaspFootPlacementSettings} from './foot-placement.ts'
import {createGaspStrideWarp} from './stride-warp.ts'
import {createGaspOrientationWarp,gaspOrientationWarpVelocity} from './orientation-warp.ts'
import {createGaspAdditiveLeans,type GaspAdditiveLeanBank} from './additive-leans.ts'

export type GaspLiveManifest = {
  clips: GaspClipManifest
  timing: GaspClipTiming
  chooser: GaspMoverChooserData
  profiles: Readonly<Record<string,readonly number[]>>
  banks: PoseBank['index'][]
  footPlacement?: GaspFootPlacementSettings
  strideWarp?: boolean
  orientationWarp?: boolean
  additiveLeans?: GaspAdditiveLeanBank
}

const yawQuarterTurn = Math.PI / 2
const identity = [0,0,0,0,0,0,1] as const
const dynamicCurves = ['MoveData_Speed','Enable_Warping','MinDynamicPlayRate','MaxDynamicPlayRate'] as const
const gaitNames = ['WALK','RUN','SPRINT'] as const
const clamp=(value:number,min:number,max:number)=>Math.max(min,Math.min(max,value))

export function createGaspMoverLive(meta: Readonly<GaspLiveManifest>, clipBytes: Uint8Array, rootTracks:Uint8Array,
  banks: readonly PoseBank[], random:()=>number, walkControl:GaspMoverWalkControl='requested-gait') {
  const blendSpaces=new Set(meta.clips.blendSpaces.map(space=>space.path))
  const updatedBlendSlots=new Set<number>()
  const previousCurves:Record<string,number|undefined>={}
  const drive = createGaspMoverGroundDrive(walkControl)
  const poseSearch = createGaspMoverPoseRuntime(meta.chooser,banks,random)
  const animation = createGaspMoverPlayback(meta.clips,clipBytes,{maxActiveBlends:4,depthTimeMultiplier:1,
    overrideBefore:0,storeOverflow:true,profiles:meta.profiles})
  const timing = createGaspClipTiming(meta.clips,meta.timing)
  const rootMotion=createGaspPlanarRootMotionStack(createGaspRootMotionTracks(meta.clips,meta.timing,rootTracks))
  const feet=meta.footPlacement&&createGaspFlatFootPlacement(meta.clips.bones,meta.clips.parents,meta.footPlacement)
  const stride=meta.strideWarp&&createGaspStrideWarp(meta.clips.bones,meta.clips.parents)
  const orientationWarp=meta.orientationWarp&&createGaspOrientationWarp(meta.clips.bones,meta.clips.parents)
  const leans=meta.additiveLeans&&createGaspAdditiveLeans(meta.clips.parents,meta.additiveLeans)
  const joints = meta.clips.bones.map((name,index)=>({name,parent:meta.clips.parents[index]}))
  const boneIndex = new Map(joints.map(({name},index)=>[name,index]))
  const world = new Float32Array(joints.length*7)
  const mesh = new Float64Array(7)
  const state = new Float32Array(7 + joints.length*3)
  const orientations = new Float32Array(joints.length*4)
  const path = new Float32Array(12)
  let rootYaw = 0, active: GaspGroundPlayback|undefined
  let animationState = '', animationName = '', phase = 0, searches = 0
  let animationFrame=0,nonzeroX=0,nonzeroY=0

  function reset(yaw=0,cameraYaw=yaw,{animationBootFrames=0,clockBootFrames=0}={}) {
    drive.reset(0,0,yaw,cameraYaw,clockBootFrames)
    poseSearch.reset()
    updatedBlendSlots.clear()
    for (const name of dynamicCurves) previousCurves[name]=undefined
    animation.reset()
    rootYaw=yaw-yawQuarterTurn
    rootMotion.reset(0,0,rootYaw)
    feet?.reset()
    if(stride)stride.reset()
    if(orientationWarp)orientationWarp.reset()
    if(leans)leans.reset()
    active=undefined
    animationState=animationName=''
    phase=searches=0
    animationFrame=nonzeroX=nonzeroY=0
    state.fill(0)
    state[2]=yaw
    orientations.fill(0)
    for (let i=3;i<orientations.length;i+=4) orientations[i]=1
    path.fill(0)
    if(animationBootFrames>0) {
      const idle={forward:0,right:0,walk:false,sprint:false,cameraYaw}
      for (let i=0;i<animationBootFrames;i++) step(idle,Math.fround(1/60))
      drive.reset(0,0,yaw,cameraYaw,clockBootFrames)
    }
  }

  function getBone(name:string):PoseTransform {
    const index=boneIndex.get(name)
    if(index===undefined)return identity
    const i=index*7,data=animation.componentPose
    return [data[i],data[i+1],data[i+2],data[i+3],data[i+4],data[i+5],data[i+6]]
  }

  function step(input: Readonly<GaspMoverControl>, dt:number) {
    const moved=drive.step(input,dt)
    if(feet)mesh[2]=feet.updateGround(Boolean(moved.vx||moved.vz),dt)
    if(Math.hypot(moved.vx,moved.vz)>.05){
      nonzeroX=moved.vz*100
      nonzeroY=moved.vx*100
    }
    animationFrame++
    if (active && animation.layers[0]) {
      const current=animation.layers[0]
      const notify=timing.activeNotifies(current.asset,current.phase)
      const eligible=notify.filter(event=>event.condition==='ALWAYS' ||
        event.condition==='GAIT_NOT_EQUAL' && event.gait!==undefined && event.gait!==gaitNames[drive.command.gait])
      active.reselect=eligible.some(event=>event.destination==='RE_TRANSITION')
      active.preferLoop=eligible.some(event=>event.destination==='TRANSITION_TO_LOOP')
    }
    const decision=poseSearch.step(drive,{dt,offsetRootYaw:rootYaw,playing:active})
    const warpVelocity=orientationWarp?(()=>{
      const a=sampleMoverTrajectory(poseSearch.trajectory,.1),b=sampleMoverTrajectory(poseSearch.trajectory,.2)
      return gaspOrientationWarpVelocity(nonzeroX,nonzeroY,(b[0]-a[0])*10,(b[1]-a[1])*10,decision.features.currentAngularSpeed)
    })():undefined
    animationState=decision.state??''
    if (decision.selection) {
      animation.play(decision.selection)
      const current=animation.layers[0]
      active={loop:current.loop,phaseSeconds:current.phase,durationSeconds:current.clipSeconds,reselect:false,
        preferLoop:false,turnInPlaceSteering:0,tags:decision.selection.settings.tags}
      searches++
    }
    animation.updateRates(({asset,phase,slot})=>{
      // UE evaluates the PlayRate pin before the sample graph binds its player
      // on that slot's first update. The Blueprint then reads instance curves,
      // just as it does when the active asset is a BlendSpace.
      const readInstanceCurves=!updatedBlendSlots.has(slot)||blendSpaces.has(asset)
      updatedBlendSlots.add(slot)
      const has=(name:string)=>readInstanceCurves ? previousCurves[name]!==undefined : timing.hasCurve(asset,name)
      if(!has('MoveData_Speed')||!has('Enable_Warping'))return 1
      const curve=(name:string,fallback:number)=>readInstanceCurves ? previousCurves[name]??fallback :
        timing.hasCurve(asset,name)?timing.curve(asset,phase,name):fallback
      const authoredSpeed=curve('MoveData_Speed',0)
      const warp=curve('Enable_Warping',0)
      const {speedCm,circlingTime,currentAngularSpeed}=decision.features
      const speedRate=clamp(speedCm/clamp(authoredSpeed,.1,999),curve('MinDynamicPlayRate',1),curve('MaxDynamicPlayRate',1.25))
      const circling=clamp(circlingTime*2,0,1)
      const turnBoost=.2*clamp((Math.abs(currentAngularSpeed)-100)/300,0,1)
      return (1+(speedRate-1)*warp)*(1+turnBoost*circling)
    })
    rootMotion.begin(animation.layers)
    animation.advanceTime(dt)
    if (animation.layers.length) {
      const current=animation.layers[0]
      if (active) {
        active.phaseSeconds=current.phase
        active.turnInPlaceSteering=timing.curve(current.asset,current.phase,'Enable_TurnInPlaceSteering')
      }
      const meshYaw=moved.yaw-yawQuarterTurn
      mesh[0]=moved.z*100
      mesh[1]=moved.x*100
      mesh[5]=Math.sin(meshYaw/2)
      mesh[6]=Math.cos(meshYaw/2)
      const root=rootMotion.step(animation.layers,{componentX:mesh[0],componentY:mesh[1],
        componentYaw:meshYaw,dt,moving:decision.features.moving&&Boolean(drive.command.moveX||drive.command.moveZ),
        facingAt:seconds=>trajectoryYaw(sampleMoverTrajectory(poseSearch.trajectory,seconds))},
      stride||orientationWarp ? (layer,motion,phaseBefore)=>{
        const alpha=blendSpaces.has(layer.asset)?previousCurves.Enable_Warping??0:
          timing.curve(layer.asset,phaseBefore,'Enable_Warping')
        const sampled=animation.sampleLayer(layer)
        const player=animation.layers.find(item=>item===layer)!
        if(stride)stride.apply(layer,sampled,motion,{dt,alpha,speedCm:decision.features.speedCm,slot:player.slot})
        if(orientationWarp&&warpVelocity){
          orientationWarp.apply(layer,sampled,motion,{frame:animationFrame,dt,alpha,rootYaw,
            velocityX:warpVelocity.velocityX,velocityY:warpVelocity.velocityY,slot:player.slot,active:player===current})
          orientationWarp.resetSampleRoot(sampled)
        }
      } : undefined)
      animation.compose()
      const curve=(name:string)=>timing.blendedCurve(animation.layers,name)
      for (const name of dynamicCurves) {
        previousCurves[name]=animation.layers.some(layer=>timing.hasCurve(layer.asset,name))?curve(name):undefined
      }
      if(leans)leans.apply(animation.localPose,{velocityX:moved.vz*100,velocityY:moved.vx*100,
        moving:decision.features.moving,disableCurve:curve('Disable_AdditiveLeans'),dt})
      animation.localPose[0]=root.offsetX
      animation.localPose[1]=root.offsetY
      animation.localPose[5]=Math.sin(root.offsetYaw/2)
      animation.localPose[6]=Math.cos(root.offsetYaw/2)
      composeGaspWorldPose(animation.localPose,meta.clips.parents,mesh,world)
      if(feet) {
        feet.apply(animation.localPose,world,curve,dt,meshYaw)
        composeGaspWorldPose(animation.localPose,meta.clips.parents,mesh,world)
      }
      animation.composeComponent()
      poseSearch.recordPose({bone:getBone,curve},dt)
      rootYaw=root.yaw
      animationName=current.asset.slice(current.asset.lastIndexOf('.')+1)
      phase=current.phase
    }
    state[0]=moved.x
    state[1]=moved.z
    state[2]=moved.yaw
    state[3]=moved.vx
    state[4]=moved.vz
    state[5]=animation.layers.length
    state[6]=searches
    for (let i=0;i<joints.length;i++) {
      const a=i*7,p=7+i*3,q=i*4
      state[p]=world[a+1]*.01
      state[p+1]=world[a+2]*.01
      state[p+2]=world[a]*.01
      orientations[q]=world[a+4]
      orientations[q+1]=world[a+5]
      orientations[q+2]=world[a+3]
      orientations[q+3]=world[a+6] || (animation.layers.length?0:1)
    }
    const future=poseSearch.trajectory
    const start=future.length-15
    for (let i=0;i<path.length/2;i++) {
      const sample=future[start+i*2]
      path[i*2]=sample[1]*.01-moved.x
      path[i*2+1]=sample[0]*.01-moved.z
    }
    return decision
  }

  return {reset,step,state,orientations,path,joints,componentPose:animation.componentPose,
    predictStepDisplacement:drive.predictStepDisplacement,
    sampleCurve:(name:string)=>timing.blendedCurve(animation.layers,name),
    get layers(){return animation.layers},get footSignals(){return feet?.signals()},
    get orientationSignals(){return orientationWarp&&animation.layers.map(layer=>
      ({asset:layer.asset,slot:layer.slot,...orientationWarp.signal(layer,animationFrame)}))},
    get currentState(){return animationState},get clip(){return animationName},get phase(){return phase}}
}
