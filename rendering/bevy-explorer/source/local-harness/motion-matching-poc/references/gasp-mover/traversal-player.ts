import {mixGaspLocalJoint} from './blend.ts'
import {composeGaspWorldPose,createGaspClipLibrary,type GaspClipManifest} from './clip-library.ts'
import type {GaspRootMotionTiming} from './root-motion.ts'
import {createGaspTraversalMotion,type GaspTraversalCapsule,type GaspTraversalMontage} from './traversal-motion.ts'

export type GaspTraversalBlendOut = {
  seconds:number
  condition:'force'|'movement-input'|'falling'
}

type MontageNotify = GaspTraversalMontage['notifies'][number] & {blendOut?:GaspTraversalBlendOut}

export type GaspTraversalPlayback = GaspTraversalMontage & {
  blend_in:number
  blend_out:number
  blend_out_trigger:number
  auto_blend_out:boolean
  notifies:readonly MontageNotify[]
}

export type GaspTraversalStart = {
  capsule:Readonly<GaspTraversalCapsule>
  targets:Readonly<Record<string,Readonly<GaspTraversalCapsule>>>
  phase:number
  playRate?:number
  visualOffsetCm:number
}

type BlendOutGate = {
  movementInput:boolean
  falling:boolean
}

export type GaspTraversalSupport = {
  surfaceZCm:number
  capsuleHalfHeightCm:number
}

const identity=[0,0,0,0,0,0,1] as const
const float=Math.fround
const noInput:Readonly<BlendOutGate>={movementInput:false,falling:false}
const notifyName='BP_NotifyState_TraversalBlendOut_C'
const wrap=(angle:number)=>Math.atan2(Math.sin(angle),Math.cos(angle))

function hermite(elapsed:number,seconds:number) {
  if(seconds<=0||elapsed>=seconds)return 1
  const t=float(elapsed/seconds)
  return float(float(t*t)*float(3-float(2*t)))
}

/** Plays one selected stock montage. Capsules and source poses use Unreal centimetres. */
export function createGaspTraversalPlayer(
  clips:Readonly<GaspClipManifest>,clipBytes:Uint8Array,timings:Readonly<Record<string,GaspRootMotionTiming>>,
  rootBytes:Uint8Array,metadata:Readonly<GaspTraversalPlayback>,exactNotifySettings?:Readonly<GaspTraversalBlendOut>,
) {
  const motion=createGaspTraversalMotion(clips,clipBytes,timings,rootBytes,metadata)
  const library=createGaspClipLibrary(clips,clipBytes)
  const segment=metadata.slots[0].segments[0]
  const stops=metadata.notifies.filter(notify=>notify.name===notifyName).map(notify=>{
    const settings=notify.blendOut??exactNotifySettings
    if(!settings||!(settings.seconds>=0&&Number.isFinite(settings.seconds)))
      throw new Error('Missing authored GASP traversal blend-out settings for '+metadata.montage)
    if(!['force','movement-input','falling'].includes(settings.condition))
      throw new Error('Unsupported GASP traversal blend-out condition')
    return {start:float(notify.start),end:float(notify.start+notify.duration),...settings}
  })
  const capsule={x:0,y:0,z:0,yaw:0}
  const velocity={...capsule}
  const trial={...capsule}
  const sampled=new Float32Array(clips.bones.length*7)
  const localPose=new Float32Array(sampled.length)
  const componentPose=new Float32Array(sampled.length)
  const worldPose=new Float32Array(sampled.length)
  const ecsLocalPose=new Float32Array(sampled.length)
  const mesh=new Float64Array(identity)
  const poseViews={localPose,componentPose,worldPose,ecsLocalPose}
  let targets:Readonly<Record<string,Readonly<GaspTraversalCapsule>>>={}
  let visualOffsetCm=0, rate=1
  let moverPhase=0,renderPhase=0,fadeInElapsed=0,weight=0
  let fadeOutSeconds:number|undefined,fadeOutElapsed=0,fadeOutWeight=0
  let movementActive=false,visualActive=false

  function start(options:Readonly<GaspTraversalStart>) {
    const playRate=options.playRate??1
    if(!Number.isFinite(options.phase)||options.phase<0||options.phase>=metadata.duration||
        !(playRate>0&&Number.isFinite(playRate))||!Number.isFinite(options.visualOffsetCm))
      throw new RangeError('Invalid GASP traversal start')
    Object.assign(capsule,options.capsule)
    velocity.x=velocity.y=velocity.z=velocity.yaw=0
    targets=Object.fromEntries(Object.entries(options.targets).map(([name,target])=>[name,{...target}]))
    visualOffsetCm=options.visualOffsetCm
    rate=float(playRate*metadata.rate)
    renderPhase=moverPhase=float(options.phase)
    fadeInElapsed=fadeOutElapsed=fadeOutWeight=0
    fadeOutSeconds=undefined
    weight=metadata.blend_in<=0?1:0
    movementActive=visualActive=true
  }

  /** Feed the actual integer Mover step after the initial render-only activation tick. */
  function advanceMover(stepMilliseconds:number,renderDt:number,support?:Readonly<GaspTraversalSupport>) {
    if(!Number.isInteger(stepMilliseconds)||stepMilliseconds<0||!Number.isFinite(renderDt)||renderDt<0)
      throw new RangeError('Invalid GASP traversal Mover step')
    if(!movementActive||stepMilliseconds===0)return
    const solverDt=float(stepMilliseconds*float(.001))
    const next=Math.min(metadata.duration,moverPhase+solverDt*rate)
    motion.step(capsule,targets,moverPhase,next,renderDt*rate,visualOffsetCm,trial)
    if(support) {
      const floor=support.surfaceZCm+support.capsuleHalfHeightCm
      if(trial.z<floor&&capsule.z>=floor) {
        const dz=trial.z-capsule.z
        const distance=Math.hypot(trial.x-capsule.x,trial.y-capsule.y,dz)
        const hit=(floor-capsule.z)/dz
        // The native capsule sweep pulls the hit back, then slides the remaining horizontal motion.
        const pullback=Math.max(.1/distance,Math.min(.1,1/distance))+.001
        trial.z=capsule.z+dz*Math.max(0,hit-pullback)
      }
    }
    velocity.x=(trial.x-capsule.x)/solverDt
    velocity.y=(trial.y-capsule.y)/solverDt
    velocity.z=(trial.z-capsule.z)/solverDt
    velocity.yaw=wrap(trial.yaw-capsule.yaw)/solverDt
    Object.assign(capsule,trial)
    moverPhase=next
  }

  function beginFadeOut(seconds:number) {
    fadeOutSeconds=float(seconds)
    fadeOutWeight=weight
    movementActive=false
    if(fadeOutSeconds<=0) {
      weight=0
      visualActive=false
    }
  }

  /** Carries the montage tail after the notify releases movement back to the caller. */
  function advanceVisual(dt:number,gate:Readonly<BlendOutGate>=noInput) {
    if(!Number.isFinite(dt)||dt<0)throw new RangeError('Invalid GASP traversal render step')
    if(!visualActive||dt===0)return
    dt=float(dt)
    if(fadeOutSeconds===undefined) {
      fadeInElapsed=float(fadeInElapsed+dt)
      weight=hermite(fadeInElapsed,metadata.blend_in)
    } else {
      fadeOutElapsed=float(fadeOutElapsed+dt)
      weight=float(fadeOutWeight*float(1-hermite(fadeOutElapsed,fadeOutSeconds)))
      if(weight<=0) {
        visualActive=false
        return
      }
    }
    const from=renderPhase
    renderPhase=Math.min(metadata.duration,float(renderPhase+float(dt*rate)))
    if(fadeOutSeconds!==undefined)return
    const notify=stops.find(stop=>renderPhase>=stop.start&&from<stop.end&&(
      stop.condition==='force'||stop.condition==='movement-input'&&gate.movementInput||
      stop.condition==='falling'&&gate.falling))
    if(notify) {
      beginFadeOut(notify.seconds)
      return
    }
    const remaining=float((metadata.duration-renderPhase)/rate)
    if(metadata.auto_blend_out) {
      const authoredTrigger=metadata.blend_out_trigger>=0
      const trigger=authoredTrigger?metadata.blend_out_trigger:metadata.blend_out
      if(remaining<=Math.max(trigger,.0001))beginFadeOut(authoredTrigger?metadata.blend_out:remaining)
    } else if(remaining<=0) {
      beginFadeOut(metadata.blend_out)
    }
  }

  /** Projects the slot pose through the actual render capsule, which may have resumed normal movement. */
  function pose(baseLocalPose:Float32Array,renderCapsule:Readonly<GaspTraversalCapsule>=capsule) {
    if(baseLocalPose.length!==localPose.length)throw new RangeError('GASP traversal pose skeleton mismatch')
    localPose.set(baseLocalPose)
    if(weight>0) {
      const phase=Math.max(segment.sequence_start,
        Math.min(segment.sequence_end,segment.sequence_start+(renderPhase-segment.start)*segment.rate))
      library.sample({asset:motion.asset,phase},sampled)
      for(let i=0;i<localPose.length;i+=7)mixGaspLocalJoint(localPose,sampled,i,weight)
    }
    const halfYaw=(renderCapsule.yaw-Math.PI/2)/2
    mesh[0]=renderCapsule.x
    mesh[1]=renderCapsule.y
    mesh[2]=renderCapsule.z+visualOffsetCm
    mesh[5]=Math.sin(halfYaw)
    mesh[6]=Math.cos(halfYaw)
    composeGaspWorldPose(localPose,clips.parents,identity,componentPose)
    composeGaspWorldPose(localPose,clips.parents,mesh,worldPose)
    for(let i=0;i<localPose.length;i+=7) {
      ecsLocalPose[i]=localPose[i+1]*.01
      ecsLocalPose[i+1]=localPose[i+2]*.01
      ecsLocalPose[i+2]=localPose[i]*.01
      ecsLocalPose[i+3]=localPose[i+4]
      ecsLocalPose[i+4]=localPose[i+5]
      ecsLocalPose[i+5]=localPose[i+3]
      ecsLocalPose[i+6]=localPose[i+6]
    }
    return poseViews
  }

  return {start,advanceMover,advanceVisual,pose,asset:motion.asset,landingDistanceFromBackEdgeCm:motion.landingDistanceFromBackEdgeCm,
    get capsule():Readonly<GaspTraversalCapsule>{return capsule},
    get velocity():Readonly<GaspTraversalCapsule>{return velocity},
    get renderPhase(){return renderPhase},get moverPhase(){return moverPhase},get weight(){return weight},
    get movementActive(){return movementActive},get visualActive(){return visualActive}}
}
