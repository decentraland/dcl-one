type Waiter<T> = { resolve: (value: T | null) => void; reject: (error: unknown) => void };

/** How long the first ask waits for others to go with it. */
const WINDOW_MS = 10;

/**
 * One value at a time out of a read of many: the cards of a page each ask for their own, and what is asked within one short window goes
 * together, `size` keys to a read. A key the read doesn't answer is null; a read that fails, fails for its keys only.
 */
export function batched<T>(read: (keys: string[]) => Promise<ReadonlyMap<string, T>>, size = Infinity): (key: string) => Promise<T | null> {
  let waiting = new Map<string, Waiter<T>[]>();
  const flush = () => {
    const asked = [...waiting];
    waiting = new Map();
    for (let i = 0; i < asked.length; i += size) {
      const batch = asked.slice(i, i + size);
      read(batch.map(([key]) => key)).then(
        (values) => batch.forEach(([key, waiters]) => waiters.forEach((w) => w.resolve(values.get(key) ?? null))),
        (error: unknown) => batch.forEach(([, waiters]) => waiters.forEach((w) => w.reject(error))),
      );
    }
  };
  return (key) =>
    new Promise((resolve, reject) => {
      if (waiting.size === 0) setTimeout(flush, WINDOW_MS);
      waiting.set(key, [...(waiting.get(key) ?? []), { resolve, reject }]);
    });
}
