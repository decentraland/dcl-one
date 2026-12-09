// The static entities of the Genesis City road road_20_-64 (../../layout.ts): road pieces, bench
// physics boxes, seat click boxes that show "Sit" on hover, lamp light anchors. The same scene as
// ../../sdk/src/index.ts, written against @dcl/tiny-sdk7; only the imports differ. Sitting and the night
// lights of genesis-roads need systems and input, which this proof of concept leaves out.
import { engine, Transform, GltfContainer, MeshCollider, PointerEvents, ColliderLayer, InputAction, InteractionType, PointerEventType, type Entity } from '@dcl/tiny-sdk7'
import { layout, PIECE, BENCH, SEAT } from '../../layout'

export function main() {
  for (const [kind, parent, px, py, pz, qx, qy, qz, qw, sx, sy, sz, model] of layout) {
    const entity = engine.addEntity()
    Transform.create(entity, {
      position: { x: px, y: py, z: pz },
      rotation: { x: qx, y: qy, z: qz, w: qw },
      scale: { x: sx, y: sy, z: sz },
      parent: parent as Entity
    })
    if (kind === PIECE) {
      GltfContainer.create(entity, {
        src: `assets/roads/${model}.gltf`,
        visibleMeshesCollisionMask: ColliderLayer.CL_NONE,
        invisibleMeshesCollisionMask: ColliderLayer.CL_POINTER | ColliderLayer.CL_PHYSICS
      })
    } else if (kind === BENCH) {
      MeshCollider.create(entity, { collisionMask: ColliderLayer.CL_PHYSICS, mesh: { $case: 'box', box: {} } })
    } else if (kind === SEAT) {
      MeshCollider.create(entity, { collisionMask: ColliderLayer.CL_POINTER, mesh: { $case: 'box', box: {} } })
      // what pointerEventsSystem.onPointerDown({ button: IA_POINTER, hoverText: 'Sit', maxDistance: 4 }) writes
      PointerEvents.create(entity, {
        pointerEvents: [
          {
            eventType: PointerEventType.PET_DOWN,
            eventInfo: { button: InputAction.IA_POINTER, hoverText: 'Sit', maxDistance: 4 },
            interactionType: InteractionType.CURSOR
          }
        ]
      })
    }
  }
}
