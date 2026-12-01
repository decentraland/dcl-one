import type {createGaspMoverLive} from './live.ts'
import type {createGaspTraversalDiagnostics} from './traversal-diagnostics.ts'
import type {createGaspTraversalScenePlayback} from './traversal-scene-playback.ts'

type Point = {x:number,y:number,z:number}
type LiveMover = Pick<ReturnType<typeof createGaspMoverLive>,
  'airState'|'predictStepDisplacement'|'traversalQueryFrame'|'queueTraversal'>

/** Resolve the jump edge against the same physical position used by the SDK. */
export function tryGaspTraversal(
  mover:LiveMover,
  diagnostics:Pick<ReturnType<typeof createGaspTraversalDiagnostics>,'inspect'>,
  playback:Pick<ReturnType<typeof createGaspTraversalScenePlayback>,'prepare'>|undefined,
  position:Readonly<Point>,forward:Readonly<Point>,state:ArrayLike<number>,delta:number,
  originY:number,stamped:boolean,previousOrigin?:Readonly<{x:number,z:number}>,
) {
  const origin=(stamped?previousOrigin:undefined)??{x:position.x-state[0],z:position.z-state[1]}
  const airborne=!!mover.airState?.airborne
  let feet=position,speed=Math.hypot(state[3],state[4])
  if(!airborne){
    // Stock Enhanced Input checks the sweep after the current walking
    // step. Keep the pre-trigger pose history while predicting that step.
    const step={x:0,z:0,speed:0}
    mover.predictStepDisplacement(delta,step)
    feet={x:position.x+step.x,y:position.y,z:position.z+step.z}
    speed=step.speed
  }
  const chosen=diagnostics.inspect(feet,forward,{...origin,y:originY},mover.traversalQueryFrame(),speed,airborne)
  if(!chosen)return
  const {action,landingProbe}=playback?.prepare(chosen)??{}
  if(!action)return {chosen,queued:false,landingProbe,rejection:landingProbe?'missing-landing':'unavailable'}
  const queued=mover.queueTraversal(action)
  return {chosen,queued,landingProbe,rejection:queued?undefined:'busy'}
}
