import { engine, GltfContainer, GltfContainerLoadingState, GltfNode, GltfNodeState, GltfNodeStateValue,
  Transform, VisibilityComponent, type Entity } from '@dcl/sdk/ecs'
import { Quaternion, Vector3 } from '@dcl/sdk/math'
import { original } from './kinema-bind.ts'
import type { GroundInput, GroundState } from './controllers/contract.ts'
import { decodeKinemaLocomotion } from './controllers/kinema/asset.ts'
import { createKinemaMatcher } from './controllers/kinema/matcher.ts'
import { createKinemaQueryPose, type KinemaQueryPoseSource } from './controllers/kinema/query-pose.ts'

const radians = Math.PI / 180

export function kinemaReference(bank: Uint8Array<ArrayBuffer>, visual: KinemaQueryPoseSource) {
  const { matcher: source, pose } = decodeKinemaLocomotion(bank)
  const query = createKinemaQueryPose(pose)
  const display = createKinemaQueryPose(visual)
  const matcher = createKinemaMatcher(source, {
    reset() { query.reset(); display.reset() },
    writeQuery: query.writeQuery,
    sample(...args) { query.sample(...args); display.sample(...args) },
  })
  const joints = visual.joints
  const state = new Float32Array(7 + joints.length * 3)
  const orientations = new Float32Array(joints.length * 4)
  const path = new Float32Array(source.trajectoryTimes.filter(t => t > 0).length * 4)
  const clips = ['Idle', 'Walk forward', 'Run forward', 'Turn left', 'Turn right']
  let transitions = 0

  function write(motor: Readonly<GroundState>) {
    state[0] = motor.x
    state[1] = motor.z
    state[2] = motor.yaw * radians
    state[3] = motor.vx
    state[4] = motor.vz
    state[5] = matcher.debug.clip
    state[6] = transitions
    for (const [i, joint] of display.joints.entries()) {
      const { worldPosition: p, worldRotation: q } = joint
      state[7 + i * 3] = p.x
      state[8 + i * 3] = p.y
      state[9 + i * 3] = p.z
      orientations[i * 4] = q.x
      orientations[i * 4 + 1] = q.y
      orientations[i * 4 + 2] = q.z
      orientations[i * 4 + 3] = q.w
    }
  }

  function reset() {
    const motor = matcher.reset()
    display.sample(0, 0, false, 1 / 60, 0, 0, 0)
    display.reset()
    transitions = 0
    path.fill(0)
    write(motor)
  }
  reset()

  return {
    state, orientations, path, joints, reset,
    get time() { return matcher.debug.phase },
    get clip() { return clips[matcher.debug.clip] },
    step(input: Readonly<GroundInput>) {
      const motor = matcher.step(input)
      if (matcher.debug.jumped) transitions++
      write(motor)
    },
    forecast() { matcher.writeForecast(path) },
  }
}

export function kinemaOriginal(parent: Entity) {
  const model = engine.addEntity()
  Transform.create(model, { parent })
  GltfContainer.create(model, { src: 'assets/Kinema.glb' })
  VisibilityComponent.create(model, { visible: false })
  const entities: Entity[] = []
  const links = original.map(bone => ({
    ...bone, offset: Vector3.create(...bone.offset as [number, number, number]),
    align: Quaternion.create(...bone.align as [number, number, number, number]),
  }))
  const halfTurn = { x: 0, y: 1, z: 0, w: 0 }
  let ready = false

  return {
    update(state: Float32Array, pose: Float32Array) {
      if (!entities.length) {
        const paths = GltfContainerLoadingState.getOrNull(model)?.nodePaths ?? []
        const byName = new Map(paths.map(path => [path.split('/').pop(), path]))
        if (links.some(bone => !byName.has(bone.name))) return false
        for (const bone of links) {
          const entity = engine.addEntity()
          const [x, y, z] = bone.scale
          Transform.create(entity, { parent: model, scale: { x, y, z } })
          GltfNode.create(entity, { path: byName.get(bone.name)! })
          entities.push(entity)
        }
      }
      if (!ready) {
        ready = entities.every(entity => GltfNodeState.getOrNull(entity)?.state === GltfNodeStateValue.GNSV_READY)
        if (!ready) return false
        VisibilityComponent.getMutable(model).visible = true
        console.log('[mm-references] original Kinema skin ready · ' + entities.length + ' joints')
      }
      for (const [i, bone] of links.entries()) {
        const p = 7 + bone.index * 3, q = bone.index * 4
        const rotation = Quaternion.create(pose[q], -pose[q + 1], -pose[q + 2], pose[q + 3])
        const offset = Vector3.rotate(bone.offset, rotation)
        const t = Transform.getMutable(entities[i])
        t.position.x = state[p] - state[0] - offset.x
        t.position.y = state[p + 1] + offset.y
        t.position.z = state[p + 2] - state[1] + offset.z
        const gltf = Quaternion.multiply(halfTurn, Quaternion.multiply(rotation, bone.align))
        t.rotation.x = -gltf.x
        t.rotation.y = -gltf.y
        t.rotation.z = gltf.z
        t.rotation.w = gltf.w
      }
      return true
    },
    dispose() {
      for (const entity of entities) engine.removeEntity(entity)
      engine.removeEntity(model)
    },
    readPose() {
      return links.map(({ name }, i) => {
        const { position: p, rotation: q } = Transform.get(entities[i])
        return [name, p.x, p.y, p.z, q.x, q.y, q.z, q.w] as const
      })
    },
  }
}
