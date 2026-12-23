// What a press says when the network fee was read again behind it: nothing was sent, and the review has the new fee.
import { Alert } from "@dcl/one-ui";
import { useEffect, useRef, useState, type ReactNode } from "react";

const TEXT = "We just updated the network fee, so nothing was sent. Check it and try again.";

/** Enter held down since the press would confirm the new fee before it is read: it counts once, until it is let go. */
const onceHeld = (event: KeyboardEvent) => {
  if (event.repeat && event.key === "Enter") event.preventDefault();
};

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
  }, [stopped, updated]);
  return {
    line: updated && ready ? <FeeUpdated pressed={pressed.current} /> : null,
    press: () => {
      pressed.current = document.activeElement;
      // On the whole dialog: a form is sent from its fields too. Adding it again changes nothing.
      pressed.current?.closest("dialog")?.addEventListener("keydown", onceHeld);
      setUpdated(false);
    },
    onUpdated: () => setUpdated(true),
  };
}

function FeeUpdated({ pressed }: { pressed: Element | null }): ReactNode {
  const line = useRef<HTMLDivElement>(null);
  // As the dialog's own status: a region inserted with its text already in it is not read out, so it comes a paint later.
  const [painted, setPainted] = useState(false);
  useEffect(() => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setPainted(true));
    });
    return () => cancelAnimationFrame(frame);
  }, []);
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
      <p className="u-sr-only" role="status" data-testid="shop-fee-updated-status">
        {painted ? TEXT : ""}
      </p>
      {/* Read out above, once. */}
      <div aria-hidden="true">
        <Alert tone="info" data-testid="shop-fee-updated">
          {TEXT}
        </Alert>
      </div>
    </div>
  );
}
