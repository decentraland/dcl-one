export const RECORDED_EVENT_KINDS = [
  'click',
  'dblclick',
  'contextmenu',
  'component',
  'dialog',
  'entity',
  'hover',
  'input',
  'key',
  'menu',
  'mode',
  'panel',
  'player',
  'scene-click',
  'scene-appear',
  'scene-remove',
  'scroll',
  'select',
  'setting',
  'viewport-hover',
] as const;

export type RecordedEventKind = (typeof RECORDED_EVENT_KINDS)[number];

export type RecordedEvent = {
  t: number;
  kind: RecordedEventKind;
  text: string;
  label?: string;
  entity?: { id: number; name?: string };
  area?: string;
  x?: number;
  y?: number;
};

export const HOVER_EVENT_KINDS: ReadonlySet<RecordedEventKind> = new Set([
  'viewport-hover',
  'hover',
  'player',
]);

export const SCENE_EVENT_KINDS: ReadonlySet<RecordedEventKind> = new Set([
  'scene-appear',
  'scene-remove',
]);

export function isRecordedAction(kind: RecordedEventKind): boolean {
  return !HOVER_EVENT_KINDS.has(kind) && !SCENE_EVENT_KINDS.has(kind);
}

export function formatRecordingDuration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

// A word from the transcript, in ms from the start of the audio. `segment` is the stretch of
// speech it was transcribed in; a new stretch always starts a new utterance.
export type TranscriptWord = { start: number; end: number; text: string; segment?: number };

export type RecordingToolsStatus =
  | { state: 'ready' }
  | { state: 'missing'; downloadMb: number }
  | { state: 'installing'; message: string; percent?: number }
  | { state: 'unsupported'; reason: string };

export type RecordingStartResult = { sessionId: string };

export type RecordingResult = {
  sessionId: string;
  dir: string;
  durationMs: number;
  transcript: string;
  actionCount: number;
  context: string;
  /** Set when the audio could not be transcribed; the timeline still has every action. */
  transcriptionError?: string;
  /** Set when the user chose to send without waiting for the transcript. */
  transcriptionSkipped?: boolean;
};

// Fire-and-forget channels (ipcRenderer.send): audio chunks and event batches arrive many times
// a second, and the generic `handle` wrapper logs every argument to the app log — a privacy and
// size problem for raw audio and a log of the user's actions.
export const RECORDING_AUDIO_CHANNEL = 'recording.audio';
export const RECORDING_EVENTS_CHANNEL = 'recording.events';
export const RECORDING_TOOLS_PROGRESS_EVENT = 'recording.toolsProgress';

export const RECORDING_SAMPLE_RATE = 16_000;

// Recording stops itself at this length (~19 MB of WAV, a few thousand words at most), keeping stop() and SESSION.md small. Main drops audio past it as a backstop.
export const MAX_RECORDING_MS = 10 * 60_000;

export const RECORDING_RETENTION_DAYS = 30;

export const TRANSCRIBE_JOB_FILE_ENV = 'TRANSCRIBE_JOB_FILE';

export type TranscribeWorkerJob = {
  modelPath: string;
  wavPath: string;
  resultPath: string;
  language: string;
  prompt?: string;
  /** Silero VAD model; without it the worker falls back to its own loudness detection. */
  vadModelPath?: string;
};

export type TranscribeWorkerResult = { words: TranscriptWord[] } | { error: string };
