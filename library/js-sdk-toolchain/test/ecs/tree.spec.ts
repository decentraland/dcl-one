import type { Entity } from '../../packages/@dcl/ecs/src'
import {
  components,
  Engine,
  getComponentEntityTree,
  removeEntityWithChildren,
  Schemas
} from '../../packages/@dcl/ecs/src'

describe('getComponentEntityTree', () => {
  it('yields descendants in postorder while preserving sibling component iteration order', () => {
    const engine = Engine()
    const Tree = engine.defineComponent('test::TreeOrder', { parent: Schemas.Entity })

    const root = engine.addEntity()
    const childA = engine.addEntity()
    const childB = engine.addEntity()
    const grandA1 = engine.addEntity()
    const grandA2 = engine.addEntity()
    const grandB1 = engine.addEntity()
    const unrelated = engine.addEntity()

    Tree.create(root)
    Tree.create(childA, { parent: root })
    Tree.create(childB, { parent: root })
    Tree.create(grandA1, { parent: childA })
    Tree.create(grandA2, { parent: childA })
    Tree.create(grandB1, { parent: childB })
    Tree.create(unrelated)

    expect(Array.from(getComponentEntityTree(engine, root, Tree))).toEqual([
      grandA1,
      grandA2,
      childA,
      grandB1,
      childB,
      root
    ])
  })

  it('returns empty when the root entity does not have the component', () => {
    const engine = Engine()
    const Tree = engine.defineComponent('test::TreeMissingRoot', { parent: Schemas.Entity })

    const missingRoot = engine.addEntity()
    const child = engine.addEntity()
    Tree.create(child, { parent: missingRoot })

    expect(Array.from(getComponentEntityTree(engine, missingRoot, Tree))).toEqual([])
  })

  it('handles RootEntity (entity 0) as a valid parent', () => {
    const engine = Engine()
    const Transform = components.Transform(engine)

    Transform.create(engine.RootEntity)
    const child = engine.addEntity()
    const grandChild = engine.addEntity()
    Transform.create(child, { parent: engine.RootEntity })
    Transform.create(grandChild, { parent: child })

    expect(Array.from(getComponentEntityTree(engine, engine.RootEntity, Transform))).toEqual([
      grandChild,
      child,
      engine.RootEntity
    ])
  })

  it('terminates on self-cycles and multi-node cycles in exact postorder', () => {
    const engine = Engine()
    const Tree = engine.defineComponent('test::TreeCycles', { parent: Schemas.Entity })

    const selfNode = engine.addEntity()
    Tree.create(selfNode, { parent: selfNode })
    expect(Array.from(getComponentEntityTree(engine, selfNode, Tree))).toEqual([selfNode])

    const a = engine.addEntity()
    const b = engine.addEntity()
    const c = engine.addEntity()
    const branch = engine.addEntity()
    Tree.create(a, { parent: c })
    Tree.create(b, { parent: a })
    Tree.create(c, { parent: b })
    Tree.create(branch, { parent: b })

    expect(Array.from(getComponentEntityTree(engine, a, Tree))).toEqual([c, branch, b, a])
  })

  it('handles deep linear chains and wide fan-out trees without stack overflow', () => {
    const engine = Engine()
    const Tree = engine.defineComponent('test::TreeScale', { parent: Schemas.Entity })

    // Deep chain of 5000 entities
    const deep: Entity[] = []
    for (let i = 0; i < 5000; i++) {
      const entity = engine.addEntity()
      Tree.create(entity, i === 0 ? {} : { parent: deep[i - 1] })
      deep.push(entity)
    }

    const deepResult = Array.from(getComponentEntityTree(engine, deep[0], Tree))
    expect(deepResult).toHaveLength(5000)
    expect(deepResult[0]).toBe(deep[4999])
    expect(deepResult[4999]).toBe(deep[0])

    // Wide tree of 2000 direct children
    const wideRoot = engine.addEntity()
    Tree.create(wideRoot)
    const wideChildren: Entity[] = []
    for (let i = 0; i < 2000; i++) {
      const child = engine.addEntity()
      Tree.create(child, { parent: wideRoot })
      wideChildren.push(child)
    }

    const wideResult = Array.from(getComponentEntityTree(engine, wideRoot, Tree))
    expect(wideResult).toEqual([...wideChildren, wideRoot])
  })

  it('snapshots the hierarchy at call time so removals during iteration do not truncate traversal', () => {
    const engine = Engine()
    const Transform = components.Transform(engine)

    const root = engine.addEntity()
    const child = engine.addEntity()
    const grandChild = engine.addEntity()
    Transform.create(root)
    Transform.create(child, { parent: root })
    Transform.create(grandChild, { parent: child })

    const removed: Entity[] = []
    for (const ent of getComponentEntityTree(engine, root, Transform)) {
      removed.push(ent)
      engine.removeEntity(ent)
    }

    expect(removed).toEqual([grandChild, child, root])
    expect(Transform.has(root)).toBe(false)
    expect(Transform.has(child)).toBe(false)
    expect(Transform.has(grandChild)).toBe(false)
  })
})

describe('removeEntityWithChildren for network-parented hierarchies', () => {
  it('removes multi-level network hierarchies in preorder and isolates distinct (networkId, entityId) pairs', () => {
    const engine = Engine()
    const Transform = components.Transform(engine)
    const NetworkEntity = components.NetworkEntity(engine)
    const NetworkParent = components.NetworkParent(engine)

    const root = engine.addEntity()
    const childA = engine.addEntity()
    const childB = engine.addEntity()
    const grandA1 = engine.addEntity()
    const otherNetSameEntityId = engine.addEntity()
    const otherNetChild = engine.addEntity()

    for (const e of [root, childA, childB, grandA1, otherNetSameEntityId, otherNetChild]) {
      Transform.create(e)
    }

    // Both roots share network entityId 512, distinguished only by networkId.
    NetworkEntity.create(root, { networkId: 1, entityId: 512 as Entity })
    NetworkEntity.create(childA, { networkId: 1, entityId: 513 as Entity })
    NetworkEntity.create(childB, { networkId: 1, entityId: 514 as Entity })
    NetworkEntity.create(grandA1, { networkId: 1, entityId: 515 as Entity })

    NetworkParent.create(childA, { networkId: 1, entityId: 512 as Entity })
    NetworkParent.create(childB, { networkId: 1, entityId: 512 as Entity })
    NetworkParent.create(grandA1, { networkId: 1, entityId: 513 as Entity })

    NetworkEntity.create(otherNetSameEntityId, { networkId: 2, entityId: 512 as Entity })
    NetworkEntity.create(otherNetChild, { networkId: 2, entityId: 513 as Entity })
    NetworkParent.create(otherNetChild, { networkId: 2, entityId: 512 as Entity })

    const removedOrder: Entity[] = []
    const origRemove = engine.removeEntity.bind(engine)
    const trackingEngine = {
      getEntitiesWith: engine.getEntitiesWith.bind(engine),
      defineComponentFromSchema: engine.defineComponentFromSchema.bind(engine),
      defineComponent: engine.defineComponent.bind(engine),
      removeEntity(ent: Entity) {
        removedOrder.push(ent)
        return origRemove(ent)
      }
    }

    removeEntityWithChildren(trackingEngine, root)

    expect(removedOrder).toEqual([root, childA, grandA1, childB])
    expect(Transform.has(root)).toBe(false)
    expect(Transform.has(childA)).toBe(false)
    expect(Transform.has(childB)).toBe(false)
    expect(Transform.has(grandA1)).toBe(false)

    // The other network's tree with the same numeric entityId must remain untouched.
    expect(Transform.has(otherNetSameEntityId)).toBe(true)
    expect(Transform.has(otherNetChild)).toBe(true)
  })

  it('terminates cleanly on cyclic NetworkParent graphs', () => {
    const engine = Engine()
    const Transform = components.Transform(engine)
    const NetworkEntity = components.NetworkEntity(engine)
    const NetworkParent = components.NetworkParent(engine)

    const a = engine.addEntity()
    const b = engine.addEntity()
    Transform.create(a)
    Transform.create(b)

    NetworkEntity.create(a, { networkId: 7, entityId: 100 as Entity })
    NetworkEntity.create(b, { networkId: 7, entityId: 101 as Entity })
    NetworkParent.create(a, { networkId: 7, entityId: 101 as Entity })
    NetworkParent.create(b, { networkId: 7, entityId: 100 as Entity })

    engine.removeEntityWithChildren(a)

    expect(Transform.has(a)).toBe(false)
    expect(Transform.has(b)).toBe(false)
  })
})
