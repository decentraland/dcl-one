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
