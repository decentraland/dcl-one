// Changes across ticks, to hold the runtime's rules to @dcl/sdk's: a value sent again only when
// its bytes change (createOrReplace always), deletes, removed entities and their numbers used
// again. Each step waits for an answer the test engine gives between two updates.
import { engine, Transform, MeshCollider, GltfContainer, ColliderLayer } from '@dcl/tiny-sdk7'
import { getWorldTime } from '~system/Runtime'

const nextTick = () => getWorldTime({})

export async function main() {
  const a = engine.addEntity()
  const b = engine.addEntity()
  const c = engine.addEntity()
  Transform.create(a, { position: { x: 1, y: 2, z: 3 } })
  Transform.create(b)
  MeshCollider.create(b, { mesh: { $case: 'box', box: {} } })
  GltfContainer.create(c, { src: 'a.glb' })
  // made and taken away in the same tick: a delete goes out
  GltfContainer.deleteFrom(c)

  await nextTick()
  Transform.getMutable(a).position.x = 5
  // taken as mutable and left as it was: nothing goes out
  Transform.getMutable(b)
  // replaced with the same value: it goes out again
  MeshCollider.createOrReplace(b, { mesh: { $case: 'box', box: {} } })
  Transform.createOrReplace(c, { scale: { x: 2, y: 2, z: 2 } })

  await nextTick()
  MeshCollider.deleteFrom(b)
  engine.removeEntity(a)

  await nextTick()
  const d = engine.addEntity()
  Transform.create(d, { parent: c })
  const e = engine.addEntity()
  Transform.create(e)
  engine.removeEntity(e)

  await nextTick()
  MeshCollider.create(b, { collisionMask: ColliderLayer.CL_POINTER, mesh: { $case: 'sphere', sphere: {} } })
  Transform.getMutable(d).scale.y = 2
  GltfContainer.createOrReplace(c, { src: 'b.glb', invisibleMeshesCollisionMask: ColliderLayer.CL_PHYSICS })
  const f = engine.addEntity()
  Transform.create(f, { position: { x: 0.1, y: -0.2, z: 1e-7 } })
}
