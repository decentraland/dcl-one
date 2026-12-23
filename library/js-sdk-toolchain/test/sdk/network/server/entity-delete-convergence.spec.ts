import type { IEngine } from '../../../../packages/@dcl/ecs/src/engine'
import { Engine } from '../../../../packages/@dcl/ecs/src/engine'
import type { Entity } from '../../../../packages/@dcl/ecs/src/engine/entity'
import { EntityState, EntityUtils } from '../../../../packages/@dcl/ecs/src/engine/entity'
import { engine as sdkEngine, RealmInfo } from '../../../../packages/@dcl/ecs/dist'
import * as components from '../../../../packages/@dcl/ecs/src/components'
import { addSyncTransport, AUTH_SERVER_PEER_ID } from '../../../../packages/@dcl/sdk/network/message-bus-sync'
import { CommsMessage, encodeString } from '../../../../packages/@dcl/sdk/network/binary-message-bus'

import { ReadWriteByteBuffer } from '../../../../packages/@dcl/ecs/src/serialization/ByteBuffer'
import { DeleteEntityNetwork } from '../../../../packages/@dcl/ecs/src/serialization/crdt/network/deleteEntityNetwork'

type Peer = {
  address: string
  engine: IEngine
  inbox: Uint8Array[]
  Transform: ReturnType<typeof components.Transform>
  NetworkEntity: ReturnType<typeof components.NetworkEntity>
  NetworkParent: ReturnType<typeof components.NetworkParent>
  SyncComponents: ReturnType<typeof components.SyncComponents>
  UiText: ReturnType<typeof components.UiText>
  syncEntity: ReturnType<typeof addSyncTransport>['syncEntity']
  getParent: ReturnType<typeof addSyncTransport>['getParent']
}

describe('when a client requests deletion through its synchronization transport', () => {
  let peers: Peer[]
  let requester: Peer
  let server: Peer
  let observer: Peer
  let requesterEntity: Entity
  let serverEntity: Entity
  let observerEntity: Entity
  let requesterChild: Entity
  let serverChild: Entity
  let localChild: Entity
  let localValue: ReturnType<Peer['UiText']['getMutable']>
  let transformValue: ReturnType<Peer['Transform']['getMutable']>
  let networkValue: ReturnType<Peer['NetworkEntity']['getMutable']>
  let onTransformChange: jest.Mock
  let allowDeletion: boolean
  let deliverToServer: boolean
  let dropServerResponse: boolean
  let serverMessages: Uint8Array[]
  let serverRecipients: string[][]
  let removalRequests: number

  // The transport reads RealmInfo from the SDK's own engine, so one change tells every peer. A client
  // then asks the server for the state, and is in sync once it has it.
  async function joinRoom(): Promise<void> {
    RealmInfo.createOrReplace(sdkEngine.RootEntity, {
      baseUrl: '',
      realmName: '',
      networkId: 1,
      commsAdapter: '',
      isPreview: false,
      isConnectedSceneRoom: true
    })
    await sdkEngine.update(0)
    await tick()
  }

  function createPeer(address: string): Peer {
    const engine = Engine(undefined, { authoritativePuts: true })
    const peer = {
      address,
      engine,
      inbox: [],
      Transform: components.Transform(engine),
      NetworkEntity: components.NetworkEntity(engine),
      NetworkParent: components.NetworkParent(engine),
      SyncComponents: components.SyncComponents(engine),
      UiText: components.UiText(engine)
    } as Peer
    const { syncEntity, getParent } = addSyncTransport(
      engine,
      async (message) => {
        for (const packet of message.peerData ?? []) {
          for (const data of packet.data ?? []) {
            if (peer === server) {
              serverMessages.push(data)
              serverRecipients.push(packet.address)
            } else if (packet.address.includes(AUTH_SERVER_PEER_ID) && data[0] === CommsMessage.CRDT) {
              removalRequests++
            }
            const sender = encodeString(address)
            const framed = new Uint8Array(1 + sender.length + data.length)
            framed[0] = sender.length
            framed.set(sender, 1)
            framed.set(data, 1 + sender.length)
            for (const recipient of peers) {
              if (recipient === peer || (packet.address.length && !packet.address.includes(recipient.address))) continue
              if (dropServerResponse && peer === server && recipient === requester) continue
              recipient.inbox.push(framed)
            }
          }
        }
        return { data: peer === server && !deliverToServer ? [] : peer.inbox.splice(0) }
      },
      async () => ({ data: { userId: address, version: 1, displayName: address, hasConnectedWeb3: true } }),
      async () => ({ isServer: address === AUTH_SERVER_PEER_ID }),
      address
    )
    Object.assign(peer, { syncEntity, getParent })
    peers.push(peer)
    return peer
  }

  function findEntity(peer: Peer, networkEntityId: number, networkId: number = 7): Entity {
    const entity = Array.from(peer.engine.getEntitiesWith(peer.NetworkEntity, peer.Transform)).find(
      ([, network]) => network.networkId === networkId && network.entityId === networkEntityId
    )
    if (!entity) throw new Error(`Missing network entity ${networkEntityId} on ${peer.address}`)
    return entity[0]
  }

  async function tick(count: number = 6): Promise<void> {
    for (let frame = 0; frame < count; frame++) {
      for (const peer of peers) await peer.engine.update(0.1)
    }
  }

  beforeEach(async () => {
    peers = []
    serverMessages = []
    serverRecipients = []
    removalRequests = 0
    allowDeletion = false
    deliverToServer = true
    dropServerResponse = false
    requester = createPeer('requester')
    server = createPeer(AUTH_SERVER_PEER_ID)
    observer = createPeer('observer')
    requester.engine.addEntity()
    observer.engine.addEntity()
    observer.engine.addEntity()
    await tick(2)
    await joinRoom()

    serverEntity = server.engine.addEntity()
    server.Transform.create(serverEntity, { position: { x: 4, y: 5, z: 6 } })
    server.NetworkEntity.create(serverEntity, { networkId: 7, entityId: 100 as Entity })
    server.SyncComponents.create(serverEntity, { componentIds: [server.Transform.componentId] })
    serverChild = server.engine.addEntity()
    server.Transform.create(serverChild)
    server.NetworkEntity.create(serverChild, { networkId: 7, entityId: 101 as Entity })
    server.SyncComponents.create(serverChild, { componentIds: [server.Transform.componentId] })
    server.NetworkParent.create(serverChild, { networkId: 7, entityId: 100 as Entity })
    await tick()
    requesterEntity = findEntity(requester, 100)
    observerEntity = findEntity(observer, 100)
    requesterChild = findEntity(requester, 101)
    requester.UiText.create(requesterEntity, { value: 'local interaction state' })
    localChild = requester.engine.addEntity()
    requester.Transform.create(localChild, { parent: requesterEntity })
    await tick()
    localValue = requester.UiText.getMutable(requesterEntity)
    transformValue = requester.Transform.getMutable(requesterEntity)
    networkValue = requester.NetworkEntity.getMutable(requesterEntity)
    onTransformChange = jest.fn()
    requester.Transform.onChange(requesterEntity, onTransformChange)
    server.Transform.validateBeforeChange(({ newValue }) => newValue !== undefined || allowDeletion)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    peers.length = 0
  })

  describe('and the server rejects the request', () => {
    beforeEach(async () => {
      requester.engine.removeEntity(requesterEntity)
      await tick()
    })

    it('should keep the original entity alive on every participant', () => {
      expect([
        requester.engine.getEntityState(requesterEntity),
        server.engine.getEntityState(serverEntity),
        observer.engine.getEntityState(observerEntity)
      ]).toEqual([EntityState.UsedEntity, EntityState.UsedEntity, EntityState.UsedEntity])
    })

    it('should retain the same component objects and local-only state', () => {
      expect(requester.Transform.getMutable(requesterEntity)).toBe(transformValue)
      expect(requester.NetworkEntity.getMutable(requesterEntity)).toBe(networkValue)
      expect(requester.UiText.getMutable(requesterEntity)).toBe(localValue)
    })

    it('should retain child references to the original entity', () => {
      expect(requester.Transform.get(localChild).parent).toBe(requesterEntity)
      expect(requester.NetworkParent.get(requesterChild)).toEqual(networkValue)
    })

    it('should not notify component listeners of a deletion', () => {
      expect(onTransformChange).not.toHaveBeenCalledWith(undefined)
    })

    describe('and the server subsequently changes the retained entity', () => {
      beforeEach(async () => {
        server.Transform.getMutable(serverEntity).position.x = 12
        await tick()
      })

      it('should continue notifying the original component listener', () => {
        expect(onTransformChange).toHaveBeenCalledWith(expect.objectContaining({ position: { x: 12, y: 5, z: 6 } }))
      })
    })

    describe('and the scene retries after deletion becomes permitted', () => {
      beforeEach(async () => {
        allowDeletion = true
        requester.engine.removeEntity(requesterEntity)
        await tick(15)
      })

      it('should remove the entity from all participants', () => {
        expect([
          requester.Transform.has(requesterEntity),
          server.Transform.has(serverEntity),
          observer.Transform.has(observerEntity)
        ]).toEqual([false, false, false])
      })
    })
  })

  describe('and the server accepts the request', () => {
    beforeEach(() => {
      allowDeletion = true
      requester.engine.removeEntity(requesterEntity)
    })

    it('should keep the requester state until the authoritative response arrives', () => {
      expect(requester.Transform.getMutable(requesterEntity)).toBe(transformValue)
      expect(requester.UiText.getMutable(requesterEntity)).toBe(localValue)
    })

    describe('and the accepted deletion is delivered', () => {
      beforeEach(async () => {
        await tick()
      })

      it('should remove the entity and local components on every participant', () => {
        expect([
          requester.Transform.has(requesterEntity),
          server.Transform.has(serverEntity),
          observer.Transform.has(observerEntity),
          requester.UiText.has(requesterEntity)
        ]).toEqual([false, false, false, false])
        expect([
          requester.engine.getEntityState(requesterEntity),
          server.engine.getEntityState(serverEntity),
          observer.engine.getEntityState(observerEntity)
        ]).toEqual([EntityState.Removed, EntityState.Removed, EntityState.Removed])
      })
    })
  })

  describe('and server delivery is delayed', () => {
    beforeEach(async () => {
      allowDeletion = true
      deliverToServer = false
      requester.engine.removeEntity(requesterEntity)
      requester.engine.removeEntity(requesterEntity)
      await tick(30)
    })

    it('should retain the same entity and components throughout the delay', () => {
      expect(requester.engine.getEntityState(requesterEntity)).toBe(EntityState.UsedEntity)
      expect(requester.Transform.getMutable(requesterEntity)).toBe(transformValue)
      expect(requester.UiText.getMutable(requesterEntity)).toBe(localValue)
    })

    describe('and the server receives the repeated requests', () => {
      beforeEach(async () => {
        deliverToServer = true
        await tick()
      })

      it('should converge after the server accepts deletion', () => {
        expect([
          requester.Transform.has(requesterEntity),
          server.Transform.has(serverEntity),
          observer.Transform.has(observerEntity)
        ]).toEqual([false, false, false])
      })
    })
  })

  describe('and the client removes an unsynchronized entity', () => {
    beforeEach(() => {
      requester.engine.removeEntity(localChild)
    })

    it('should remove its components immediately', () => {
      expect(requester.Transform.has(localChild)).toBe(false)
    })
  })

  describe('and the authoritative server removes its own entity', () => {
    beforeEach(() => {
      server.engine.removeEntity(serverEntity)
    })

    it('should remove its components immediately', () => {
      expect(server.Transform.has(serverEntity)).toBe(false)
    })
  })

  describe('and the client requests removal with network children', () => {
    beforeEach(async () => {
      requester.engine.removeEntityWithChildren(requesterEntity)
      await tick()
    })

    it('should preserve both entities after their deletion is rejected', () => {
      expect([requester.Transform.has(requesterEntity), requester.Transform.has(requesterChild)]).toEqual([true, true])
    })

    describe('and the client retries after deletion becomes permitted', () => {
      beforeEach(async () => {
        allowDeletion = true
        requester.engine.removeEntityWithChildren(requesterEntity)
        await tick(15)
      })

      it('should remove both entities after the server accepts them', () => {
        expect([
          requester.Transform.has(requesterEntity),
          requester.Transform.has(requesterChild),
          server.Transform.has(serverEntity),
          server.Transform.has(serverChild)
        ]).toEqual([false, false, false, false])
      })
    })
  })

  describe('and the client creates, synchronizes, and removes an entity in one tick', () => {
    let newEntity: Entity

    beforeEach(async () => {
      allowDeletion = true
      newEntity = requester.engine.addEntity()
      requester.Transform.create(newEntity, { position: { x: 1, y: 2, z: 3 } })
      requester.NetworkEntity.create(newEntity, { networkId: 7, entityId: 102 as Entity })
      requester.SyncComponents.create(newEntity, { componentIds: [requester.Transform.componentId] })
      requester.engine.removeEntity(newEntity)
      await tick()
    })

    it('should announce the entity before processing its deletion', () => {
      expect(requester.Transform.has(newEntity)).toBe(false)
      expect(
        Array.from(server.engine.getEntitiesWith(server.NetworkEntity)).some(([, network]) => network.entityId === 102)
      ).toBe(false)
      expect(
        Array.from(observer.engine.getEntitiesWith(observer.NetworkEntity)).some(
          ([, network]) => network.entityId === 102
        )
      ).toBe(false)
    })
  })

  describe('and the client creates and removes a protected entity in one tick', () => {
    let newEntity: Entity

    beforeEach(async () => {
      newEntity = requester.engine.addEntity()
      requester.Transform.create(newEntity, { position: { x: 1, y: 2, z: 3 } })
      requester.NetworkEntity.create(newEntity, { networkId: 7, entityId: 102 as Entity })
      requester.SyncComponents.create(newEntity, { componentIds: [requester.Transform.componentId] })
      requester.engine.removeEntity(newEntity)
      await tick()
    })

    it('should validate the announced components before accepting the deletion', () => {
      expect([
        requester.Transform.has(newEntity),
        Array.from(server.engine.getEntitiesWith(server.NetworkEntity, server.Transform)).some(
          ([, network]) => network.entityId === 102
        ),
        Array.from(observer.engine.getEntitiesWith(observer.NetworkEntity, observer.Transform)).some(
          ([, network]) => network.entityId === 102
        )
      ]).toEqual([true, true, true])
    })
  })

  describe('and the accepted broadcast does not reach the requester', () => {
    beforeEach(async () => {
      allowDeletion = true
      dropServerResponse = true
      requester.engine.removeEntity(requesterEntity)
      await tick()
    })

    it('should retain the requester state while the server and observer have removed theirs', () => {
      expect([
        requester.Transform.has(requesterEntity),
        server.Transform.has(serverEntity),
        observer.Transform.has(observerEntity)
      ]).toEqual([true, false, false])
    })

    describe('and the requester changes the entity before learning about its deletion', () => {
      beforeEach(async () => {
        requester.Transform.getMutable(requesterEntity).position.x = 25
        await tick()
      })

      it('should not resurrect the retired network identity on the server or observer', () => {
        expect([
          Array.from(server.engine.getEntitiesWith(server.NetworkEntity)).some(
            ([, network]) => network.entityId === 100
          ),
          Array.from(observer.engine.getEntitiesWith(observer.NetworkEntity)).some(
            ([, network]) => network.entityId === 100
          )
        ]).toEqual([false, false])
      })
    })

    describe('and the client creates a newer version of the retired network entity', () => {
      let newEntity: Entity
      let newNetworkEntity: Entity

      beforeEach(async () => {
        dropServerResponse = false
        newNetworkEntity = EntityUtils.toEntityId(100, 1)
        newEntity = requester.engine.addEntity()
        requester.Transform.create(newEntity, { position: { x: 30, y: 0, z: 0 } })
        requester.NetworkEntity.create(newEntity, { networkId: 7, entityId: newNetworkEntity })
        requester.SyncComponents.create(newEntity, { componentIds: [requester.Transform.componentId] })
        await tick()
      })

      it('should synchronize the newer entity version to the server and observer', () => {
        expect(server.Transform.get(findEntity(server, newNetworkEntity)).position.x).toBe(30)
        expect(observer.Transform.get(findEntity(observer, newNetworkEntity)).position.x).toBe(30)
      })
    })

    describe('and the requester retries after delivery resumes', () => {
      beforeEach(async () => {
        dropServerResponse = false
        requester.engine.removeEntity(requesterEntity)
        await tick(15)
      })

      it('should accept the retry without recreating the deleted entity', () => {
        expect(requester.Transform.has(requesterEntity)).toBe(false)
        expect(
          Array.from(server.engine.getEntitiesWith(server.NetworkEntity)).some(
            ([, network]) => network.entityId === 100
          )
        ).toBe(false)
        expect(
          Array.from(observer.engine.getEntitiesWith(observer.NetworkEntity)).some(
            ([, network]) => network.entityId === 100
          )
        ).toBe(false)
      })
    })
  })

  describe('and a client update races with a server-local deletion', () => {
    beforeEach(async () => {
      dropServerResponse = true
      server.engine.removeEntity(serverEntity)
      requester.Transform.getMutable(requesterEntity).position.x = 25
      await tick()
    })

    it('should not recreate the entity from the late client update', () => {
      expect([
        Array.from(server.engine.getEntitiesWith(server.NetworkEntity, server.Transform)).some(
          ([, network]) => network.entityId === 100
        ),
        Array.from(observer.engine.getEntitiesWith(observer.NetworkEntity, observer.Transform)).some(
          ([, network]) => network.entityId === 100
        )
      ]).toEqual([false, false])
    })
  })

  describe('and a client that is not in sync with the server yet removes a synced entity', () => {
    let startingPeer: Peer
    let startingEntity: Entity

    beforeEach(async () => {
      startingPeer = createPeer('starting-client')
      startingEntity = startingPeer.engine.addEntity()
      startingPeer.Transform.create(startingEntity)
      startingPeer.NetworkEntity.create(startingEntity, { networkId: 7, entityId: 100 as Entity })
      startingPeer.SyncComponents.create(startingEntity, { componentIds: [startingPeer.Transform.componentId] })
      await tick()
    })

    it('should remove it there at once, and not for the others when the server refuses', async () => {
      startingPeer.engine.removeEntity(startingEntity)
      expect(startingPeer.Transform.has(startingEntity)).toBe(false)
      await tick()
      expect([server.Transform.has(serverEntity), observer.Transform.has(observerEntity)]).toEqual([true, true])
    })

    it('should bring it back once in sync when the server refused', async () => {
      startingPeer.engine.removeEntity(startingEntity)
      await tick()
      await joinRoom()
      expect(startingPeer.Transform.get(findEntity(startingPeer, 100)).position.x).toBe(4)
    })

    it('should remove it for everybody when the server accepts', async () => {
      allowDeletion = true
      startingPeer.engine.removeEntity(startingEntity)
      await tick()
      expect([server.Transform.has(serverEntity), observer.Transform.has(observerEntity)]).toEqual([false, false])
    })
  })

  describe('and independent shared entity IDs overlap in their low 16 bits', () => {
    let firstSharedEntity: Entity
    let secondSharedEntity: Entity
    let requesterFirstSharedEntity: Entity
    let observerFirstSharedEntity: Entity

    beforeEach(async () => {
      allowDeletion = true
      firstSharedEntity = server.engine.addEntity()
      secondSharedEntity = server.engine.addEntity()
      server.Transform.create(firstSharedEntity)
      server.Transform.create(secondSharedEntity)
      server.NetworkEntity.create(firstSharedEntity, { networkId: 0, entityId: 1 as Entity })
      server.NetworkEntity.create(secondSharedEntity, { networkId: 0, entityId: 65537 as Entity })
      server.SyncComponents.create(firstSharedEntity, { componentIds: [server.Transform.componentId] })
      server.SyncComponents.create(secondSharedEntity, { componentIds: [server.Transform.componentId] })
      await tick()
      requesterFirstSharedEntity = findEntity(requester, 1, 0)
      observerFirstSharedEntity = findEntity(observer, 1, 0)
      requester.engine.removeEntity(findEntity(requester, 65537, 0))
      await tick()
      requester.Transform.getMutable(requesterFirstSharedEntity).position.x = 42
      await tick()
    })

    it('should keep propagating updates to the other shared entity after deletion', () => {
      expect(server.Transform.has(secondSharedEntity)).toBe(false)
      expect(server.Transform.get(firstSharedEntity).position.x).toBe(42)
      expect(observer.Transform.get(observerFirstSharedEntity).position.x).toBe(42)
    })
  })

  describe('and a peer creates and removes a newer version of an entity it may not remove', () => {
    beforeEach(async () => {
      allowDeletion = true
      const decoy = requester.engine.addEntity()
      requester.Transform.create(decoy)
      requester.NetworkEntity.create(decoy, { networkId: 7, entityId: EntityUtils.toEntityId(100, 9) })
      requester.SyncComponents.create(decoy, { componentIds: [requester.Transform.componentId] })
      await tick()
      requester.engine.removeEntity(decoy)
      await tick()
      allowDeletion = false
    })

    it('should keep sending the changes of the entity that is still there', async () => {
      server.Transform.getMutable(serverEntity).position.x = 50
      await tick()
      expect(observer.Transform.get(observerEntity).position.x).toBe(50)
      requester.Transform.getMutable(requesterEntity).position.x = 60
      await tick()
      expect(server.Transform.get(serverEntity).position.x).toBe(60)
    })
  })

  describe('and the id of a removed entity is used again', () => {
    function sync(peer: Peer, networkId: number, entityId: number, x: number): Entity {
      const entity = peer.engine.addEntity()
      peer.Transform.create(entity, { position: { x, y: 0, z: 0 } })
      peer.NetworkEntity.create(entity, { networkId, entityId: entityId as Entity })
      peer.SyncComponents.create(entity, { componentIds: [peer.Transform.componentId] })
      return entity
    }

    beforeEach(() => {
      allowDeletion = true
    })

    it('should sync the new entity of a player who came back', async () => {
      const first = sync(requester, 55, 520, 1)
      await tick()
      requester.engine.removeEntity(first)
      await tick()
      expect(requester.Transform.has(first)).toBe(false)
      peers = peers.filter((peer) => peer !== requester)
      const rejoined = createPeer('requester')
      await tick(2)
      await joinRoom()
      const second = sync(rejoined, 55, 520, 2)
      await tick()
      expect(server.Transform.get(findEntity(server, 520, 55)).position.x).toBe(2)
      expect(observer.Transform.get(findEntity(observer, 520, 55)).position.x).toBe(2)
      rejoined.Transform.getMutable(second).position.x = 3
      await tick()
      expect(observer.Transform.get(findEntity(observer, 520, 55)).position.x).toBe(3)
    })

    it('should sync an enum entity that the server creates again', async () => {
      sync(server, 0, 5, 1)
      await tick()
      requester.engine.removeEntity(findEntity(requester, 5, 0))
      await tick()
      sync(server, 0, 5, 2)
      await tick()
      expect(requester.Transform.get(findEntity(requester, 5, 0)).position.x).toBe(2)
      expect(observer.Transform.get(findEntity(observer, 5, 0)).position.x).toBe(2)
    })

    it.each([0, 6])('should sync an enum entity that the server itself removed %i ticks before', async (ticks) => {
      function create(x: number): Entity {
        const entity = server.engine.addEntity()
        server.Transform.create(entity, { position: { x, y: 0, z: 0 } })
        server.syncEntity(entity, [server.Transform.componentId], 5)
        return entity
      }
      const first = create(1)
      await tick()
      server.engine.removeEntity(first)
      // The entity is released at the end of the tick
      await server.engine.update(0.1)
      await tick(ticks)
      const second = create(2)
      const child = server.engine.addEntity()
      server.NetworkParent.create(child, { networkId: 0, entityId: 5 as Entity })
      expect(server.getParent(child)).toBe(second)
      await tick()
      for (const peer of [requester, observer]) {
        expect(peer.Transform.get(findEntity(peer, 5, 0)).position.x).toBe(2)
      }
      requester.Transform.getMutable(findEntity(requester, 5, 0)).position.x = 3
      await tick()
      expect(observer.Transform.get(findEntity(observer, 5, 0)).position.x).toBe(3)
    })

    it('should sync an enum entity that the server removes and creates in one tick', async () => {
      const first = sync(server, 0, 5, 1)
      await tick()
      server.engine.removeEntity(first)
      sync(server, 0, 5, 2)
      await tick()
      for (const peer of [requester, observer]) {
        expect(peer.Transform.get(findEntity(peer, 5, 0)).position.x).toBe(2)
      }
    })

    it('should sync every one of many entities, over several packets', async () => {
      const ids = Array.from({ length: 300 }, (_, i) => 1000 + i)
      const first = ids.map((id) => sync(requester, 0, id, 1))
      await tick()
      serverMessages = []
      for (const entity of first) requester.engine.removeEntity(entity)
      await tick()
      expect(first.some((entity) => requester.Transform.has(entity))).toBe(false)
      for (const id of ids) sync(requester, 0, id, 2)
      await tick()
      for (const peer of [server, observer]) {
        const arrived = Array.from(peer.engine.getEntitiesWith(peer.NetworkEntity, peer.Transform)).filter(
          ([, network, transform]) => ids.includes(network.entityId) && transform.position.x === 2
        )
        expect(arrived).toHaveLength(ids.length)
      }
    })

    it('should sync an enum entity that another client creates again', async () => {
      sync(server, 0, 5, 1)
      await tick()
      requester.engine.removeEntity(findEntity(requester, 5, 0))
      await tick()
      sync(observer, 0, 5, 2)
      await tick()
      expect(server.Transform.get(findEntity(server, 5, 0)).position.x).toBe(2)
      expect(requester.Transform.get(findEntity(requester, 5, 0)).position.x).toBe(2)
    })

    it('should sync an entity whose id another peer used and removed first', async () => {
      const decoy = sync(observer, 55, 900, 1)
      await tick()
      observer.engine.removeEntity(decoy)
      await tick()
      sync(requester, 55, 900, 2)
      await tick()
      expect(server.Transform.get(findEntity(server, 900, 55)).position.x).toBe(2)
      expect(observer.Transform.get(findEntity(observer, 900, 55)).position.x).toBe(2)
    })

    it('should take any update again once no late one can be on its way', async () => {
      const first = sync(requester, 55, 520, 1)
      await tick()
      dropServerResponse = true
      server.engine.removeEntity(findEntity(server, 520, 55))
      await tick()
      const now = Date.now()
      jest.spyOn(Date, 'now').mockImplementation(() => now + 6000)
      requester.Transform.getMutable(first).position.x = 9
      await tick()
      expect(server.Transform.get(findEntity(server, 520, 55)).position.x).toBe(9)
    })
  })

  describe('and the server was replaced by one that does not know the entity', () => {
    it('should remove the entity on the client that asks', async () => {
      await tick()
      peers = peers.filter((peer) => peer !== server)
      server = createPeer(AUTH_SERVER_PEER_ID)
      await tick(2)
      requester.engine.removeEntity(requesterEntity)
      await tick()
      expect(requester.Transform.has(requesterEntity)).toBe(false)
      expect(observer.Transform.has(observerEntity)).toBe(true)
    })
  })

  describe('and the scene asks for the removal on every frame', () => {
    it('should ask the server once per second', async () => {
      requester.engine.addSystem(() => {
        requester.engine.removeEntity(requesterEntity)
      })
      await tick(25)
      expect(removalRequests).toBe(3)
      allowDeletion = true
      await tick(15)
      expect(requester.Transform.has(requesterEntity)).toBe(false)
    })
  })

  describe('and a peer requests deletion of many unknown network entities', () => {
    let deletion: ReadWriteByteBuffer
    let encodedSender: Uint8Array
    let framedRequest: Uint8Array

    beforeEach(async () => {
      await tick()
      serverMessages = []
      serverRecipients = []
      deletion = new ReadWriteByteBuffer()
      for (let id = 777; id < 1077; id++) DeleteEntityNetwork.write(id as Entity, 7, deletion)
      encodedSender = encodeString(requester.address)
      framedRequest = new Uint8Array(2 + encodedSender.length + deletion.toBinary().length)
      framedRequest[0] = encodedSender.length
      framedRequest.set(encodedSender, 1)
      framedRequest[1 + encodedSender.length] = CommsMessage.CRDT
      framedRequest.set(deletion.toBinary(), 2 + encodedSender.length)
      server.inbox.push(framedRequest)
      await tick()
    })

    it('should tell only the peer that asked, in one packet', () => {
      expect(serverMessages).toHaveLength(1)
      expect(serverRecipients).toEqual([[requester.address]])
    })
  })
})
