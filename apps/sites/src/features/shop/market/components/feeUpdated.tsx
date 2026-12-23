// What a press says when the network fee was read again behind it: nothing was sent, and the review has the new fee.
import { Alert } from "@dcl/one-ui";
import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * `line` shows from `onUpdated` (what `confirmWith` calls then) to the next `press`. `ready`: the new review can be pressed;
 * `busy`: it is being read. Once something else stops it, that says so instead, and the line doesn't come back after it.
 */
export function useFeeUpdated({ ready, busy }: { ready: boolean; busy: boolean }): { line: ReactNode; press(): void; onUpdated(): void } {
  const [updated, setUpdated] = useState(false);
  const pressed = useRef<Element | null>(null);
  const stopped = !ready && !busy;
  useEffect(() => {
    if (stopped) setUpdated(false);
  }, [stopped]);
  return {
    line: updated && ready ? <FeeUpdated pressed={pressed.current} /> : null,
    press: () => {
      pressed.current = document.activeElement;
      setUpdated(false);
    },
    onUpdated: () => setUpdated(true),
  };
}

function FeeUpdated({ pressed }: { pressed: Element | null }): ReactNode {
  const line = useRef<HTMLDivElement>(null);
  useEffect(() => {
    line.current?.scrollIntoView?.({ block: "nearest" });
    // The button lost the focus while it was off, and the line has just moved it down: it gets it back, and into view.
    const now = document.activeElement;
    if (pressed instanceof HTMLButtonElement && (now === null || now.contains(pressed))) pressed.focus();
    // Once, as it appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div ref={line}>
      <Alert tone="info" role="status" data-testid="shop-fee-updated">
        We just updated the network fee, so nothing was sent. Check it and try again.
      </Alert>
    </div>
  );
}
