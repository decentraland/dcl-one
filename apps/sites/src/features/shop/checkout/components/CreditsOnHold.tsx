// What a buyer is told while Credits of theirs are on hold from a purchase that ended without buying: they come back on
// their own. The amount is the node's. (The current Shop's `heldExplainer`, app/src/components/BuyModal/BuyModal.tsx.)
import { Alert, shopCreditsCoinUrl } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import type { ReturningCredits } from "@shop/credits/endedCredits";

import { useReturningCredits } from "../../credits/hooks";
import styles from "./CreditsOnHold.module.css";

export function CreditsOnHoldText({ credits, purchases }: ReturningCredits) {
  const one = credits === 1;
  return (
    <>
      <span className={styles.amount}>
        <img src={shopCreditsCoinUrl} alt="" aria-hidden="true" className={styles.coin} />
        {credits.toLocaleString("en-US")}
      </span>{" "}
      of your Credits {one ? "is" : "are"} on hold from {purchases > 1 ? "purchases" : "a purchase"} that didn't finish. {one ? "It comes back on its" : "They come back on their"} own in a few minutes.
    </>
  );
}

/** The notice of a purchase that failed; nothing when no Credits are coming back. */
export function CreditsOnHoldNotice() {
  const { account } = useShopWallet();
  const returning = useReturningCredits(account);
  return returning ? (
    <Alert tone="info" data-testid="credits-on-hold">
      <CreditsOnHoldText {...returning} />
    </Alert>
  ) : null;
}
