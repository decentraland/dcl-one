import {createGaspTraversalChooser,type GaspTraversalChooserData} from './traversal-chooser.ts'
import {createGaspTraversalProbes,type GaspTraversalProbeResult} from './traversal-probes.ts'
import {createGaspTraversalQuery} from './traversal-query.ts'
import type {PoseBank} from './pose-selection.ts'
import type {PoseQueryFrame} from './pose-query.ts'

type Point={x:number,y:number,z:number}
type Geometry=Extract<GaspTraversalProbeResult,{kind:'geometry'}>
const SWEEP_RADIUS=.3
const SWEEP_DISTANCE_AT_REST=.75
const MAX_SWEEP_DISTANCE=3
const PROBE_REACH=MAX_SWEEP_DISTANCE+SWEEP_RADIUS+1

export function createGaspTraversalDiagnostics(index:PoseBank['index'],data:Float32Array,meta:GaspTraversalChooserData,
  landingOffsets:readonly number[] = []) {
  const chooser=createGaspTraversalChooser(meta,index,data)
  const captureQuery=createGaspTraversalQuery(index.cardinality,index.channels)
  const probes=createGaspTraversalProbes()
  let geometry:Geometry|undefined
  let cooldown=0
  let stationaryProbe:{feet:Point,forward:Point}|undefined

  function reset(){
    geometry=undefined
    cooldown=0
    stationaryProbe=undefined
    probes.cancel()
  }

  function distanceAhead(feet:Readonly<Point>,forward:Readonly<Point>){
    if(!geometry)return Infinity
    const dx=geometry.front.position.x-feet.x,dz=geometry.front.position.z-feet.z
    const distance=dx*geometry.forward.x+dz*geometry.forward.z
    const lateral=dx*geometry.forward.z-dz*geometry.forward.x
    const facing=forward.x*geometry.forward.x+forward.z*geometry.forward.z
    return facing>.7&&distance>.03&&Math.abs(lateral)<.35?distance:Infinity
  }

  function update(feet:Readonly<Point>,forward:Readonly<Point>,dt:number,moving:boolean){
    const result=probes.poll()
    if(result?.kind==='geometry')geometry=result
    cooldown=Math.max(0,cooldown-dt)
    if(moving||result?.kind==='miss'&&result.reason==='timeout')stationaryProbe=undefined
    if(stationaryProbe&&Math.hypot(feet.x-stationaryProbe.feet.x,feet.y-stationaryProbe.feet.y,feet.z-stationaryProbe.feet.z)<.05&&
        Math.hypot(forward.x-stationaryProbe.forward.x,forward.z-stationaryProbe.forward.z)<.03)return
    if(cooldown===0&&Math.hypot(forward.x,forward.z)>.1&&distanceAhead(feet,forward)>PROBE_REACH){
      if(probes.request({feet,forward,reach:PROBE_REACH,landingOffsets})!==undefined){
        cooldown=.125
        if(!moving)stationaryProbe={feet:{...feet},forward:{...forward}}
      }
    }
  }

  function inspect(feet:Readonly<Point>,forward:Readonly<Point>,origin:Readonly<Point>,history:PoseQueryFrame,
    speed:number,airborne:boolean){
    // The sweep reaches the face with the leading edge of its 30 cm capsule.
    // The falling check uses a constant distance, even at full run speed.
    const sweepDistance=airborne?SWEEP_DISTANCE_AT_REST:Math.min(MAX_SWEEP_DISTANCE,SWEEP_DISTANCE_AT_REST+speed*.6)
    const reach=SWEEP_RADIUS+sweepDistance
    if(!geometry||distanceAhead(feet,forward)>reach)return
    const {front,rear,floor,lowerFloor,depth,landingFloors,landingRejections}=geometry
    const angle=Math.atan2(geometry.forward.x,geometry.forward.z)
    const height=(y:number)=>(y-origin.y)*100-88
    const point={x:(front.position.z-origin.z)*100,y:(front.position.x-origin.x)*100,
      z:height(front.position.y),yaw:angle}
    const vector=captureQuery(history)([point.x,point.y,point.z,0,0,Math.sin(angle/2),Math.cos(angle/2)],
    [0,0,-Math.SQRT1_2,Math.SQRT1_2])
    const chosen=chooser.choose({HasFrontLedge:true,HasBackLedge:!!rear,HasBackFloor:!!floor,
      ObstacleDepth:(depth??0)*100,ObstacleHeight:(front.position.y-feet.y)*100,
      BackLedgeHeight:rear&&floor?(rear.position.y-floor.position.y)*100:0,
      Speed:speed*100,MovementMode:Number(airborne)},vector)
    return chosen&&{...chosen,surface:{front:point,depth:depth===undefined?undefined:depth*100,
      floor:floor&&height(floor.position.y),lowerFloor:lowerFloor&&height(lowerFloor.position.y),
      landingFloors:Object.fromEntries([...landingFloors].map(([offset,support])=>[offset,height(support.position.y)])),
      landingRejections:Object.fromEntries(landingRejections)}}
  }

  return {update,inspect,reset,dispose:probes.dispose}
}
