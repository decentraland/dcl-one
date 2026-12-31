// All views start on the same press. A slow or missing view must not delay another view's reading.
export type Clock = { now(): number; pause(ms: number): Promise<void> };
export const clock: Clock = { now: Date.now, pause: ms => new Promise(resolve => setTimeout(resolve, ms)) };
export type Probe = { acting?: boolean; page?: import("playwright-core").Page; visibility?: string; name: string; how: string; read(): Promise<boolean | undefined>; alreadyPublished?(): boolean | undefined; openedMyItems?(): number | undefined; observedAt?(): number | undefined; reload?(): Promise<void | "account not ready" | "view not ready"> };
type Interval = { start: number; end: number };

export function elapsed(from: number | null, to: number | null, signing: Interval[]) {
  if (from === null || to === null) return null;
  let cursor = Math.min(from, to);
  const last = Math.max(from, to);
  let cost = 0;
  for (const { start, end } of signing.toSorted((a, b) => a.start - b.start)) {
    cost += Math.max(0, Math.min(last, end) - Math.max(start, cursor));
    cursor = Math.max(cursor, end);
  }
  return (last - Math.min(from, to) - cost) * Math.sign(to - from);
}

export const receiptSeen = (events: { hash: string; at: number }[], hash?: string) =>
  events.filter(e => hash && e.hash.toLowerCase() === hash.toLowerCase()).sort((a, b) => a.at - b.at)[0]?.at ?? null;

export const intervalMs = 400;
export function watchEnded(network: string, elapsedMs: number, stopping: boolean, actingDone: boolean) {
  return stopping || actingDone || elapsedMs >= (network === "Sepolia" ? 9 : 3) * 60_000;
}

export function measureMoments(probes: Probe[], stopping: (probe: Probe) => boolean, time = clock) {
  return Promise.all(probes.map(async probe => {
    let count = 0, maxGapMs = 0;
    let previous: number | undefined;
    let lastMissingAt: number | null = null;
    let reloaded = false;
    let reloadSucceeded: boolean | null = null;
    let afterReloadMs: number | null = null;
    let reloadStatus: string | null = null;
    const result = (at: number | null) => ({
      ...(probe.alreadyPublished?.() ? { alreadyPublished: true } : {}),
      ...(at != null && probe.openedMyItems?.() != null ? { fromMyItemsMs: at - probe.openedMyItems()! } : {}),
      name: probe.name, how: probe.how, at, intervalMs, count, maxGapMs, lastMissingAt,
      visibility: probe.visibility ?? null, background: probe.visibility ? probe.visibility !== "visible" : null,
      upperLimit: at !== null && (lastMissingAt === null || reloaded), reloaded, reloadSucceeded, reloadStatus, afterReloadMs,
      neededReload: at === null ? null : reloaded && lastMissingAt !== null ? true : reloaded ? null : false,
    });
    while (!stopping(probe)) {
      const start = time.now();
      if (previous !== undefined) maxGapMs = Math.max(maxGapMs, start - previous);
      previous = start;
      count++;
      const seen = await probe.read().catch(() => undefined);
      if (stopping(probe)) break;
      if (seen) return result(probe.observedAt?.() ?? time.now());
      if (seen === false) lastMissingAt = time.now();
      await time.pause(Math.max(1, intervalMs - (time.now() - start)));
    }
    if (!probe.reload) return result(probe.observedAt?.() ?? null);
    reloaded = true;
    try { reloadStatus = await probe.reload() ?? "loaded"; } catch (error) {
      reloadStatus = error instanceof Error && error.name === "TimeoutError" ? "navigation timed out" : "navigation failed";
      reloadSucceeded = false;
      return result(null);
    }
    reloadSucceeded = true;
    const opened = time.now();
    const until = opened + 12_000;
    // Keep the last live absence separate from the time the fresh document takes to fill in.
    while (time.now() < until) {
      const start = time.now();
      count++;
      const seen = await probe.read().catch(() => undefined);
      const now = time.now();
      if (seen && now <= until) {
        reloadStatus = "change seen";
        afterReloadMs = now - opened;
        return result(now);
      }
      if (now >= until) break;
      await time.pause(Math.min(until - now, Math.max(1, intervalMs - (now - start))));
    }
    if (reloadStatus === "loaded") reloadStatus = "loaded, change not seen";
    afterReloadMs = time.now() - opened;
    return result(null);
  }));
}

export type Operation = "buy" | "transfer" | "accept" | "sell" | "change price" | "remove" | "offer" | "cancel offer" | "rent";
type Moment = Awaited<ReturnType<typeof measureMoments>>[number];
export type Measurement = {
  visitor?: import("./fresh-visitor.mts").Visitor;
  operation: Operation; network: string; siteCommit: string; environment: "local" | "DEV";
  instantBlocks: boolean | null; date: string; press: number; receipt: number | null; blockTime: string | null;
  signingMs: number; moments: (Moment & { notSeenByMs: number | null; fromPressMs: number | null; fromReceiptMs: number | null })[];
};
