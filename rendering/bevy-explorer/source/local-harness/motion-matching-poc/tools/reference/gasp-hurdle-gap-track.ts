import { engine, MeshCollider, MeshRenderer, Name, Transform } from '@dcl/sdk/ecs'

export function main() {
  const approach = engine.addEntity()
  Transform.create(approach, {
    position: { x: 146, y: .75, z: 4.825 },
    scale: { x: 6, y: .5, z: 5.65 },
  })
  MeshCollider.setBox(approach)
  MeshRenderer.setBox(approach)

  // The slab ends at z=7.65. The chooser's floor ray hits at z=7.55;
  // the authored montage instead needs floor around z=8.31.
  const barrier = engine.addEntity()
  Name.create(barrier, { value: 'gasp-gap-contract-barrier' })
  Transform.create(barrier, {
    position: { x: 146, y: 1.5, z: 7.1 },
    scale: { x: 2, y: 1, z: .2 },
  })
  MeshCollider.setBox(barrier)
  MeshRenderer.setBox(barrier)
}
