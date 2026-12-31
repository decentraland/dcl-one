import { engine, Material, MaterialTransparencyMode, MeshCollider, MeshRenderer, Transform } from '@dcl/sdk/ecs'
export * from '@dcl/sdk'

export function main() {
  const floor = engine.addEntity()
  Transform.create(floor, { position: { x: 64, y: -0.05, z: 64 }, scale: { x: 128, y: 0.1, z: 128 } })
  MeshRenderer.setBox(floor)
  MeshCollider.setBox(floor)
  Material.setPbrMaterial(floor, { albedoColor: { r: 0.42, g: 0.47, b: 0.55, a: 1 }, metallic: 0 })

  // Keep the collision surface and spawn identical. Only transparent overdraw changes.
  const layers = Number('__LAYERS__')
  for (let i = 0; i < layers; ++i) {
    const plane = engine.addEntity()
    Transform.create(plane, {
      position: { x: 64, y: 3, z: 80 + Math.min(i, 1024) * 0.008 + Math.max(0, i - 1024) * 0.001 },
      rotation: { x: 0, y: 1, z: 0, w: 0 },
      scale: { x: 18, y: 11, z: 1 },
    })
    MeshRenderer.setPlane(plane)
    Material.setPbrMaterial(plane, {
      albedoColor: { r: 0.8, g: i % 2 ? 0.4 : 0.6, b: 0.8, a: 0.006 },
      transparencyMode: MaterialTransparencyMode.MTM_ALPHA_BLEND,
      metallic: 0, roughness: 1,
    })
  }
}
