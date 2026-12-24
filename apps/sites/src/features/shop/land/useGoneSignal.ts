import { useEffect, useRef, type RefObject } from "react";

/** A signal that aborts when the screen goes. Taken at a press, it tells what the press started that nobody sees it any more. */
export function useGoneSignal(): RefObject<AbortController> {
  const gone = useRef(new AbortController());
  useEffect(() => {
    const here = new AbortController();
    gone.current = here;
    return () => here.abort();
  }, []);
  return gone;
}
