import { engine,GltfContainer,GltfContainerLoadingState,GltfNode,GltfNodeState,GltfNodeStateValue,
  Transform,VisibilityComponent,type Entity } from '@dcl/sdk/ecs'
import { Quaternion } from '@dcl/sdk/math'
import links from './simple-skin-bind'

export function createSimpleSkin(parent: Entity) {
  const model=engine.addEntity()
  Transform.create(model,{parent,rotation:Quaternion.fromEulerDegrees(0,180,0)})
  GltfContainer.create(model,{src:'assets/Simple.glb'})
  VisibilityComponent.create(model,{visible:false})
  const bones: Entity[]=[]
  let ready=false
  function update(state: Float32Array, orientations: Float32Array) {
    if(!bones.length) {
      const paths=GltfContainerLoadingState.getOrNull(model)?.nodePaths??[]
      const map=new Map(paths.map(p=>[p.split('/').pop(),p]))
      if(links.some(b=>!map.has(b.name))) return false
      for(const link of links) {
        const bone=engine.addEntity()
        Transform.create(bone,{parent:model})
        GltfNode.create(bone,{path:map.get(link.name)!})
        bones.push(bone)
      }
    }
    if(!ready) {
      ready=bones.every(b=>GltfNodeState.getOrNull(b)?.state===GltfNodeStateValue.GNSV_READY)
      if(!ready) return false
      VisibilityComponent.getMutable(model).visible=true
      console.log('[mm-references] Simple original octahedra ready · '+bones.length+' bone transforms')
    }
    for(let i=0;i<links.length;i++) {
      const b=links[i].parent,p=7+b*3,q=b*4,t=Transform.getMutable(bones[i])
      t.position.x=.01*(state[p]-state[0])
      t.position.y=.01*state[p+1]
      t.position.z=.01*(state[1]-state[p+2])
      t.rotation.x=-orientations[q];t.rotation.y=-orientations[q+1]
      t.rotation.z=orientations[q+2];t.rotation.w=orientations[q+3]
    }
    return true
  }
  function dispose() {
    for(const bone of bones) engine.removeEntity(bone)
    engine.removeEntity(model)
  }
  function readPose() {
    return links.map((link,i)=>{
      const {position,rotation}=Transform.get(bones[i])
      return [link.name,position.x,position.y,position.z,rotation.x,rotation.y,rotation.z,rotation.w] as const
    })
  }
  return {model,update,dispose,readPose}
}
