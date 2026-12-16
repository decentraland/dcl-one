// A time limit for what runs under the account's send lock: a call that hangs would otherwise hold the lock, and every send
// of the account in every tab with it.

export class DeadlineError extends Error {
  override name = "DeadlineError";
  constructor() {
    super("It took too long to answer.");
  }
}

/** `run`'s answer, or a `DeadlineError` after `ms`; its `signal` is then aborted and a late answer is dropped. */
export function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new DeadlineError());
      controller.abort();
    }, ms);
  });
  return Promise.race([run(controller.signal), late]).finally(() => clearTimeout(timer));
}
