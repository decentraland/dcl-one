// A page's storage and Web Locks, where the test's environment has none, and no earlier request left from another test:
// without them nothing of the Shop is ever sent (`checkout/chain/attempts`).
import { beforeEach, vi } from "vitest";

// Use the real module. Remember its reset when a test first loads it, so files
// outside checkout do not have to import the chain client just to clear an empty store.
let resetAttemptsForTests: (() => void) | undefined;
vi.mock(import("./chain/attempts"), async (load) => {
  const attempts = await load();
  resetAttemptsForTests = attempts.resetAttemptsForTests;
  return attempts;
});

function memoryStorage(): Storage {
  const kept = new Map<string, string>();
  return {
    get length() {
      return kept.size;
    },
    key: (i) => [...kept.keys()][i] ?? null,
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => void kept.set(key, String(value)),
    removeItem: (key) => void kept.delete(key),
    clear: () => kept.clear(),
  };
}

function memoryLocks() {
  const held = new Map<string, Promise<unknown>>();
  return {
    async request(name: string, ...rest: [LockOptions, (lock: unknown) => unknown] | [(lock: unknown) => unknown]) {
      const run = rest.at(-1) as (lock: unknown) => unknown;
      const options = rest.length === 2 ? rest[0] : {};
      if (held.has(name) && options.ifAvailable) return run(null);
      while (held.has(name)) await held.get(name);
      const running = (async () => run({ name }))();
      held.set(name, running.catch(() => {}));
      try {
        return await running;
      } finally {
        held.delete(name);
      }
    },
    query: async () => ({ held: [...held.keys()].map((name) => ({ name })) }),
  };
}

const give = (on: object, name: string, value: unknown) => Object.defineProperty(on, name, { configurable: true, writable: true, value });
const storage = () => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};
const given = typeof storage()?.setItem === "function" ? null : memoryStorage();
if (given) give(globalThis, "localStorage", given);
if (typeof navigator === "undefined") give(globalThis, "navigator", {});

// A request a test left open holds its lock for as long as the environment's own locks live: each test gets new ones.
let requests = memoryLocks();
const others = (navigator.locks as LockManager | undefined) ?? memoryLocks();
const locks = {
  request: (name: string, ...rest: [LockOptions, (lock: unknown) => unknown] | [(lock: unknown) => unknown]) =>
    name.startsWith("dcl-shop-attempt-lock:") ? requests.request(name, ...rest) : (others.request as (...args: unknown[]) => unknown)(name, ...rest),
  query: () => others.query(),
};

beforeEach(() => {
  requests = memoryLocks();
  // One that tried a browser without locks may leave none.
  give(navigator, "locks", locks);
  // What a test keeps there is its own: without this one, nothing was.
  given?.clear();
  if (resetAttemptsForTests) return resetAttemptsForTests();
  // A test can seed real storage before importing checkout.
  if (storage()?.length !== 0) return import("./chain/attempts").then((attempts) => attempts.resetAttemptsForTests());
});
