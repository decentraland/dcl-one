import { Schemas } from '@dcl/sdk/ecs';
import { registerMessages } from '@dcl/sdk/network';

// The messages between the panel of an admin, every player's scene and the scene's multiplayer
// server. Players send only to the server, and take only what the server sends. No message goes from
// one player to another.

const messages = {
  // ── To the server ────────────────────────────────────────────────────────────

  /** Any player, as they arrive: what do the screens show, and is there an announcement? */
  'adminTools:hello': Schemas.Map({}),
  /** An admin changes a screen. Only what they changed is set. */
  'adminTools:setScreen': Schemas.Map({
    entity: Schemas.Entity,
    src: Schemas.Optional(Schemas.String),
    /** With a `src` that is the room's stream: the section of the panel that chose it. */
    source: Schemas.Optional(Schemas.String),
    playing: Schemas.Optional(Schemas.Boolean),
    volume: Schemas.Optional(Schemas.Float),
    loop: Schemas.Optional(Schemas.Boolean),
    /** Play again from the start. */
    restart: Schemas.Optional(Schemas.Boolean),
  }),
  /** An admin sends an announcement; with no text, they clear it. */
  'adminTools:announce': Schemas.Map({ text: Schemas.String, author: Schemas.String }),
  /** An admin plays an action of a smart item. */
  'adminTools:playAction': Schemas.Map({ entity: Schemas.Entity, action: Schemas.String }),
  /** An admin shows or hides a smart item. */
  'adminTools:setVisible': Schemas.Map({ entity: Schemas.Entity, visible: Schemas.Boolean }),
  /** An admin added or removed an admin: read the list now. */
  'adminTools:adminsEdited': Schemas.Map({}),

  // ── From the server ──────────────────────────────────────────────────────────

  /** The server is ready, or started again: say hello. */
  'adminTools:started': Schemas.Map({}),
  /** Everything after a hello was sent. */
  'adminTools:welcome': Schemas.Map({}),
  /** What an admin changed on a screen. What isn't set stays as it is. */
  'adminTools:screen': Schemas.Map({
    entity: Schemas.Entity,
    src: Schemas.Optional(Schemas.String),
    source: Schemas.Optional(Schemas.String),
    playing: Schemas.Optional(Schemas.Boolean),
    volume: Schemas.Optional(Schemas.Float),
    loop: Schemas.Optional(Schemas.Boolean),
    restart: Schemas.Boolean,
    /** This is all that admins changed on the screen: the rest is as the scene was published. */
    whole: Schemas.Boolean,
  }),
  /** The announcement; with no text, there is none. */
  'adminTools:announcement': Schemas.Map({
    id: Schemas.String,
    text: Schemas.String,
    author: Schemas.String,
  }),
  /** Whether an admin hid a smart item. */
  'adminTools:visible': Schemas.Map({ entity: Schemas.Entity, visible: Schemas.Boolean }),
  /** To the admin who asked: play this action. */
  'adminTools:runAction': Schemas.Map({ entity: Schemas.Entity, action: Schemas.String }),
  /** To the admins, and to who stopped being one: the admin list changed. */
  'adminTools:adminsChanged': Schemas.Map({}),
  /** To who asked: why the server did not do it. */
  'adminTools:refused': Schemas.Map({ reason: Schemas.String }),
};

export const room = registerMessages(messages);

type Messages = typeof messages;
export type MessageName = keyof Messages;
export type MessageOf<K extends MessageName> = ReturnType<Messages[K]['deserialize']>;
