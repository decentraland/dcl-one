export type Batch = {
  /** Runs the task after the changes that are being applied, once however many of them ask. */
  ask: () => void;
  /** Runs it now if it was asked for: for what can't wait for the last of the changes. */
  settle: () => void;
  /** Takes back what was asked for, and any later ask. */
  dispose: () => void;
};

/**
 * Does something once for changes that arrive together, instead of once for each. It runs as a
 * microtask, so before any frame, click, message or timer: none of them can meet the old state.
 */
export function createBatch(task: () => void): Batch {
  let isAsked = false;
  let isDisposed = false;
  const settle = () => {
    if (!isAsked) return;
    isAsked = false;
    task();
  };
  return {
    ask() {
      if (isAsked || isDisposed) return;
      isAsked = true;
      queueMicrotask(settle);
    },
    settle,
    dispose() {
      isAsked = false;
      isDisposed = true;
    },
  };
}
