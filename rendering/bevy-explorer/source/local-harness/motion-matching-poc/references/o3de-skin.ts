import { engine, GltfContainer, GltfContainerLoadingState, GltfNode, GltfNodeState,
  GltfNodeStateValue, Transform, VisibilityComponent, type Entity } from '@dcl/sdk/ecs'
import { Quaternion,Vector3 } from '@dcl/sdk/math'
import bind from './o3de-skin-bind'

/** Rin.fbx body, with the original skin inverse binds and the animated EMotionFX joints. */
export function createO3deSkin(parent: Entity, skeleton: readonly {name:string}[]) {
  const byName=new Map(skeleton.map(({name},i)=>[name,i]))
  const sources=bind.map(b=>{
    const source=byName.get(b.bone)
    if(source===undefined) throw Error('Missing Rin joint '+b.bone)
    return source
  })
  const model=engine.addEntity()
  Transform.create(model,{parent})
  GltfContainer.create(model,{src:'assets/Rin.glb'})
  VisibilityComponent.create(model,{visible:false})
  const joints: Entity[]=[]
  const align=bind.map(b=>Quaternion.create(b.align[0],b.align[1],b.align[2],b.align[3]))
  const delta=bind.map(b=>Vector3.create(b.delta[0],b.delta[1],b.delta[2]))
  let ready=false
  function update(state: Float32Array, rotations: Float32Array) {
    if (!joints.length) {
      const paths=GltfContainerLoadingState.getOrNull(model)?.nodePaths??[]
      const map=new Map(paths.map(p=>[p.split('/').pop(),p]))
      if(bind.some(b=>!map.has(b.name))) return false
      for(const b of bind) {
        const joint=engine.addEntity()
        Transform.create(joint,{parent:model})
        GltfNode.create(joint,{path:map.get(b.name)!})
        joints.push(joint)
      }
    }
    if(!ready) {
      ready=joints.every(e=>GltfNodeState.getOrNull(e)?.state===GltfNodeStateValue.GNSV_READY)
      if(!ready) return false
      VisibilityComponent.getMutable(model).visible=true
      console.log('[mm-references] O3DE original Rin ready · '+joints.length+' animated bones')
    }
    for(let i=0;i<bind.length;i++) {
      const j=sources[i],q=4*j,p=7+3*j
      const orientation=Quaternion.create(rotations[q],rotations[q+1],rotations[q+2],rotations[q+3])
      const offset=Vector3.rotate(delta[i],orientation), t=Transform.getMutable(joints[i])
      t.position.x=state[p]-state[0]+offset.x
      t.position.y=state[p+1]+offset.y
      t.position.z=state[p+2]-state[1]+offset.z
      t.rotation=Quaternion.multiply(orientation,align[i])
    }
    return true
  }
  function dispose() {
    for(const joint of joints) engine.removeEntity(joint)
    engine.removeEntity(model)
  }
  function readPose() {
    return bind.map((b, i) => {
      const {position,rotation}=Transform.get(joints[i])
      return [b.name,position.x,position.y,position.z,rotation.x,rotation.y,rotation.z,rotation.w] as const
    })
  }
  return {model,update,dispose,readPose}
}
