## Mapping syncronized Entities
How this works ?
We create a new component created NetworkEntity.
This network component consists in the id of the entity that was created in that client, and the networkId is the user address converted to a number. So its kind of the unique user id in a int64 format.

type NetwokEntity = { entityId: Entity; networkId: number }

We also introduce a new kind of messages that are going to be sent through the wire, and that the SDK knows how to read.
PutNetworkComponent message.
This message is the same as the PUT_COMPONENT BUT! with the difference that we are sending always the NetworkEntity mapping.
So this message will not have the local entityId, it will always send the NetworkEntity component associated to the entity.
PUT_NETWORK_MESSAGE = { networkId: networkEntity.networkId, entityId: networkEntity.entityId, data: Uint8Array }
So this way, every client has the internal mapping.
Once you receive a network message, you iterate the NetworkEntity component to find the one that has the same entityId and networkId. The entity with that component is the entity that the network is talking about.
When you change a component of that entity, we do the same. We look for the networkEntity and create a PutNetwork message with the NetworkEntity values.

## Syncronize Entities that are created in every client (Main Function)

enum Entities {
  HOUSE = 1,
  DOOR = 2
}
Same entity for all clients.

This is usefull when you have static entities that are created on every client, and you want to syncronize something about them.
For example a door of a house. You want every client to create the same door.
We use the Entities enum to tag the entity with an unique identifier, so every client knows which entity you are modifying, no matter the order they are created
This is used for code that is being executed on every client, and you want to sync some component about it. If you dont tag them, you can't be sure that both clients are talking about the same entity.
Maybe for client A the door is the entity 512, but for client B its 513, and you will have some missmatch there.
i.e.
const houseEntity = engine.addEntity()
syncEntity(houseEntity, [Transform.componentId], Entities.HOUSE)

If we dont use the SyncStaticEntities for static models like the house. Then each client will create a new House, and that House will be replicated on every client. So if you have 10 clients, you will have 10 houses being syncronized.
That's why we use the SyncStaticEntities identifier for things that you want to be created only once, and can syncronized if some component changed.


## Syncronize RUNTIME/DYNAMIC entities
This are entities that are created on a client after some interaction, and you want to replicate them on all the other clients.
The client that runs this code will create an UNIQUE entity and will be sent to the others.

For example bullets of a gun. Every client will have their own bullets, and every time they shot the gun a new entity (bullet) will be created and replicated on every client.
Another example could be the spawn cubes. Every client that spawns a cube, will spawn an unique cube, and will be replicated on the others.
All this examples have the same pattern, code that is being executed in only one client, and need to be syncronize on the other ones.

function onShoot() {
 const bullet = engine.addEntity()
 Transform.create(bullet, {})
 Material.create(bullet, {})
 syncEntity(bullet, [Transform.componentId, Material.componentId])
}

## Syncronizing Transform Issue
Let me tell you a sad story about syncronizing Transforms with different entities ids in each client
Scene wants to sync a door. (SyncEntities.Door & SyncEntities.ParentDoor).
We have clients A & B, and both creates the door in the main function.
Both clients knows that are the same door because we use the SyncEntities enum to map this entity.

A creates sync entity 512 (parent)
 const parent = engine.addEntity() // 512
 syncEntity(parent, [Transform.componentId], SyncEntities.ParentDoor)
A creates sync entity 513 (child)
 const child = engine.addEntity() // 513
 Transform.create({ parent, position: {} })
 syncEntity(child, [Transform.componentId], SyncEntities.ChildDoor)


Client B does the same but the entities, we dont know why, result in diff order. (Maybe a race condition)
B creates sync entity 513 (parent)
 const parent = engine.addEntity() // 513
 syncEntity(parent, [Transform.componentId], SyncEntities.ParentDoor)
B creates sync entity 514 (child)
 const child = engine.addEntity() // 514
 Transform.create({ parent, position: {} })
 syncEntity(child, [Transform.componentId], SyncEntities.ChildDoor)

So now client A & B had different raw data for the Transform component, because they have different parents.
Meaning that we have an inconsistent CRDT State between two clients.
So if there is a new message comming from client C we could have conflicts for client A but maybe not for client B.

Same problem would happen if a client after some interaction (i.e. a bullet) creates an entity with a parent. For the client A this could be { parent: 515, child: 516 } but for another user those entities are not going to be the same ones.

Solution 1:
 What if we introduce a new ParentNetwork component.
 This ParentNetwork will be in charge of syncronizing the parenting. If we have ParentNetwork then we should always ignore the Transform.parent property.
 The ParentNetwork will have both entityId and networkId such as the PutNetworkMessage so we can map the entity in every client.

 ParentNetwork.Schema = { entityId: Entity; networkId: number }.

 Being the networkId the id of the user that owns that parent entity, and the entityId the parent entityId of the user that creates that entity.
 So with this two values, we cant map the real parent entity id on every client.

 ```ts
 import { syncEntity, parentEntity } from '@dcl/sdk/network'
 const parentEntity = engine.addEntity()
 Transform.create(parentEntity, { position: somePosition })
 syncEntity(parent, Transform.componentId)
 const childEntity: Entity = engine.addEntity()
 syncEntity(childEntity, Transform.componentId)

 // create parentNetwork component. This maybe could be done in a system and use the original parent. TBD
 parentEntity(childEntity, parentEntity)
 ```
 Every client will know how to map this entity because the ParentNetwork has the pointers to the parent entity. But we are still having an issue, the parent is not defined. We need to tell the renderer that the child entity has a parent property.

 So every time we send a Transform component to the renderer, we should update the transform.parent property with the mapped Entity that we fetch from the ParentNetwork.
 if (isTransform(message) && isRendererTransport && ParentNetwork.getOrNull(message.entityId)) {
   // Generate a new transform raw data with the parent property included
 }

 And every time we recieve a message from the renderer, we should remove the parent property to keep consistency in all CRDT state clients.
 if (isTransform(message) && message.type === CrdtMessageType.PUT_COMPONENT && ParentNetwork.has(message.entityId)) {
 transform.parent = null
   // Generate a new transform raw data without the parent property included
 }

 With this approach, all the clients will have the same Transform, so we avoid the inconsistency of crdt's state.
 And when some user wants to update the transform, it has to modify the ParentNetwork and will update both values, the parent & the network.

I think this will work but there are some developer experience issues, like using the `parentEntity(child, parent)` function instead of the transform.parent.
This could end up with a lot of unexepcted issues/bugs. Maybe we can have a system that iterates over every syncronized entity and when the transform.parent changes, add the parentEntity function automatically.
First I wanna try to implement all of this and then came up with this approach to avoid inconsistencies

## Scene server closing

Subscribe in server or client scene code to stop starting new rounds or show a countdown.

```ts
import { onServerClosing } from '@dcl/sdk/network'

const unsubscribe = onServerClosing(({ reason, deadlineMs }) => {
  const seconds = Math.ceil((deadlineMs - Date.now()) / 1000)
  console.log(`Scene server closing for ${reason} in ${seconds} seconds`)
})

// Call unsubscribe() when the scene no longer needs the listener.
```

The reason is `shutdown` or `redeploy`. The deadline is a Unix timestamp in milliseconds on the local clock.
The server reports its shutdown deadline. Clients add the remaining time at send to their local time
at receipt so clock differences do not distort the countdown. Network delay can make the estimate
late. Retries preserve the first estimate and cannot restart an expired countdown.
The server queues the broadcast immediately and calls listeners at the start of the next transport tick,
after the renderer has had a chance to send the notice. Clients call listeners on receipt.
Once listeners have been notified, new listeners receive the current notice synchronously until the deadline.
The SDK does not wait for promises returned by listeners.
Clients ignore retries of the last 32 accepted notices in the room, including after expiry. Disconnecting or changing rooms or realms clears the client copy.
If a replacement server uses the same room and identity without a visible disconnect,
the client can replay the previous notice until its deadline or a new notice arrives.
To recover from dropped packets the server retries before regular sync traffic on ticks
one and five seconds after the initial broadcast, while the deadline is still in the future.
A delayed tick combines any missed retries into a single send. Delivery is best effort. The callback cannot delay shutdown, and a crash can occur without warning.

The server reads the optional `serverClosing` field of the local `sendBinary` response.
It hands the broadcast to the runtime before invoking scene listeners and includes a targeted copy when a peer requests state.
Clients accept message type 10 only from `authoritative-server`. The 13-byte payload contains a reason byte
(1 for shutdown, 2 for redeploy), the server deadline as a little-endian Float64 and the remaining
milliseconds as a little-endian Uint32. The remaining time must be between 1 and 60,000 milliseconds.
Clients also accept nine-byte packets without the remaining time, which require synchronized clocks.

## Rejoining an authoritative server

```ts
import { onServerDisconnected, onServerReady } from '@dcl/sdk/network'

onServerDisconnected(() => {
  pauseInputs()
  showReconnecting()
})
onServerReady(() => {
  hideReconnecting()
  resumeInputs()
})
```

These scene functions control input and UI. Ready fires after the first complete snapshot
and again after recovery. The server announces its execution ID and broadcast sequence
every two seconds. Eight seconds of silence, a sequence gap or a new execution triggers
a fresh request, even while the player stays connected to the room. A stalled scene
can also cause a timeout. Elapsed time uses scene updates.

Both ends need the updated SDK for these callbacks. Legacy peers retain their original
state exchange. A four-byte request ID opts into numbered replies. The receiver retains
up to 512 parts and 4096 intervening changes within an 8 MiB budget. Incomplete transfers
retry after two seconds without a new part. A scene exceeding these limits cannot become ready.
Recovery replaces previously received network state and preserves client-only entities.
It does not migrate players across deployments or persist game progress.
