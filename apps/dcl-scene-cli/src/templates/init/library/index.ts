import { engine, type IEngine, MeshRenderer, Transform } from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'

export function initLibrary(scene: IEngine) {
  scene.addSystem(circularSystem(scene))
}

export function circularSystem(scene: IEngine) {
  const TransformOf = scene.getComponent(Transform.componentId) as typeof Transform
  return function circularSystem(dt: number) {
    for (const [entity] of scene.getEntitiesWith(TransformOf)) {
      const transform = TransformOf.getMutable(entity)
      transform.rotation = Quaternion.multiply(
        transform.rotation,
        Quaternion.fromAngleAxis(dt * 100, Vector3.Up())
      )
    }
  }
}

export function main() {
  const cube = engine.addEntity()
  Transform.create(cube, { position: Vector3.create(8, 1, 8) })
  MeshRenderer.setBox(cube)
  initLibrary(engine)
}
