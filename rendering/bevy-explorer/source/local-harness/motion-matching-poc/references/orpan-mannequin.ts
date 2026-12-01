import {engine,Material,MeshRenderer,Transform,type Entity} from '@dcl/sdk/ecs'
import {Vector3} from '@dcl/sdk/math'

// Match Three.js setFromUnitVectors(UP, direction), including the authored
// cylinder's roll when the segment points straight down.
function segmentRotation(axis:{x:number,y:number,z:number},length:number) {
  const w=1+axis.y/length
  if(w<Number.EPSILON) return {x:0,y:0,z:1,w:0}
  const x=axis.z/length, z=-axis.x/length
  const norm=Math.hypot(x,z,w)
  return {x:x/norm,y:0,z:z/norm,w:w/norm}
}

export function orpanMannequin(parent:Entity,segments:[number,number,number,number][]) {
  const palette=[0xd5d9e0,0x6ea2ff,0xff9f6e].map(rgb=>({
    r:((rgb>>16)&255)/255,g:((rgb>>8)&255)/255,b:(rgb&255)/255,a:1,
  }))
  const entities:Entity[]=[]
  function piece(radius:number,colour:number,sphere:boolean) {
    const e=engine.addEntity()
    entities.push(e)
    const diameter=radius*2
    Transform.create(e,{parent,scale:{x:diameter,y:diameter,z:diameter}})
    if (sphere) MeshRenderer.setSphere(e)
    else MeshRenderer.setCylinder(e,.5,.5)
    Material.setPbrMaterial(e,{albedoColor:palette[colour],roughness:.65})
    return e
  }
  const hips=piece(.14,0,true)
  const limbs=segments.map(([a,b,r,m])=>({a:7+3*a,b:7+3*b,bar:piece(r,m,false),cap:piece(r*1.08,m,true)}))
  const visibleParts: [string,Entity][]=[['Hips',hips]]
  for (const [i,{bar,cap}] of limbs.entries()) visibleParts.push([`Segment ${i}`,bar],[`Joint ${i}`,cap])
  return {
    dispose() { for (const e of entities) engine.removeEntity(e) },
    readPose() {
      return visibleParts.map(([name, entity])=>{
        const {position,rotation}=Transform.get(entity)
        return [name,position.x,position.y,position.z,rotation.x,rotation.y,rotation.z,rotation.w] as const
      })
    },
    update(state:Float32Array) {
      const point=(i:number)=>({x:state[i]-state[0],y:state[i+1],z:state[1]-state[i+2]})
      Transform.getMutable(hips).position=point(7)
      for (const {a,b,bar,cap} of limbs) {
        const from=point(a),to=point(b),d=Vector3.subtract(to,from)
        Transform.getMutable(cap).position=to
        const t=Transform.getMutable(bar)
        t.position=Vector3.lerp(from,to,.5)
        t.scale.y=Vector3.length(d)||1e-4
        t.rotation=segmentRotation(d,t.scale.y)
      }
    },
  }
}
