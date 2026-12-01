import {engine,Material,MeshRenderer,Transform,VisibilityComponent,type Entity} from '@dcl/sdk/ecs'
import type { Vector3 } from '@dcl/sdk/math'
import type { EmmMeta } from './emm.ts'

// The search tests circles in the horizontal plane. Draw their actual radii
// around the player without adding a second collision simulation.
export function emmFootprints(circles:EmmMeta['circles']) {
  const markers:Entity[]=[]
  let lastX=Infinity,lastZ=Infinity
  let nearby:typeof circles=[]
  return {
    clear() {for (const marker of markers) engine.removeEntity(marker); markers.length=0},
    update(pos:Vector3,state:Float32Array,visible:boolean) {
      const x=state[0],z=state[1]
      if (Math.hypot(x-lastX,z-lastZ)>.5) {
        nearby=circles.filter(c=>(x-c.x)**2+(z-c.z)**2<64)
        lastX=x; lastZ=z
      }
      const count=visible ? nearby.length : 0
      for (let i=0;i<count;i++) {
        const c=nearby[i]
        if (i===markers.length) {
          const marker=engine.addEntity()
          markers.push(marker)
          Transform.create(marker)
          MeshRenderer.setCylinder(marker,.5,.5)
          Material.setPbrMaterial(marker,{albedoColor:{r:.96,g:.38,b:.10,a:1},roughness:.9})
          VisibilityComponent.create(marker,{visible:true})
        }
        const t=Transform.getMutable(markers[i])
        t.position={x:pos.x+c.x-x,y:pos.y+.026,z:pos.z+c.z-z}
        t.scale={x:2*c.radius,y:.045,z:2*c.radius}
      }
      for (let i=0;i<markers.length;i++) if (VisibilityComponent.get(markers[i]).visible !== (i<count))
        VisibilityComponent.getMutable(markers[i]).visible=i<count
    },
  }
}
