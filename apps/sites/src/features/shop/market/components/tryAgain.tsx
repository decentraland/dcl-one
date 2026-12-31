// What an owner reads when an earlier try on Polygon may still go through: that one may run beside another. Only what is on
// screen goes again, once, and only when they choose it here (`Exit`).

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { signInNow } from "@dcl/one-ui/apps/shop/checkout/sign-in-turn";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import type { Exit } from "@shop/checkout/chain/attempts";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { lastTryText } from "@shop/checkout/lib/last-try";
import type { ChainId } from "@shop/model/chain";
import { DialogBody, DialogButton, DialogCtas, DialogWarning } from "../../checkout/components/CheckoutDialog";
import { EarlierMayRunError } from "../lib/tx";
import { useRelaysOnly, useShopProvider } from "./kit";
import { NewTabLink } from "./tokenDialog";

/** The one retry `error` lets an owner choose once warned; null when nothing may be sent for it. */
export const retryOf = (error: unknown): Exit | null => (error instanceof EarlierMayRunError ? (error.exit ?? null) : null);

/** The title of the dialog that shows it. */
export const TRY_AGAIN_TITLE = "Check your last try";

/** What tells whether the earlier one went through. `items`: My items shows it. `wait`: nothing on the page does. `listing`: a removal, which My items shows. `order`: an older listing's, which names only the item. `offer`: an older offer's, taken down the same way. `exact` and `any`: nothing does, for MANA allowed up to an amount or without one. `fee`: nothing does, for what only the wallet sends. */
type Checks = "items" | "wait" | "listing" | "order" | "offer" | "exact" | "any" | "fee";

export function warningText(exit: Exit, byEmail: boolean, check: Checks): string {
  const { other } = exit;
  if (check === "wait") return lastTryText({ other }, { byEmail });
  if (check === "fee") return lastTryText(exit, { byEmail });
  if (check === "exact" || check === "any") return lastTryText(exit, { mana: check, byEmail });
  if (check === "items") return `We couldn't confirm your last try. It may still go through, so check My items before you try again.${byEmail ? "" : " If it's pending in your wallet, cancel it there first."}`;
  if (check === "offer")
    return other
      ? "We couldn't confirm an earlier try to cancel another offer you made on this item. It may still go through and cancel this one too. If this offer is still open, you can try again."
      : "We couldn't confirm your last try to cancel this offer. If the offer is still open, you can try again. If the last try also goes through, it could cancel a newer offer you made on this item too.";
  if (other) return "We couldn't confirm an earlier try to remove another listing of this item. It may still go through and remove this one too. Check My items first. If this listing is still for sale, you can try again.";
  return `We couldn't confirm your last try to remove this listing. Check My items first. If the item is still for sale, you can try again.${check === "order" ? " If the last try also goes through, it could remove a newer listing of this item too." : ""}`;
}

/**
 * `onRetry`: the same action again, for the sign-in and the wallet that were warned. `onEnds`: another one is here now.
 * `stopped`: why it can't be done again now, which leaves only Close; what the warning says of the earlier one still holds.
 */
export function TryAgainBody({ testId, exit, chainId, check, onClose, onRetry, onEnds, stopped, children }: { testId: string; exit: Exit; chainId: ChainId; check: Checks; onClose: () => void; onRetry: () => void; onEnds: () => void; stopped?: ReactNode; children: ReactNode }) {
  const { account } = useShopWallet();
  const byEmail = useRelaysOnly();
  const provider = useShopProvider({ managed: byEmail });
  const [asked] = useState({ account, provider });
  const same = () => account === asked.account && provider === asked.provider && (exit.signIn === undefined || exit.signIn === signInNow());
  const ended = !same();
  const ends = useRef(onEnds);
  ends.current = onEnds;
  useLayoutEffect(() => {
    if (ended) ends.current();
  }, [ended]);
  if (ended) return null;
  const urls = (exit.hashes ?? []).flatMap((hash) => explorerTxUrl(chainId, hash) ?? []);
  return (
    <DialogBody testId={testId}>
      {children}
      <DialogWarning alert>
        {warningText(exit, byEmail, check)}
        {urls.map((url, i) => (
          <span key={url}>
            {" "}
            <NewTabLink href={url}>{urls.length > 1 ? `View transaction ${i + 1}` : "View transaction"}</NewTabLink>
          </span>
        ))}
      </DialogWarning>
      {stopped}
      <DialogCtas stack>
        <DialogButton variant="secondary" onClick={onClose}>
          Close
        </DialogButton>
        {stopped ? null : (
          <DialogButton variant="primary" onClick={() => (same() ? onRetry() : ends.current())}>
            Try again
          </DialogButton>
        )}
      </DialogCtas>
    </DialogBody>
  );
}
