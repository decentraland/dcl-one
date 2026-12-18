import { VideoPlayer as SceneVideoPlayer } from '@dcl/sdk/ecs';
import type { DeepReadonlyObject, Entity, IEngine, PBVideoPlayer } from '@dcl/sdk/ecs';
import { getActiveVideoStreams } from '~system/CommsApi';
import { getAdminConfig, state } from '@dcl/asset-packs/dist/admin-toolkit-ui/panel-api';
import { getAdminMessageBus } from '@dcl/asset-packs/dist/admin-toolkit-ui/admin-message-bus';

// What the video tab reads and sends for a screen: which screen is selected, what the admins put on
// it, and the commands that change it. Every change goes through the admin message bus of
// @dcl/asset-packs, which sends it to every player and keeps what each screen plays.

/** A screen's `src` while it plays the scene's Cast room or stream. */
export const LIVEKIT_STREAM_SRC = 'livekit-video://current-stream';
/** Every stream of the Cast room starts with this; one speaker's track is `livekit-video://<sid>`. */
export const CAST_SRC_PREFIX = 'livekit-video://';
const VIDEO_URL_TYPE = 'https://';

export type MediaSource = 'video-url' | 'dcl-cast' | 'live';
export type ScreenVideo = DeepReadonlyObject<PBVideoPlayer> | undefined;

export function isVideoUrl(url: string): boolean {
  return url.startsWith(VIDEO_URL_TYPE);
}

/** What the URL section's button does. With nothing typed it shows the screen's state, the same on every panel. */
export function urlAction(src: string | undefined, typed: string) {
  if (!src || !isVideoUrl(src)) return 'Activate';
  return typed && typed !== src ? 'Update' : 'Deactivate';
}

// The engine's own VideoPlayer component: the one that @dcl/sdk/ecs exports is the scene engine's.
function videoPlayers(engine: IEngine) {
  return engine.getComponent(SceneVideoPlayer.componentId) as typeof SceneVideoPlayer;
}

function videoControlConfig(engine: IEngine) {
  return getAdminConfig(engine).videoControl;
}

/** The screens the scene lists in the item's Video settings. */
export function videoScreens(engine: IEngine) {
  return Array.from(videoControlConfig(engine).videoPlayers ?? []);
}

/** The screen picked in the tab, and its video player; none while the scene lists no screen that has one. */
export function selectedScreen(engine: IEngine): [Entity, ScreenVideo] | undefined {
  const screen = videoScreens(engine)[state.videoControl.selectedVideoPlayer ?? 0];
  if (!screen) return undefined;
  const entity = screen.entity as Entity;
  const video = videoPlayers(engine).getOrNull(entity);
  return video ? [entity, video] : undefined;
}

/**
 * The speaker's track that the selected screen plays; none while it plays the room's stream. Read
 * from the bus: a visitor can write the screen's component.
 */
export function selectedTrack(engine: IEngine): string | undefined {
  const entity = selectedScreen(engine)?.[0];
  const src = entity && getAdminMessageBus().src(entity);
  return src?.startsWith(CAST_SRC_PREFIX) && src !== LIVEKIT_STREAM_SRC ? src : undefined;
}

export function soundDisabled(engine: IEngine): boolean {
  return videoControlConfig(engine).disableVideoPlayersSound;
}

/** The commands of one screen. */
export function screenControls(engine: IEngine, entity: Entity) {
  const VideoPlayer = videoPlayers(engine);
  const bus = getAdminMessageBus();
  const muted = soundDisabled(engine);
  if (muted && VideoPlayer.getOrNull(entity)?.volume) VideoPlayer.getMutable(entity).volume = 0;

  return {
    play: () => bus.emitSetVideo(entity, { playing: true, position: undefined }),
    pause: () => bus.emitSetVideo(entity, { playing: false, position: undefined }),
    restart: () => bus.emitSetVideo(entity, { playing: true, position: 0 }),
    setVolume: (volume: number) => {
      if (muted) return;
      bus.emitSetVideo(entity, { volume: Math.max(0, Math.min(1, volume)), position: undefined });
    },
    /** `source`: the section that puts the room's stream on the screen. */
    setSource: (url: string, source?: 'live' | 'dcl-cast') =>
      bus.emitSetVideo(entity, { src: url, playing: true, source }),
    setLoop: (loop: boolean) => bus.emitSetVideo(entity, { loop, position: undefined }),
  };
}

// ── Timers ─────────────────────────────────────────────────────────────────────

/** Runs `fn` every `ms` milliseconds of scene time until `clearInterval` gets the returned system. */
export function setInterval(engine: IEngine, fn: () => void, ms: number) {
  let elapsed = 0;
  function intervalSystem(dt: number) {
    elapsed += dt;
    if (elapsed * 1000 >= ms) {
      elapsed = 0;
      fn();
    }
  }
  engine.addSystem(intervalSystem);
  return intervalSystem;
}

export function clearInterval(engine: IEngine, system: (dt: number) => void) {
  engine.removeSystem(system);
}

// ── The Cast room's speakers ───────────────────────────────────────────────────

/** One video track of the Cast room, as the speakers dialog lists it. */
export type Track = {
  sid: string;
  identity: string;
  sourceType: number;
  name: string;
  customName: string;
};

export type Speaker = {
  name: string;
  identity: string;
  tracks: Track[];
};

const SOURCE_TYPE_LABELS: Record<number, string> = {
  1: 'Camera',
  2: 'Screen',
  3: 'Presentation',
};

export const sourceLabel = (sourceType: number) => SOURCE_TYPE_LABELS[sourceType] ?? 'Unknown';

export function isPresentationBot(name: string): boolean {
  return name.startsWith('presentation-bot');
}

export function groupTracksBySpeaker(tracks: Track[]): Speaker[] {
  const speakers = new Map<string, Speaker>();
  for (const track of tracks) {
    const speaker = speakers.get(track.name);
    if (speaker) speaker.tracks.push(track);
    else speakers.set(track.name, { name: track.name, identity: track.identity, tracks: [track] });
  }
  return Array.from(speakers.values());
}

type StreamData = { trackSid: string; identity: string; sourceType: number; name?: string };

/** The room's video tracks; none when the explorer answers with no list. */
export async function activeTracks(): Promise<Track[] | undefined> {
  const answer = await getActiveVideoStreams({});
  if (!answer) return undefined;
  // The explorer also sends each stream's display name, which @dcl/sdk 7.36's type leaves out.
  return answer.streams.map((stream: StreamData) => {
    const name = stream.name ?? stream.identity;
    const shown = isPresentationBot(name) ? 'Presentation' : name;
    return {
      sid: stream.trackSid,
      identity: stream.identity,
      sourceType: stream.sourceType,
      name,
      customName: `${shown} - ${sourceLabel(stream.sourceType)}`,
    };
  });
}
