// One value kept outside React, for `useSyncExternalStore`.

export function store<T>(initial: T): { subscribe: (listener: () => void) => () => void; getSnapshot: () => T; set: (value: T) => void } {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => value,
    set: (next) => {
      value = next
      listeners.forEach((l) => l())
    }
  }
}
