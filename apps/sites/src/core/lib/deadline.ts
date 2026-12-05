/** A signal that aborts after `ms`, or with `signal` when one is given, whichever comes first, also where `AbortSignal.any` is missing. */
export function withDeadline(ms: number, signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(ms);
  if (!signal) return deadline;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, deadline]);
  const either = new AbortController();
  for (const source of [signal, deadline]) {
    if (source.aborted) {
      either.abort(source.reason);
      break;
    }
    source.addEventListener("abort", () => either.abort(source.reason), { once: true });
  }
  return either.signal;
}
