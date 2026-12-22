/** How long one chain read may take before it counts as a failed read. */
export const READ_TIMEOUT_MS = 15_000;

/** A wallet or chain read that did not answer in time: the step waiting on it went no further. */
export class ReadTimeoutError extends Error {
  override name = "ReadTimeoutError";
  constructor() {
    super("Your wallet or the network took too long to answer, so this step was not sent. Try again in a moment.");
  }
}

/** `read`, or a ReadTimeoutError once `ms` have passed without an answer (the read itself is left to finish). */
export function bounded<T>(read: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadTimeoutError()), ms);
  });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

/**
 * Reads that share `totalMs` in all, so a node that stops answering holds what waits on them for about that long, not for
 * every try. `capped` waits at most `readMs` and what is left, and at least a millisecond. `whole` waits its whole `readMs`
 * whatever is left, for a read that one already answered depends on, so a slow but working node isn't cut short there;
 * it is charged all the same, and can run one `readMs` past `totalMs`: the most it holds is about `totalMs + readMs`, plus
 * the caller's gaps. `spent()` says the time is gone.
 */
export function readBudget(totalMs: number, readMs: number) {
  let left = totalMs;
  const charged = async <T>(answer: Promise<T>, ms: number): Promise<T> => {
    const start = Date.now();
    try {
      return await bounded(answer, ms);
    } finally {
      left -= Date.now() - start;
    }
  };
  return {
    capped: <T>(answer: Promise<T>) => charged(answer, Math.max(1, Math.min(readMs, left))),
    whole: <T>(answer: Promise<T>) => charged(answer, readMs),
    spent: () => left <= 0,
  };
}
