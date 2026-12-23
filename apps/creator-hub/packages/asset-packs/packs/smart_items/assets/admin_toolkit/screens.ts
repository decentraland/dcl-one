import { SyncComponents, VideoPlayer as SceneVideoPlayer } from '@dcl/sdk/ecs';
import type { Entity, IEngine } from '@dcl/sdk/ecs';
import { getAdminConfig } from './config';

// What the server and the players' scenes both need to know about the screens in the item's Video
// settings.

/** A screen's `src` while it plays the scene's Cast room or stream. */
export const LIVEKIT_STREAM_SRC = 'livekit-video://current-stream';
/** Every stream of the Cast room starts with this; one speaker's track is `livekit-video://<sid>`. */
export const CAST_SRC_PREFIX = 'livekit-video://';
const VIDEO_URL_TYPE = 'https://';

export const isVideoUrl = (url: string) => url.startsWith(VIDEO_URL_TYPE);

/** The section of the panel that put the room's stream on a screen: its `src` is the same for both. */
export type RoomSource = 'live' | 'dcl-cast';
export const parseRoomSource = (value: unknown): RoomSource | undefined =>
  value === 'live' || value === 'dcl-cast' ? value : undefined;

/** What a screen shows, as the server keeps it. */
export type Screen = {
  src: string;
  source?: RoomSource;
  playing?: boolean;
  volume?: number;
  loop?: boolean;
};

/** What the admins changed on a screen. A new `src` comes with its `source`, which may be none. */
export type ScreenChange = Partial<Screen>;

/** The fields that a message or a stored record sets. */
export function screenChange(fields: {
  src?: string;
  source?: unknown;
  playing?: boolean;
  volume?: number;
  loop?: boolean;
}): ScreenChange {
  const { src, source, playing, volume, loop } = fields;
  return {
    ...(src !== undefined && { src, source: parseRoomSource(source) }),
    ...(playing !== undefined && { playing }),
    ...(volume !== undefined && { volume }),
    ...(loop !== undefined && { loop }),
  };
}

/** The item's settings turn the sound of every screen off, for everybody. */
export const soundDisabled = () => getAdminConfig().videoControl.disableVideoPlayersSound;

// The engine's own VideoPlayer component: the one that @dcl/sdk/ecs exports is the scene engine's.
export function videoPlayers(engine: IEngine) {
  return engine.getComponent(SceneVideoPlayer.componentId) as typeof SceneVideoPlayer;
}

/** The screens the scene lists in the item's Video settings. */
export const videoScreens = () => Array.from(getAdminConfig().videoControl.videoPlayers ?? []);

type VideoScreenComponent = { getOrNull(entity: Entity): { defaultURL?: string } | null };

/**
 * What every screen shows before an admin changes it: the URL the scene was published with, from
 * the `asset-packs::VideoScreen` component. Never from `VideoPlayer.src`, which a visitor can write.
 */
export function publishedScreens(engine: IEngine): Map<Entity, Screen> {
  const VideoPlayer = videoPlayers(engine);
  const VideoScreen = engine.getComponentOrNull(
    'asset-packs::VideoScreen',
  ) as unknown as VideoScreenComponent | null;
  const screens = new Map<Entity, Screen>();
  for (const { entity } of videoScreens()) {
    const video = VideoPlayer.getOrNull(entity);
    if (!video) continue;
    const { playing, volume, loop } = video;
    const src = VideoScreen?.getOrNull(entity)?.defaultURL || '';
    screens.set(entity, { src, playing, volume, loop });
  }
  return screens;
}

/**
 * Stops the SDK from syncing the screens' VideoPlayer on its own: only the server's messages change
 * what a screen shows.
 */
export function stopSyncingPlayers(engine: IEngine, entities: Iterable<Entity>) {
  const Sync = engine.getComponent(SyncComponents.componentId) as typeof SyncComponents;
  const { componentId } = videoPlayers(engine);
  for (const entity of entities) {
    const synced = Sync.getOrNull(entity)?.componentIds;
    if (!synced?.includes(componentId)) continue;
    Sync.createOrReplace(entity, { componentIds: synced.filter(id => id !== componentId) });
  }
}
