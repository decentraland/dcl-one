import { engine, GltfContainer, GltfContainerLoadingState, GltfNode, GltfNodeState,
  GltfNodeStateValue, Transform, VisibilityComponent, type Entity } from '@dcl/sdk/ecs'
import { Quaternion } from '@dcl/sdk/math'
import names from './sousa-skin-bind'

/** Native ThreeVRMGirl mesh and Godot-imported humanoid skeleton from main_vrm.tscn. */
export function createSousaSkin(parent: Entity) {
  const model=engine.addEntity()
  // Source Godot and glTF are right-handed. The Sousa lab projects X in the opposite direction.
  Transform.create(model,{parent,rotation:Quaternion.fromEulerDegrees(0,180,0)})
  GltfContainer.create(model,{src:'assets/Sousa.glb'})
  VisibilityComponent.create(model,{visible:false})
  const joints: Entity[]=[]
  let ready=false
  function update(state: Float32Array, orientations: Float32Array) {
    if (!joints.length) {
      const paths=GltfContainerLoadingState.getOrNull(model)?.nodePaths ?? []
      const byName=new Map(paths.map(p=>[p.split('/').pop(),p]))
      if (names.some(n=>!byName.has(n))) return false
      for (const n of names) {
        const entity=engine.addEntity()
        Transform.create(entity,{parent:model})
        GltfNode.create(entity,{path:byName.get(n)!})
        joints.push(entity)
      }
    }
    if (!ready) {
      ready=joints.every(e=>GltfNodeState.getOrNull(e)?.state===GltfNodeStateValue.GNSV_READY)
      if (!ready) return false
      VisibilityComponent.getMutable(model).visible=true
      console.log('[mm-references] Sousa original VRM ready · '+joints.length+' joints')
    }
    for (let i=0;i<joints.length;i++) {
      const t=Transform.getMutable(joints[i]), p=7+3*i, q=4*i
      t.position.x=state[p]-state[0]; t.position.y=state[p+1]; t.position.z=state[1]-state[p+2]
      t.rotation.x=-orientations[q]; t.rotation.y=-orientations[q+1]
      t.rotation.z=orientations[q+2]; t.rotation.w=orientations[q+3]
    }
    return true
  }
  function dispose() {
    for(const entity of joints) engine.removeEntity(entity)
    engine.removeEntity(model)
  }
  function readPose() {
    if (!ready) return []
    return joints.map((entity, i) => {
      const { position, rotation } = Transform.get(entity)
      return [names[i], position.x, position.y, position.z,
        rotation.x, rotation.y, rotation.z, rotation.w] as const
    })
  }
  return {model,update,dispose,readPose}
}
