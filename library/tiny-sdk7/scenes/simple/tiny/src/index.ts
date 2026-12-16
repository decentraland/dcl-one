// A model, a box collider parented to it and a sphere collider: the same scene as
// ../../sdk/src/index.ts, written against @dcl/tiny-sdk7. Only the imports differ.
import { engine, Transform, GltfContainer, MeshCollider, ColliderLayer } from '@dcl/tiny-sdk7'

export function main() {
  const model = engine.addEntity()
  Transform.create(model, { position: { x: 8, y: 1, z: 8 }, rotation: { x: 0, y: 0.3826834, z: 0, w: 0.9238795 } })
  GltfContainer.create(model, {
    src: 'assets/models/cube.gltf',
    visibleMeshesCollisionMask: ColliderLayer.CL_POINTER | ColliderLayer.CL_PHYSICS,
    invisibleMeshesCollisionMask: 0
  })

  const ledge = engine.addEntity()
  Transform.create(ledge, { position: { x: 0, y: 0.6, z: 0 }, scale: { x: 2, y: 0.2, z: 2 }, parent: model })
  MeshCollider.create(ledge, { collisionMask: ColliderLayer.CL_PHYSICS, mesh: { $case: 'box', box: {} } })

  const ball = engine.addEntity()
  Transform.create(ball, { position: { x: 4, y: 0.5, z: 12 } })
  MeshCollider.create(ball, { mesh: { $case: 'sphere', sphere: {} } })
}
