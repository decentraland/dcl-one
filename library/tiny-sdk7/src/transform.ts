// Transform (component 1) is not a protobuf message: 44 bytes, position, rotation, scale as
// little-endian floats and the parent entity, as @dcl/ecs's TransformSchema writes it.

import { defineComponent, type Component, type Entity } from './core'
import { f, x32 } from './pb'
import { TRANSFORM_RANK } from './generated/order'

export type Vector3Type = { x: number; y: number; z: number }
export type QuaternionType = { x: number; y: number; z: number; w: number }

export type TransformType = {
  position: Vector3Type
  rotation: QuaternionType
  scale: Vector3Type
  parent?: Entity
}

/** What `create` takes: the fields left out are the identity, as with @dcl/sdk. */
export type TransformInput = Partial<TransformType>

function writeTransform(t: TransformType): void {
  f(t.position.x)
  f(t.position.y)
  f(t.position.z)
  f(t.rotation.x)
  f(t.rotation.y)
  f(t.rotation.z)
  f(t.rotation.w)
  f(t.scale.x)
  f(t.scale.y)
  f(t.scale.z)
  x32(t.parent || 0)
}

// @dcl/sdk's TransformSchema.extend: the identity, then the fields given
function extend(value?: TransformInput): TransformType {
  return {
    position: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    parent: 0 as Entity,
    ...value
  }
}

export interface TransformComponent extends Omit<Component<TransformType>, 'create' | 'createOrReplace'> {
  create(entity: Entity, value?: TransformInput): TransformType
  createOrReplace(entity: Entity, value?: TransformInput): TransformType
}

function defineTransform(): TransformComponent {
  const base = defineComponent<TransformType>(1, TRANSFORM_RANK, writeTransform, extend)
  return {
    ...base,
    create: (entity, value) => base.create(entity, extend(value)),
    createOrReplace: (entity, value) => base.createOrReplace(entity, extend(value))
  }
}

export const Transform: TransformComponent = /* @__PURE__ */ defineTransform()
