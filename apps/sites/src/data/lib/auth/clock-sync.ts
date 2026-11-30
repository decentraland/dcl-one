// from: auth@e081cc6:src/shared/utils/clockSync.ts (the asymmetric tolerance and the fail-open check),
//       src/shared/auth/httpClient.ts (checkHealth: GET /health/live, `{ timestamp }` in milliseconds)
// decentraland/auth is Apache-2.0.
// Whether this device's clock agrees with the sign-in relay's. A signed fetch (ADR-44) carries the device's time, and
// the relay refuses one more than 60 s in its past, so a clock running behind fails every signed request after sign-in
// with nothing to say why. The sign-in page checks once a session is made and warns, as upstream's does.

/** How far the device may lag the server: half the relay's 60 s window, leaving the rest to the request's latency. */
export const MAX_CLOCK_BEHIND_MS = 30 * 1000;
/** How far it may run ahead: a future timestamp isn't refused by the signed-fetch check, so this is upstream's slack. */
export const MAX_CLOCK_AHEAD_MS = 5 * 60 * 1000;

export function isClockSynchronized(serverTimestamp: number, now: number = Date.now()): boolean {
  const drift = now - serverTimestamp; // negative when the device is behind
  return drift >= -MAX_CLOCK_BEHIND_MS && drift <= MAX_CLOCK_AHEAD_MS;
}

/**
 * Asks the relay for its time (`GET <authApiUrl>/health/live`). True when the clocks agree, and also when the check
 * itself can't be made (a network error, a bad answer): it is best-effort, and must never keep a reader from signing in.
 */
export async function checkClockSync(authApiUrl: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${authApiUrl.replace(/\/+$/, "")}/health/live`, {
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return true;
    const body = (await res.json().catch(() => null)) as { timestamp?: unknown } | null;
    return typeof body?.timestamp === "number" && Number.isFinite(body.timestamp) ? isClockSynchronized(body.timestamp) : true;
  } catch {
    return true;
  }
}
