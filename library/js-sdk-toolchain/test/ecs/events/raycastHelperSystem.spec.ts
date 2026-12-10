import type { Entity, IEngine, RaycastSystem } from '../../../packages/@dcl/ecs/src'
import {
  ColliderLayer,
  components,
  createRaycastSystem,
  Engine,
  RaycastQueryType,
  RaycastShape
} from '../../../packages/@dcl/ecs/src'
import { ReadWriteByteBuffer } from '../../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import { Vector3 } from '../../../packages/@dcl/sdk/math'

describe('Raycast Helper System should', () => {
  const engine: IEngine = Engine()
  const raycastHelperSystem: RaycastSystem = createRaycastSystem(engine)
  const raycastComponent = components.Raycast(engine)
  const raycastResultComponent = components.RaycastResult(engine)

  it('validates raycast default options helper', async () => {
    const defaultOpts = {
      maxDistance: 16,
      queryType: RaycastQueryType.RQT_HIT_FIRST,
      continuous: false,
      originOffset: { x: 0, y: 0, z: 0 },
      collisionMask: ColliderLayer.CL_PHYSICS
    }
    expect(raycastHelperSystem.localDirectionOptions()).toMatchObject({
      ...defaultOpts,
      directionRawValue: {
        $case: 'localDirection',
        localDirection: { x: 0, y: 0, z: 1 }
      }
    })
    expect(raycastHelperSystem.globalDirectionOptions()).toMatchObject({
      ...defaultOpts,
      directionRawValue: {
        $case: 'globalDirection',
        globalDirection: { x: 0, y: 0, z: 1 }
      }
    })
    expect(raycastHelperSystem.globalTargetOptions()).toMatchObject({
      ...defaultOpts,
      directionRawValue: {
        $case: 'globalTarget',
        globalTarget: { x: 0, y: 0, z: 0 }
      }
    })
    expect(raycastHelperSystem.targetEntitytOptions()).toMatchObject({
      ...defaultOpts,
      directionRawValue: {
        $case: 'targetEntity',
        targetEntity: 0
      }
    })
  })
  it('runs raycast immediate helper', async () => {
    const raycastEntity = engine.addEntity()
    function raycastSystem(dt: number) {
      const value = raycastHelperSystem.registerRaycast(
        raycastEntity,
        raycastHelperSystem.localDirectionOptions({
          direction: Vector3.Forward(),
          queryType: RaycastQueryType.RQT_HIT_FIRST
        })
      )
      if (dt === 0) expect(value).toBe(null)
      if (dt === 1)
        expect(value).toMatchObject({
          hits: [],
          direction: Vector3.Zero(),
          globalOrigin: Vector3.Zero(),
          tickNumber: 0
        })
    }

    engine.addSystem(raycastSystem)
    // dt = 0 => first iteration - null
    await engine.update(0)
    expect(raycastComponent.get(raycastEntity).queryType).toBe(RaycastQueryType.RQT_HIT_FIRST)
    // Simulate client-side result attachment
    raycastResultComponent.create(raycastEntity, {
      hits: [],
      direction: Vector3.Zero(),
      globalOrigin: Vector3.Zero(),
      tickNumber: 0
    })

    // dt = 1 => second iteration - raycast result
    await engine.update(1)
    engine.removeSystem(raycastSystem)
  })

  it('run callback on raycast result for LocalDirection', async () => {
    const raycastEntity = engine.addEntity()
    const fn = jest.fn()
    raycastHelperSystem.registerLocalDirectionRaycast(raycastEntity, fn, {
      direction: Vector3.Forward(),
      queryType: RaycastQueryType.RQT_HIT_FIRST
    })

    // Simulate client-side result attachment
    raycastResultComponent.create(raycastEntity, {
      hits: [],
      direction: Vector3.Zero(),
      globalOrigin: Vector3.Zero(),
      tickNumber: 0
    })

    await engine.update(1)
    expect(fn).toHaveBeenCalled()
  })

  it('run callback on raycast result for GlobalDirection', async () => {
    const raycastEntity = engine.addEntity()
    const fn = jest.fn()
    raycastHelperSystem.registerGlobalDirectionRaycast(raycastEntity, fn, {
      direction: Vector3.Forward(),
      queryType: RaycastQueryType.RQT_HIT_FIRST
    })

    // Simulate client-side result attachment
    raycastResultComponent.create(raycastEntity, {
      hits: [],
      direction: Vector3.Zero(),
      globalOrigin: Vector3.Zero(),
      tickNumber: 0
    })

    await engine.update(1)
    expect(fn).toHaveBeenCalled()
  })

  it('run callback on raycast result for GlobalTarget', async () => {
    const raycastEntity = engine.addEntity()
    const fn = jest.fn()
    raycastHelperSystem.registerGlobalTargetRaycast(raycastEntity, fn, {
      target: Vector3.create(10, 10, 10),
      queryType: RaycastQueryType.RQT_HIT_FIRST
    })

    // Simulate client-side result attachment
    raycastResultComponent.create(raycastEntity, {
      hits: [],
      direction: Vector3.Zero(),
      globalOrigin: Vector3.Zero(),
      tickNumber: 0
    })

    await engine.update(1)
    expect(fn).toHaveBeenCalled()
  })

  it('run callback on raycast result for TargetEntity', async () => {
    const raycastEntity = engine.addEntity()
    const targetEntity = engine.addEntity()

    const fn = jest.fn()
    raycastHelperSystem.registerTargetEntityRaycast(raycastEntity, fn, {
      targetEntity: targetEntity,
      queryType: RaycastQueryType.RQT_HIT_FIRST
    })

    // Simulate client-side result attachment
    raycastResultComponent.create(raycastEntity, {
      hits: [],
      direction: Vector3.Zero(),
      globalOrigin: Vector3.Zero(),
      tickNumber: 0
    })

    await engine.update(1)
    expect(fn).toHaveBeenCalled()
  })

  it('remove raycast and raycastResult of non-continuous raycast entity', async () => {
    const continuousRaycastEntity = engine.addEntity()
    const fn = jest.fn()
    raycastHelperSystem.registerLocalDirectionRaycast(continuousRaycastEntity, fn, {
      direction: Vector3.Forward(),
      queryType: RaycastQueryType.RQT_HIT_FIRST,
      continuous: true
    })

    const nonContinuousRaycastEntity = engine.addEntity()
    raycastHelperSystem.registerLocalDirectionRaycast(nonContinuousRaycastEntity, (_result) => {}, {
      direction: Vector3.Forward(),
      queryType: RaycastQueryType.RQT_HIT_FIRST,
      continuous: false
    })

    // Simulate client-side result attachment
    raycastResultComponent.create(continuousRaycastEntity, {
      hits: [],
      direction: Vector3.Zero(),
      globalOrigin: Vector3.Zero(),
      tickNumber: 0
    })
    raycastResultComponent.create(nonContinuousRaycastEntity, {
      hits: [],
      direction: Vector3.Zero(),
      globalOrigin: Vector3.Zero(),
      tickNumber: 0
    })

    await engine.update(1)

    expect(raycastResultComponent.getOrNull(continuousRaycastEntity)).not.toBeNull()
    expect(raycastComponent.getOrNull(continuousRaycastEntity)).not.toBeNull()
    expect(raycastResultComponent.getOrNull(nonContinuousRaycastEntity)).toBeNull()
    expect(raycastComponent.getOrNull(nonContinuousRaycastEntity)).toBeNull()

    await engine.update(1)

    expect(fn).toHaveBeenCalledTimes(2)
    expect(raycastResultComponent.getOrNull(continuousRaycastEntity)).not.toBeNull()
    expect(raycastComponent.getOrNull(continuousRaycastEntity)).not.toBeNull()
  })

  it('remove raycast entity correctly', async () => {
    const raycastEntity = engine.addEntity()

    const fn = jest.fn()
    raycastHelperSystem.registerLocalDirectionRaycast(raycastEntity, fn, {
      direction: Vector3.Zero(),
      queryType: RaycastQueryType.RQT_HIT_FIRST,
      continuous: true
    })

    // Simulate client-side result attachment
    raycastResultComponent.create(raycastEntity, {
      hits: [],
      direction: Vector3.Zero(),
      globalOrigin: Vector3.Zero(),
      tickNumber: 0
    })

    await engine.update(1)
    expect(fn).toHaveBeenCalledTimes(1)

    await engine.update(1)
    expect(fn).toHaveBeenCalledTimes(2)

    raycastHelperSystem.removeRaycasterEntity(raycastEntity)

    await engine.update(1)
    expect(fn).toHaveBeenCalledTimes(2)
    expect(raycastResultComponent.getOrNull(raycastEntity)).toBeNull()
    expect(raycastComponent.getOrNull(raycastEntity)).toBeNull()
  })

  it('handle deleted entities correctly', async () => {
    const raycastEntity = engine.addEntity()

    const fn = jest.fn()
    raycastHelperSystem.registerLocalDirectionRaycast(raycastEntity, fn, {
      direction: Vector3.Zero(),
      queryType: RaycastQueryType.RQT_HIT_FIRST,
      continuous: true
    })

    // Simulate client-side result attachment
    raycastResultComponent.create(raycastEntity, {
      hits: [],
      direction: Vector3.Zero(),
      globalOrigin: Vector3.Zero(),
      tickNumber: 0
    })

    await engine.update(1)
    expect(fn).toHaveBeenCalledTimes(1)

    await engine.update(1)
    expect(fn).toHaveBeenCalledTimes(2)

    engine.removeEntity(raycastEntity)

    await engine.update(1)
    expect(fn).toHaveBeenCalledTimes(2)
    expect(raycastResultComponent.getOrNull(raycastEntity)).toBeNull()
    expect(raycastComponent.getOrNull(raycastEntity)).toBeNull()
  })

  it('create default values correctly for LocalDirection', async () => {
    const raycastEntity = engine.addEntity()
    raycastHelperSystem.registerLocalDirectionRaycast(raycastEntity, (_result) => {}, {
      direction: Vector3.Forward(),
      queryType: RaycastQueryType.RQT_QUERY_ALL
    })

    await engine.update(1)

    const attachedRaycast = raycastComponent.get(raycastEntity)
    expect(attachedRaycast.continuous).toBe(false)
    expect(attachedRaycast.direction).toEqual({
      $case: 'localDirection',
      localDirection: Vector3.Forward()
    })
    expect(attachedRaycast.queryType).toBe(RaycastQueryType.RQT_QUERY_ALL)
    expect(attachedRaycast.collisionMask).toBe(ColliderLayer.CL_PHYSICS)
    expect(attachedRaycast.maxDistance).toBe(16)
    expect(attachedRaycast.originOffset).toEqual(Vector3.Zero())
  })

  it('create default values correctly for LocalDirection without opts', async () => {
    const raycastEntity = engine.addEntity()
    raycastHelperSystem.registerLocalDirectionRaycast(raycastEntity, (_result) => {})

    await engine.update(1)

    const attachedRaycast = raycastComponent.get(raycastEntity)
    expect(attachedRaycast.continuous).toBe(false)
    expect(attachedRaycast.direction).toEqual({
      $case: 'localDirection',
      localDirection: Vector3.Forward()
    })
    expect(attachedRaycast.queryType).toBe(RaycastQueryType.RQT_HIT_FIRST)
    expect(attachedRaycast.collisionMask).toBe(ColliderLayer.CL_PHYSICS)
    expect(attachedRaycast.maxDistance).toBe(16)
    expect(attachedRaycast.originOffset).toEqual(Vector3.Zero())
  })

  it('create default values correctly for GlobalDirection', async () => {
    const raycastEntity = engine.addEntity()
    raycastHelperSystem.registerGlobalDirectionRaycast(raycastEntity, (_result) => {}, {
      direction: Vector3.Forward(),
      queryType: RaycastQueryType.RQT_QUERY_ALL
    })

    await engine.update(1)

    const attachedRaycast = raycastComponent.get(raycastEntity)
    expect(attachedRaycast.continuous).toBe(false)
    expect(attachedRaycast.direction).toEqual({
      $case: 'globalDirection',
      globalDirection: Vector3.Forward()
    })
    expect(attachedRaycast.queryType).toBe(RaycastQueryType.RQT_QUERY_ALL)
    expect(attachedRaycast.collisionMask).toBe(ColliderLayer.CL_PHYSICS)
    expect(attachedRaycast.maxDistance).toBe(16)
    expect(attachedRaycast.originOffset).toEqual(Vector3.Zero())
  })

  it('create default values correctly for GlobalDirection without opts', async () => {
    const raycastEntity = engine.addEntity()
    raycastHelperSystem.registerGlobalDirectionRaycast(raycastEntity, (_result) => {})

    await engine.update(1)

    const attachedRaycast = raycastComponent.get(raycastEntity)
    expect(attachedRaycast.continuous).toBe(false)
    expect(attachedRaycast.direction).toEqual({
      $case: 'globalDirection',
      globalDirection: Vector3.Forward()
    })
    expect(attachedRaycast.queryType).toBe(RaycastQueryType.RQT_HIT_FIRST)
    expect(attachedRaycast.collisionMask).toBe(ColliderLayer.CL_PHYSICS)
    expect(attachedRaycast.maxDistance).toBe(16)
    expect(attachedRaycast.originOffset).toEqual(Vector3.Zero())
  })

  it('create default values correctly for GlobalTarget', async () => {
    const raycastEntity = engine.addEntity()
    const globalTarget: Vector3 = Vector3.create(15, 8, 6)
    raycastHelperSystem.registerGlobalTargetRaycast(raycastEntity, (_result) => {}, {
      target: globalTarget,
      queryType: RaycastQueryType.RQT_QUERY_ALL
    })

    await engine.update(1)

    const attachedRaycast = raycastComponent.get(raycastEntity)
    expect(attachedRaycast.continuous).toBe(false)
    expect(attachedRaycast.direction).toEqual({
      $case: 'globalTarget',
      globalTarget: globalTarget
    })
    expect(attachedRaycast.queryType).toBe(RaycastQueryType.RQT_QUERY_ALL)
    expect(attachedRaycast.collisionMask).toBe(ColliderLayer.CL_PHYSICS)
    expect(attachedRaycast.maxDistance).toBe(16)
    expect(attachedRaycast.originOffset).toEqual(Vector3.Zero())
  })

  it('create default values correctly for GlobalTarget without opts', async () => {
    const raycastEntity = engine.addEntity()
    raycastHelperSystem.registerGlobalTargetRaycast(raycastEntity, (_result) => {})

    await engine.update(1)

    const attachedRaycast = raycastComponent.get(raycastEntity)
    expect(attachedRaycast.continuous).toBe(false)
    expect(attachedRaycast.direction).toEqual({
      $case: 'globalTarget',
      globalTarget: Vector3.Zero()
    })
    expect(attachedRaycast.queryType).toBe(RaycastQueryType.RQT_HIT_FIRST)
    expect(attachedRaycast.collisionMask).toBe(ColliderLayer.CL_PHYSICS)
    expect(attachedRaycast.maxDistance).toBe(16)
    expect(attachedRaycast.originOffset).toEqual(Vector3.Zero())
  })

  it('create default values correctly for TargetEntity', async () => {
    const raycastEntity = engine.addEntity()
    const targetEntity = engine.addEntity()
    raycastHelperSystem.registerTargetEntityRaycast(raycastEntity, (_result) => {}, {
      targetEntity: targetEntity,
      queryType: RaycastQueryType.RQT_QUERY_ALL
    })

    await engine.update(1)

    const attachedRaycast = raycastComponent.get(raycastEntity)
    expect(attachedRaycast.continuous).toBe(false)
    expect(attachedRaycast.direction).toEqual({
      $case: 'targetEntity',
      targetEntity: targetEntity
    })
    expect(attachedRaycast.queryType).toBe(RaycastQueryType.RQT_QUERY_ALL)
    expect(attachedRaycast.collisionMask).toBe(ColliderLayer.CL_PHYSICS)
    expect(attachedRaycast.maxDistance).toBe(16)
    expect(attachedRaycast.originOffset).toEqual(Vector3.Zero())
  })

  it('create default values correctly for TargetEntity without opts', async () => {
    const raycastEntity = engine.addEntity()
    raycastHelperSystem.registerTargetEntityRaycast(raycastEntity, (_result) => {})

    await engine.update(1)

    const attachedRaycast = raycastComponent.get(raycastEntity)
    expect(attachedRaycast.continuous).toBe(false)
    expect(attachedRaycast.direction).toEqual({
      $case: 'targetEntity',
      targetEntity: 0
    })
    expect(attachedRaycast.queryType).toBe(RaycastQueryType.RQT_HIT_FIRST)
    expect(attachedRaycast.collisionMask).toBe(ColliderLayer.CL_PHYSICS)
    expect(attachedRaycast.maxDistance).toBe(16)
    expect(attachedRaycast.originOffset).toEqual(Vector3.Zero())
  })

  it('wait until entity has raycastResult to run callback', async () => {
    const raycastEntity = engine.addEntity()
    const fn = jest.fn()
    raycastHelperSystem.registerLocalDirectionRaycast(raycastEntity, fn, {
      direction: Vector3.Forward(),
      queryType: RaycastQueryType.RQT_HIT_FIRST
    })

    // update without raycastResult attachment
    await engine.update(1)
    await engine.update(1)
    expect(fn).toHaveBeenCalledTimes(0)

    // Simulate client-side result attachment
    raycastResultComponent.create(raycastEntity, {
      hits: [],
      direction: Vector3.Zero(),
      globalOrigin: Vector3.Zero(),
      tickNumber: 0
    })

    await engine.update(1)
    expect(fn).toHaveBeenCalled()
  })

  it('round-trips CL_MAIN_PLAYER collision mask through raycast helper', async () => {
    const raycastEntity = engine.addEntity()
    raycastHelperSystem.registerLocalDirectionRaycast(raycastEntity, (_result) => {}, {
      direction: Vector3.Forward(),
      queryType: RaycastQueryType.RQT_HIT_FIRST,
      collisionMask: ColliderLayer.CL_MAIN_PLAYER
    })

    await engine.update(1)

    const attachedRaycast = raycastComponent.get(raycastEntity)
    expect(attachedRaycast.collisionMask).toBe(ColliderLayer.CL_MAIN_PLAYER)
    expect(attachedRaycast.collisionMask).toBe(8)
  })

  it('attach raycast component after 1 frame', async () => {
    const raycastEntity = engine.addEntity()
    raycastHelperSystem.registerGlobalDirectionRaycast({ entity: raycastEntity }, (_result) => {})

    expect(raycastComponent.getOrNull(raycastEntity)).toBeNull()

    await engine.update(1)

    expect(raycastComponent.getOrNull(raycastEntity)).not.toBeNull()
  })

  function raycastBytes(entity: Entity): string {
    const buffer = new ReadWriteByteBuffer()
    raycastComponent.schema.serialize(raycastComponent.get(entity), buffer)
    return Buffer.from(buffer.toBinary()).toString('hex')
  }

  it('leaves shape and includeWorld out of the options and of the component when the caller does not set them', async () => {
    for (const options of [
      raycastHelperSystem.localDirectionOptions(),
      raycastHelperSystem.globalDirectionOptions(),
      raycastHelperSystem.globalTargetOptions(),
      raycastHelperSystem.targetEntitytOptions()
    ]) {
      expect('shape' in options).toBe(false)
      expect('includeWorld' in options).toBe(false)
    }

    const withCallback = engine.addEntity()
    raycastHelperSystem.registerGlobalDirectionRaycast(
      { entity: withCallback, opts: { direction: { x: 0, y: -1, z: 0 }, maxDistance: 2, continuous: true } },
      () => {}
    )
    const immediate = engine.addEntity()
    raycastHelperSystem.registerRaycast(
      immediate,
      raycastHelperSystem.globalDirectionOptions({ direction: { x: 0, y: -1, z: 0 }, maxDistance: 2, continuous: true })
    )
    await engine.update(1)

    expect(raycastComponent.get(withCallback).shape).toBeUndefined()
    expect(raycastComponent.get(withCallback).includeWorld).toBeUndefined()
    // origin_offset = 2, global_direction = 3, max_distance = 4, continuous = 8, collision_mask = 9; no shape = 11
    // (0x58), no include_world = 12 (0x60).
    const bytes = '12001a0515000080bf250000004040014802'
    expect(raycastBytes(withCallback)).toBe(bytes)
    expect(raycastBytes(immediate)).toBe(bytes)
    raycastHelperSystem.removeRaycasterEntity(withCallback)
    raycastHelperSystem.removeRaycasterEntity(immediate)
  })

  it('writes shape and includeWorld to the component as the caller sets them', async () => {
    const swept = { shape: RaycastShape.RS_AVATAR, includeWorld: true }
    const helpers: [string, (entity: Entity) => void][] = [
      ['local', (entity) => raycastHelperSystem.registerLocalDirectionRaycast({ entity, opts: swept }, () => {})],
      ['global', (entity) => raycastHelperSystem.registerGlobalDirectionRaycast({ entity, opts: swept }, () => {})],
      ['target', (entity) => raycastHelperSystem.registerGlobalTargetRaycast({ entity, opts: swept }, () => {})],
      ['entity', (entity) => raycastHelperSystem.registerTargetEntityRaycast({ entity, opts: swept }, () => {})],
      ['deprecated', (entity) => raycastHelperSystem.registerGlobalDirectionRaycast(entity, () => {}, swept)],
      [
        'immediate',
        (entity) => raycastHelperSystem.registerRaycast(entity, raycastHelperSystem.localDirectionOptions(swept))
      ]
    ]
    for (const [name, register] of helpers) {
      const entity = engine.addEntity()
      register(entity)
      await engine.update(1)
      expect({ [name]: raycastComponent.get(entity).shape }).toEqual({ [name]: RaycastShape.RS_AVATAR })
      expect({ [name]: raycastComponent.get(entity).includeWorld }).toEqual({ [name]: true })
      raycastHelperSystem.removeRaycasterEntity(entity)
    }
  })

  it('writes a shape of RS_RAY and an includeWorld of false when the caller sets them', async () => {
    const entity = engine.addEntity()
    raycastHelperSystem.registerGlobalDirectionRaycast(
      {
        entity,
        opts: {
          direction: { x: 0, y: -1, z: 0 },
          maxDistance: 2,
          continuous: true,
          shape: RaycastShape.RS_RAY,
          includeWorld: false
        }
      },
      () => {}
    )
    await engine.update(1)
    // The same bytes as without them, then shape = 11 (0x58) and include_world = 12 (0x60), each 0.
    expect(raycastBytes(entity)).toBe('12001a0515000080bf25000000404001480258006000')
    raycastHelperSystem.removeRaycasterEntity(entity)
  })
})
