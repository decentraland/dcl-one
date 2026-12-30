# ADR: The Admin Tools share changes through the scene's multiplayer server

- Status: Proposed
- Date: 2026-12-23

## Context

The Admin Tools smart item lets the admins of a scene choose what its screens show, send announcements, and play or hide smart items. Its clients exchanged those changes with each other over the SDK's `MessageBus`: each client checked the sender against its own copy of the admin list, and a client that arrived asked the others for the current state. A late client had no answer when no admin was running the scene.

The SDK's multiplayer server runs the scene's own code in a process that no player controls. It knows the verified wallet of each message's sender, and it has storage. `MessageBus` goes from player to player, so the server can't check what it carries.

## Decision

The item's script runs on the server and in each player's scene. The server owns the state.

- **Messages.** Players send only to the server and accept only the server's messages (`messages.ts`). An admin's change is a request. It is applied, on that admin's scene too, when the server announces it.
- **Authorization.** The server checks the sender of every request against the scene's admin list. It reads the list from the comms gatekeeper every 5 seconds, and within a second when an admin edits it. One read runs at a time, and a message that asks for another does not replace it, so such messages can't keep a removed admin in. A read with no answer after 20 seconds is given up, its late answer is dropped, and the next one starts. While the gatekeeper does not answer, the last list counts for 5 minutes; after that, and before the first answer, the server refuses every request. A local preview has no admin list, and everybody is an admin there.
- **Screens.** A player's scene can't write a listed screen past those messages: the server refuses its writes to every `core::` component of the screen, such as `VideoPlayer`, `Material`, `Transform` and `VisibilityComponent`, and to its `NetworkEntity` and `NetworkParent`. So an action that moves, hides or changes the look of a listed screen, run in a player's scene, does not reach the other players. The stock screens have no such action. The scene's own server code can still write them. The server also refuses a player's `NetworkEntity` that gives another entity a listed screen's network id: the SDK takes one, and would then send that entity's components to arriving players as the screen's.
- **Only what admins changed.** The server keeps, stores and sends only the fields that an admin changed. The rest stays as the player's scene has it, so a video that a visitor started goes on. The server removes its own copy of each listed `VideoPlayer`, because the SDK sends an arriving player every component the server has on a networked entity, synced or not. Where the item's settings turn the sound off, every client holds its screens at volume 0, with or without a server.
- **Arrival.** A client that arrives sends one empty message, and the server answers it with what admins changed on each screen, the announcement and the hidden items. The client never sends the state its scene loads with, so an admin who arrives changes nothing.
- **Restart.** The server stores what admins changed on the screens in the scene's storage, for the deployment that wrote it. It writes only after a read worked, and what it read fills in what no admin changed since the start. A read or a write with no answer after 20 seconds is given up and made again. Announcements and hidden items end with the server: clients that stayed drop them when they reach the new one, and read the admin list again. A hidden item whose visibility the SDK syncs is the exception: the SDK keeps it.
- **No server yet, or no server any more.** Clients do not fall back to each other. Screens show the published video. The client asks for the server every 2 seconds, without end, so it connects when the server is up and nobody has to reload. The panel shows the state above every tab: waiting for the server with the time so far, reconnecting, no answer after 3 minutes, or not in the scene's room. A press made meanwhile is not sent later; the panel says that it was not done.
- **Admin and ban edits** stay requests that the admin's own client signs. The gatekeeper accepts those only from an admin's wallet and checks them itself.
- **Playing an action** runs once, in the scene of the admin who asked, after the server allows it. What the action changes reaches the others through the smart item's own synced components.

The item takes one function from `@dcl/asset-packs`, `getActionEvents`, because that package runs the actions of the other smart items.

## Alternatives

- **A synced component that the server validates.** A component's version counter starts again when the server restarts, so a client that stayed can hold a newer version than the server and ignore it.
- **The gatekeeper's `/scene-screens`** ([decision](2026-12-09-scene-screens-on-the-server.md)). It accepts writes only from an admin's client, not from the scene's server. Item versions that use it keep it.
- **Keep the exchange between clients as a fallback.** Every client would again decide alone who is an admin, and two sources of state could disagree.

## Consequences

- The scene's own server code finds no `VideoPlayer` on the listed screens.
- A component has one check for all of its entities. The item sets the one of `NetworkEntity`, so it replaces one that the scene's own server code set before, and one set later replaces the item's. The item needs it for as long as the SDK does not compare a player's `NetworkEntity` with the id it was sent under.
- A scene has one Admin Tools item. A second one logs an error and does nothing.
- The item needs an `@dcl/sdk` release that has the multiplayer server, and a scene with `authoritativeMultiplayer`. It cannot ship before that release. That SDK's build must turn the setting on for a scene that uses `@dcl/sdk/network`, as this item does, even where `scene.json` says `false`: the editor writes `false` when it saves a scene that has it off.
- The first player of an empty scene waits for the server to start, from several seconds to a couple of minutes. The scene is usable meanwhile; the Admin Tools are not.
- Hiding a smart item hides it for everybody.
- A player's scene can't delete a listed screen for everybody, as long as the item runs on an SDK whose server asks the scene's checks before it passes on the deletion of an entity. An older server passes it on. A parent of a screen is not guarded: moving it moves the screen.
- The server's check covers what the panel asks for. A smart item's own synced components follow that item's rules.
- The two steps of a [video restart](2026-11-26-toolkit-video-restarts.md) stay on each client; the server sends the command.
- Scenes must take the new version of the item. A deployed scene keeps the version it was built with.
