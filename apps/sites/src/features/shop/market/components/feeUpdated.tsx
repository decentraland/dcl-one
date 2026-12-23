// What a press says when the network fee was read again behind it: nothing was sent, and the review has the new fee.
import { Alert } from "@dcl/one-ui";
import { useEffect, useState, type ReactNode } from "react";

/**
 * `line` shows from `onUpdated` (what `confirmWith` calls then) to the next `press`. `ready`: the new review can be pressed;
 * `busy`: it is being read. Once something else stops it, that says so instead, and the line doesn't come back after it.
 */
export function useFeeUpdated({ ready, busy }: { ready: boolean; busy: boolean }): { line: ReactNode; press(): void; onUpdated(): void } {
  const [updated, setUpdated] = useState(false);
  const stopped = !ready && !busy;
  useEffect(() => {
    if (stopped) setUpdated(false);
  }, [stopped]);
  return {
    line:
      updated && ready ? (
        <Alert tone="info" role="status" data-testid="shop-fee-updated">
          We just updated the network fee, so nothing was sent. Check it and try again.
        </Alert>
      ) : null,
    press: () => setUpdated(false),
    onUpdated: () => setUpdated(true),
  };
}
