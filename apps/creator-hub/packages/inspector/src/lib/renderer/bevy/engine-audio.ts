import type { EngineWindow } from './console';

/**
 * The editor's master mute for the Bevy engine frame. There is no engine volume command, and volume 0 on AudioSource
 * misses footsteps and VideoPlayer sound, so the mute is applied on the engine host page, where every sound comes out.
 */
export interface EditorAudioControl {
  setMuted(muted: boolean): void;
  isMuted(): boolean;
  stats(): { audioContexts: number; mediaElements: number };
}

export type EditorAudioWindow = EngineWindow & { __editorAudio?: EditorAudioControl };

export function setEngineAudioMuted(engineWindow: EngineWindow, muted: boolean): boolean {
  const control = (engineWindow as EditorAudioWindow).__editorAudio;
  if (!control) return false;
  control.setMuted(muted);
  return true;
}
