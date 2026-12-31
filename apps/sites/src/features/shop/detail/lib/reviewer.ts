import { useEffect } from "react";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";

/** Who is signed in, and how: what a purchase paid from a wallet is reviewed as. */
export function useReviewer(): string {
  const { session, signInUnknown, account } = useShopWallet();
  return `${session.kind}:${signInUnknown ? "unknown" : "known"}:${account ?? "-"}`;
}

/**
 * Whether a purchase dialog opened by `openedBy` (`useReviewer` at the press) is kept from who is signed in now: it shows
 * nothing at once, and closes, so coming back doesn't open it again. While a purchase is under way it stays, unseen, and
 * follows it for the account that sent it. Without `openedBy` it is whoever's.
 */
export function useKeptFromReviewer(openedBy: string | undefined, underWay: boolean, onClose: () => void): boolean {
  const now = useReviewer();
  const kept = openedBy !== undefined && openedBy !== now;
  const closes = kept && !underWay;
  useEffect(() => {
    if (closes) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closes]);
  return kept;
}

/** In place of such a dialog while its code loads: it closes the same way. */
export function ReviewLoading({ openedBy, onClose }: { openedBy: string | undefined; onClose: () => void }): null {
  useKeptFromReviewer(openedBy, false, onClose);
  return null;
}
