import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

let turn = 0;
const listeners = new Set<() => void>();

/**
 * Which sign-in the page is on, by how many times its account, its kind, its wallet or its key changed. One that goes and comes back
 * isn't the same: what was asked for before is over.
 */
export const signInNow = (): number => turn;

/** Counts each change of `parts`, the sign-in's, once the page shows it. */
export function useSignInTurns(...parts: readonly unknown[]): void {
  const before = useRef(parts);
  useLayoutEffect(() => {
    if (parts.every((part, i) => part === before.current[i])) return;
    before.current = parts;
    turn++;
    for (const listener of [...listeners]) listener();
  });
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** `signInNow`, for what a component shows. */
export const useSignInNow = (): number => useSyncExternalStore(subscribe, signInNow, signInNow);
