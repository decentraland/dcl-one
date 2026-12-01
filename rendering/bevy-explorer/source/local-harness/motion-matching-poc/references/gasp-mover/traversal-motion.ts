import {composeGaspWorldPose,createGaspClipLibrary,type GaspClipManifest} from './clip-library.ts'
import {poseRelativeTo,type PoseTransform} from './pose-query.ts'
import {createGaspRootMotionTracks,type GaspRootMotionAttribute,type GaspRootMotionTiming} from './root-motion.ts'
import {warpGaspTraversalTranslation} from './traversal-warp.ts'

type MontageSegment = {
  sequence:string, start:number, sequence_start:number, sequence_end:number, rate:number, loops:number
}
type WarpSettings = {
  modifier:string, warp_target_name:string, warp_point_anim_provider:string, warp_point_anim_bone_name:string,
  rotation_type:string, rotation_method:string, warp_translation:boolean, ignore_z_axis:boolean,
  warp_to_feet_location:boolean, warp_rotation:boolean, warp_rotation_time_multiplier:number,
  subtract_remaining_root_motion:boolean, max_speed_clamp_ratio:number,
}
export type GaspTraversalMontage = {
  montage:string, duration:number, rate:number,
  slots:readonly {name:string,segments:readonly MontageSegment[]}[],
  notifies:readonly {name:string,start:number,duration:number,warp?:WarpSettings,
    blendOut?:{seconds:number,condition:'force'|'movement-input'|'falling'}}[],
}
export type GaspTraversalCapsule = {x:number,y:number,z:number,yaw:number}
type Offset = [number,number,number]
const identity=[0,0,0,0,0,0,1] as const
const wrap=(angle:number)=>Math.atan2(Math.sin(angle),Math.cos(angle))
const yawOf=(pose:PoseTransform)=>Math.atan2(2*(pose[6]*pose[5]+pose[3]*pose[4]),1-2*(pose[4]**2+pose[5]**2))
const emptyRoot=():GaspRootMotionAttribute=>({x:0,y:0,z:0,yaw:0,hasMotion:false})

/** Stock single-slot, upright traversal montages. Input transforms are UE centimetres and radians. */
export function createGaspTraversalMotion(
  clips:Readonly<GaspClipManifest>,clipBytes:Uint8Array,timings:Readonly<Record<string,GaspRootMotionTiming>>,
  rootBytes:Uint8Array,metadata:Readonly<GaspTraversalMontage>,
) {
  const segment=metadata.slots[0]?.segments[0]
  if(metadata.slots.length!==1||metadata.slots[0].segments.length!==1||
      !segment||segment.loops!==1||segment.rate<=0)throw new Error('Unsupported GASP traversal montage track')
  const asset=segment.sequence
  const library=createGaspClipLibrary(clips,clipBytes)
  const tracks=createGaspRootMotionTracks(clips,timings,rootBytes)
  const local=new Float32Array(clips.bones.length*7),component=new Float32Array(local.length)
  const sequenceTime=(montageTime:number)=>Math.max(segment.sequence_start,
    Math.min(segment.sequence_end,segment.sequence_start+(montageTime-segment.start)*segment.rate))
  const extract=(from:number,to:number,out:GaspRootMotionAttribute)=>{
    const start=sequenceTime(from)
    return tracks.extract(asset,start,sequenceTime(to)-start,false,out)
  }
  const motion=emptyRoot(),remaining=emptyRoot(),extra=emptyRoot()
  const warped:Offset=[0,0,0]
  const windows=metadata.notifies.flatMap(({start,duration,warp})=>{
    if(!warp)return []
    if(warp.modifier!=='RootMotionModifier_SkewWarp'||!warp.warp_translation||warp.ignore_z_axis||
        !warp.warp_to_feet_location||warp.subtract_remaining_root_motion||warp.max_speed_clamp_ratio>0||
        !warp.rotation_type.includes('.DEFAULT:')||!warp.rotation_method.includes('.SLERP:'))
      throw new Error('Unsupported GASP traversal warp settings')
    const end=Math.min(start+duration,metadata.duration)
    const anchor:GaspTraversalCapsule={x:0,y:0,z:0,yaw:0}
    if(warp.warp_point_anim_provider.includes('.BONE:')){
      const joint=clips.bones.indexOf(warp.warp_point_anim_bone_name)*7
      if(joint<0)throw new Error('Missing GASP traversal warp bone')
      library.sample({asset,phase:sequenceTime(end)},local)
      composeGaspWorldPose(local,clips.parents,identity,component)
      const root=Array.from(component.subarray(0,7)) as unknown as PoseTransform
      const bone=Array.from(component.subarray(joint,joint+7)) as unknown as PoseTransform
      const offset=poseRelativeTo(root,bone)
      // The reference skeletal component faces along local +Y. Warp targets
      // are in actor axes with +X forward.
      anchor.x=offset[1];anchor.y=-offset[0];anchor.z=offset[2];anchor.yaw=yawOf(offset)
    }else if(!warp.warp_point_anim_provider.includes('.NONE:')){
      throw new Error('Unsupported GASP traversal warp provider')
    }
    return [{start,end,anchor,target:warp.warp_target_name,rotate:warp.warp_rotation,
      rotationTime:warp.warp_rotation_time_multiplier}]
  })
  const backFloor=windows.find(window=>window.target==='BackFloor')
  const front=backFloor&&windows.find(window=>window.target==='FrontLedge'&&window.end<=backFloor.start)
  // The floor target preserves the clip's authored distance past the rear
  // edge after subtracting the attach bone's displacement from the front.
  const landingDistanceFromBackEdgeCm=front&&backFloor
    ? extract(front.end,backFloor.end,remaining).y+front.anchor.x
    : undefined

  function step(capsule:Readonly<GaspTraversalCapsule>,targets:Readonly<Record<string,GaspTraversalCapsule>>,
    from:number,to:number,renderPhaseDelta:number,visualOffsetCm:number,out:GaspTraversalCapsule) {
    const meshYaw=capsule.yaw-Math.PI/2
    const meshSin=Math.sin(meshYaw),meshCos=Math.cos(meshYaw)
    extract(from,to,motion)
    warped[0]=motion.x;warped[1]=motion.y;warped[2]=motion.z
    let rotation=motion.yaw
    const window=windows.find(window=>from>=window.start&&from<window.end)
    // At a window exit UE compares montage advance to the render delta.
    // Mover's integer-millisecond advance can exceed that tolerance.
    const jumpedWindow=window&&to>window.end&&Math.abs(to-from-renderPhaseDelta)>.0001
    const target=window&&!jumpedWindow&&targets[window.target]
    if(window&&target){
      extract(from,Math.min(to,window.end),motion)
      extract(from,window.end,remaining)
      const {anchor}=window
      const targetSin=Math.sin(target.yaw),targetCos=Math.cos(target.yaw)
      const dx=target.x+targetCos*anchor.x-targetSin*anchor.y-capsule.x
      const dy=target.y+targetSin*anchor.x+targetCos*anchor.y-capsule.y
      const dz=target.z+anchor.z-capsule.z-visualOffsetCm
      warpGaspTraversalTranslation([motion.x,motion.y,motion.z],[remaining.x,remaining.y,remaining.z],
        [meshCos*dx+meshSin*dy,-meshSin*dx+meshCos*dy,dz],warped)
      rotation=motion.yaw
      if(window.rotate){
        const ratio=Math.min(1,(to-from)/((window.end-from)*window.rotationTime))
        rotation+=ratio*wrap(target.yaw+anchor.yaw-capsule.yaw-remaining.yaw)
      }
      if(to>window.end){
        extract(window.end,to,extra)
        warped[0]+=extra.x;warped[1]+=extra.y;warped[2]+=extra.z
        rotation+=extra.yaw
      }
    }
    out.x=capsule.x+meshCos*warped[0]-meshSin*warped[1]
    out.y=capsule.y+meshSin*warped[0]+meshCos*warped[1]
    out.z=capsule.z+warped[2]
    out.yaw=wrap(capsule.yaw+rotation)
    return out
  }
  return {asset,step,landingDistanceFromBackEdgeCm}
}
