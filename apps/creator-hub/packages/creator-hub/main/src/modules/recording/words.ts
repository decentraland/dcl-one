import type { TranscriptWord } from '/shared/types/recording';

import type { SpeechRegion } from './vad';

export type Region = SpeechRegion & { segment: number };

const WHISPER_PADS_EVERY_CLIP_TO_MS = 30_000;
const MERGE_GAP_MS = 2000;

export function toWindows(
  regions: SpeechRegion[],
  maxWindowMs = WHISPER_PADS_EVERY_CLIP_TO_MS,
): Region[] {
  const windows: Region[] = [];
  for (const region of regions) {
    const last = windows[windows.length - 1];
    if (last && region.start - last.end <= MERGE_GAP_MS && region.end - last.start <= maxWindowMs) {
      last.end = region.end;
      continue;
    }
    windows.push({ start: region.start, end: region.end, segment: windows.length });
  }
  return windows;
}

export type WhisperSegment = { t0: number; t1: number; text: string };

export function toWords(region: Region, segments: WhisperSegment[]): TranscriptWord[] {
  return segments.map(segment => ({
    start: region.start + segment.t0,
    end: Math.min(region.end, region.start + segment.t1),
    text: segment.text,
    segment: region.segment,
  }));
}

export class TranscriptCutShort extends Error {
  constructor(readonly words: TranscriptWord[]) {
    super('Transcription stopped at the time limit.');
    this.name = 'TranscriptCutShort';
  }
}
