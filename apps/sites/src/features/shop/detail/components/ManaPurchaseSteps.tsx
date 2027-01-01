// A purchase with MANA under way in its dialog, from the press of Buy to the wallet's last answer. When the marketplace may
// already take the MANA, the dialog says what the wallet waits for. When it may not, the dialog shows both steps, Authorize
// and Buy, and one moves on to the other by itself: the buyer pressed Buy once, and the wallet still asks for each.

import { Button, ShopAuthorizeSteps, ShopManaText } from "@dcl/one-ui";
import { CLEARING_FIRST } from "@shop/market/lib/allowance";
import { explorerAddressUrl } from "@shop/checkout/chain/explorer";
import { chainLabel, isPolygon, type ChainId } from "@shop/model/chain";
import { formatMana, type ManaWei } from "@shop/model/money";
import { shopPath } from "@shop/route-pages";
import { ProcessingBody } from "../../checkout/components/CheckoutDialog";
import { manaNetworkOf } from "../../market/components/kit";
import type { OrderPhase } from "../../market/purchase/executeOrder";
import accessibility from "../../ShopAccessibility.module.css";

/** What is bought, as it was when Buy was pressed: the listing on the page may change meanwhile. `spender`: the marketplace that takes the MANA. `paysToAuthorize`: its buyer chose to pay the network fee of the authorization on Polygon. */
type Buying = { name: string; price: ManaWei; chainId: ChainId; spender: string; paysToAuthorize?: boolean };

/** `asked`: the first request for the permission, once there was one. From then on the dialog shows the steps. */
export type PurchaseUnderWay = { kind: "working"; buying: Buying; step: OrderPhase; asked?: "clearing" | "approving" };

/** Buy was pressed. */
export const purchaseOf = (buying: Buying): PurchaseUnderWay => ({ kind: "working", buying, step: "checking" });

/** The purchase once it moves to `step`; a dialog that shows something else by then stays as it is. */
export function movedTo<Shown extends { kind: string }>(step: OrderPhase, from: Shown | PurchaseUnderWay): Shown | PurchaseUnderWay {
  if (!("buying" in from)) return from;
  return { ...from, step, asked: from.asked ?? (step === "clearing" || step === "approving" ? step : undefined) };
}

const manaOf = (price: ManaWei) => `${formatMana(price, { group: true })} MANA`;

/** What the wallet waits for, or what is being done. */
function says(step: OrderPhase, { price, chainId }: Buying): string {
  switch (step) {
    case "checking":
      return "Checking your MANA authorization…";
    case "clearing":
      return CLEARING_FIRST;
    case "approving":
      return `Authorize ${manaOf(price)} in your wallet, then wait for ${chainLabel(chainId)} to confirm it. The purchase comes next.`;
    case "confirming":
      return "Confirm the purchase in your wallet…";
    case "pending":
      return "Waiting for the transaction to confirm…";
  }
}

/** The dialog's title and shape while the purchase is under way. */
export const purchaseFrame = ({ asked }: PurchaseUnderWay) => (asked ? { title: "Complete your purchase", titled: true } : { title: "Buy Item", titled: false });

/**
 * What the dialog's status region reads out. With the steps shown it stays on the first of their texts: their own message,
 * there from then on, reads out the ones after it, and both together would say each one twice.
 */
export const purchaseStatus = ({ step, asked, buying }: PurchaseUnderWay): string => says(asked ?? step, buying);

/** The dialog's content while the purchase is under way. */
export function ManaPurchaseSteps({ purchase: { step, asked, buying } }: { purchase: PurchaseUnderWay }) {
  const { name, price, chainId, spender, paysToAuthorize = false } = buying;
  const text = says(step, buying);
  if (!asked) return <ProcessingBody text={text} />;
  const chain = chainLabel(chainId);
  const authorizing = step === "clearing" || step === "approving";
  const sent = step === "pending";
  // The second step's own text says what to do in the wallet. Its message is all that is read out as it comes, so it says it there too.
  const busy = step === "confirming" ? <><span className={accessibility.visuallyHidden}>{text} </span>Waiting for your wallet…</> : text;
  const steps = { label: "Your purchase's steps", action: "Buy", settingsHref: shopPath("settings"), busy };
  return (
    <>
      {authorizing ? (
        <ShopAuthorizeSteps
          {...steps}
          at="authorize"
          permission={{
            of: "mana",
            network: manaNetworkOf(chainId),
            for: "purchase",
            total: formatMana(price, { group: true }),
            contract: { name: "Decentraland Marketplace", href: explorerAddressUrl(chainId, spender) ?? undefined },
            chain,
            networkFee: !isPolygon(chainId) || paysToAuthorize,
          }}
        />
      ) : (
        <ShopAuthorizeSteps {...steps} at="action" title={`Buy ${name}`} lead={<>MANA authorized. {sent ? "Your purchase was sent" : "Now confirm the purchase in your wallet"}: {name} for <ShopManaText network={manaNetworkOf(chainId)} amount={formatMana(price, { group: true })} />.</>} unless="buy" />
      )}
      <Button type="button" size="xl" viewport="responsive" loading>
        {authorizing ? "Authorize" : "Buy"}
      </Button>
    </>
  );
}
