import type { DeepReadonlyObject, Entity, IEngine, PBVideoPlayer } from '@dcl/sdk/ecs';
import { getActiveVideoStreams } from '~system/CommsApi';
import { screenSrc, setScreen } from './client';
import { getAdminConfig } from './config';
import { state } from './panel';
import {
  CAST_SRC_PREFIX,
  LIVEKIT_STREAM_SRC,
  isVideoUrl,
  videoPlayers,
  videoScreens,
  type RoomSource,
} from './screens';

// What the video tab reads and asks for: which screen is picked, and the changes to it. Every
// change goes to the scene's server, which tells every player (client.ts).

export type MediaSource = 'video-url' | 'dcl-cast' | 'live';
export type ScreenVideo = DeepReadonlyObject<PBVideoPlayer> | undefined;

/** What the URL section's button does. With nothing typed it shows the screen's state, the same on every panel. */
export function urlAction(src: string | undefined, typed: string) {
  if (!src || !isVideoUrl(src)) return 'Activate';
  return typed && typed !== src ? 'Update' : 'Deactivate';
}

/** The screen picked in the tab, and its video player; none while the scene lists no screen that has one. */
export function selectedScreen(engine: IEngine): [Entity, ScreenVideo] | undefined {
  const screen = videoScreens()[state.videoControl.selectedVideoPlayer ?? 0];
  if (!screen) return undefined;
  const video = videoPlayers(engine).getOrNull(screen.entity);
  return video ? [screen.entity, video] : undefined;
}

/** The speaker's track that the selected screen plays; none while it plays the room's stream. */
export function selectedTrack(engine: IEngine): string | undefined {
  const entity = selectedScreen(engine)?.[0];
  const src = entity && screenSrc(entity);
  return src?.startsWith(CAST_SRC_PREFIX) && src !== LIVEKIT_STREAM_SRC ? src : undefined;
}

export const soundDisabled = () => getAdminConfig().videoControl.disableVideoPlayersSound;

/** The commands of one screen. */
export function screenControls(engine: IEngine, entity: Entity) {
  const VideoPlayer = videoPlayers(engine);
  const muted = soundDisabled();
  if (muted && VideoPlayer.getOrNull(entity)?.volume) VideoPlayer.getMutable(entity).volume = 0;

  return {
    play: () => setScreen(entity, { playing: true }),
    pause: () => setScreen(entity, { playing: false }),
    restart: () => setScreen(entity, { restart: true }),
    setVolume: (volume: number) => {
      if (!muted) setScreen(entity, { volume: Math.max(0, Math.min(1, volume)) });
    },
    /** `source`: the section that puts the room's stream on the screen. */
    setSource: (src: string, source?: RoomSource) =>
      setScreen(entity, { src, playing: true, source }),
    setLoop: (loop: boolean) => setScreen(entity, { loop }),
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
