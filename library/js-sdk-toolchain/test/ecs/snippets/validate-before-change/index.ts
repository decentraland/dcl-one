import { engine, Transform, PointerEventsResult } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'

// A scene with an authoritative server calls these on its components as they are: they are
// required on every component this SDK defines, so this compiles under `strict`.
const entity = engine.addEntity()
Transform.create(entity, { position: Vector3.create(10, 2, 10) })

// only accept a change that keeps the entity above the ground
Transform.validateBeforeChange(entity, (value) => (value.newValue?.position.y ?? 0) > 0)

// and no change from anyone but its creator, to any entity
Transform.validateBeforeChange((value) => value.senderAddress === value.createdBy)

// what the server holds of a component, to correct a client with
const state = Transform.getCrdtState(entity)
if (state) {
  console.log(`Transform of ${entity} at timestamp ${state.timestamp}: ${state.data.byteLength} bytes`)
}

// a grow-only set has them too
PointerEventsResult.validateBeforeChange(entity, () => true)
console.log(PointerEventsResult.getCrdtState(entity))

export {}
