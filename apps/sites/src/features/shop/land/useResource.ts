import { useCallback, useEffect, useRef, useState } from "react";

export type Resource<T> =
  | { status: "idle"; data: null; error: null; reload(): void }
  | { status: "loading"; data: T | null; error: null; reload(): void }
  | { status: "ready"; data: T; error: null; reload(): void }
  | { status: "error"; data: T | null; error: unknown; reload(): void };

/**
 * A read that keeps its last answer while it loads again and after a read that fails. `owner`, when given, is whose answer
 * it is (an account on a chain): an answer read for one owner is never another's. A new owner starts with none, from the
 * render it comes in, and keeps none while its first read loads or after it fails; a reload for the same owner keeps the last
 * answer, as a read without an owner does.
 */
export function useResource<T>(load: ((signal: AbortSignal) => Promise<T>) | null, deps: readonly unknown[], initial?: T, owner?: string | null): Resource<T> {
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ status: Resource<T>["status"]; data: T | null; error: unknown; owner: string | null | undefined }>(() =>
    load && initial !== undefined ? { status: "ready", data: initial, error: null, owner } : { status: load ? "loading" : "idle", data: null, error: null, owner },
  );
  const skipFirst = useRef(!!load && initial !== undefined);
  const loadRef = useRef(load);
  loadRef.current = load;
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    const run = loadRef.current;
    if (skipFirst.current) {
      skipFirst.current = false;
      return;
    }
    if (!run) {
      setState((s) => (s.status === "idle" && s.data === null && s.owner === owner ? s : { status: "idle", data: null, error: null, owner }));
      return;
    }
    const ctrl = new AbortController();
    setState((s) => ({ status: "loading", data: s.owner === owner ? s.data : null, error: null, owner }));
    run(ctrl.signal).then(
      (data) => {
        if (!ctrl.signal.aborted) setState({ status: "ready", data, error: null, owner });
      },
      (error: unknown) => {
        if (ctrl.signal.aborted || (error as { name?: string } | null)?.name === "AbortError") return;
        setState((s) => ({ status: "error", data: s.data, error, owner }));
      },
    );
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, !!load, owner, ...deps]);

  // The render a new owner comes in, before its read starts above: nothing of the one before.
  if (state.owner !== owner) return { status: load ? "loading" : "idle", data: null, error: null, reload } as Resource<T>;
  return { status: state.status, data: state.data, error: state.error, reload } as Resource<T>;
}
