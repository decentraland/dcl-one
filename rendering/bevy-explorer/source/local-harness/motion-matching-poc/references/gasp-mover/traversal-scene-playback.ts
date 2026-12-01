import type {GaspClipManifest} from './clip-library.ts'
import type {GaspRootMotionTiming} from './root-motion.ts'
import {createGaspTraversalMotion,type GaspTraversalCapsule} from './traversal-motion.ts'
import {createGaspTraversalPlayer,type GaspTraversalPlayback,type GaspTraversalSupport} from './traversal-player.ts'

type Selection={
  action:number,path:string,time:number,mirrored:boolean,
  surface:{front:GaspTraversalCapsule,depth?:number,lowerFloor?:number,landingFloors:Readonly<Partial<Record<number,number>>>},
}
export type GaspSceneTraversal={
  player:ReturnType<typeof createGaspTraversalPlayer>
  phase:number
  targets:Record<string,GaspTraversalCapsule>
  landing:Readonly<GaspTraversalSupport>
  fallsAtExit:boolean
}

export function createGaspTraversalScenePlayback(
  clips:GaspClipManifest,clipBytes:Uint8Array,timings:Readonly<Record<string,GaspRootMotionTiming>>,
  roots:Uint8Array,montages:readonly GaspTraversalPlayback[],
) {
  const assets=new Map(montages.map(montage=>[montage.montage,montage]))
  const hurdleDistances=new Map<string,number>()
  for(const montage of assets.values()){
    if(!montage.notifies.some(({warp})=>warp?.warp_target_name==='BackFloor'))continue
    const distance=createGaspTraversalMotion(clips,clipBytes,timings,roots,montage).landingDistanceFromBackEdgeCm
    if(distance!==undefined&&Number.isFinite(distance)&&distance>0)hurdleDistances.set(montage.montage,distance)
  }
  const landingOffsets=[...new Set([...hurdleDistances.values()].map(cm=>cm/100))]

  function prepare(choice:Selection):GaspSceneTraversal|undefined {
    const {front,lowerFloor,depth,landingFloors}=choice.surface
    // Higher landings stay on the obstacle. Hurdles continue to its back floor.
    const mantle=choice.action===3
    const behind=hurdleDistances.get(choice.path)
    const floor=behind===undefined?undefined:landingFloors[behind/100]
    const hurdle=choice.action===1&&floor!==undefined&&depth!==undefined&&behind!==undefined
    const vault=choice.action===2&&lowerFloor!==undefined
    if(choice.mirrored||!(mantle||hurdle||vault))return
    const montage=assets.get(choice.path)
    if(!montage)return
    const player=createGaspTraversalPlayer(clips,clipBytes,timings,roots,montage)
    const targets:Record<string,GaspTraversalCapsule>={FrontLedge:{...front,z:front.z+.5}}
    if(hurdle){
      const distance=depth+behind
      targets.BackFloor={x:front.x+Math.cos(front.yaw)*distance,y:front.y+Math.sin(front.yaw)*distance,
        z:floor,yaw:front.yaw}
    }
    return {player,phase:choice.time,targets,fallsAtExit:vault,
      landing:{surfaceZCm:mantle?front.z:vault?lowerFloor!:floor!,capsuleHalfHeightCm:86}}
  }
  return {prepare,landingOffsets}
}
