
export type CastSource = "camera" | "microphone" | "screen_share" | "screen_share_audio" | "unknown";

export type StageCandidate = {
  identity: string;
  source: CastSource;
  muted: boolean;
  local: boolean;
};

/** Identities the gatekeeper mints for Cast publishers, as the Bevy explorer classifies them:
 * `stream:<place>:<uuid>` and `presentation-bot:<room>:<uuid>`. */
export function isCastPublisher(identity: string): boolean {
  return identity.startsWith("stream:") || identity.startsWith("presentation-bot:");
}

function rank(c: StageCandidate): number {
  const screen = c.source === "screen_share";
  const cast = isCastPublisher(c.identity);
  if (screen && cast) return 0;
  if (screen) return 1;
  if (cast) return 2;
  return 3;
}

export function pickWatcherStage<T extends StageCandidate>(tracks: readonly T[]): T | null {
  let best: T | null = null;
  for (const t of tracks) {
    if (t.muted || (t.source !== "camera" && t.source !== "screen_share")) continue;
    if (best === null || rank(t) < rank(best)) best = t;
  }
  return best;
}

export function streamerStage<T extends StageCandidate>(tracks: readonly T[]): T[] {
  const own = tracks.filter((t) => t.local && !t.muted);
  return [
    ...own.filter((t) => t.source === "screen_share"),
    ...own.filter((t) => t.source === "camera"),
  ];
}
