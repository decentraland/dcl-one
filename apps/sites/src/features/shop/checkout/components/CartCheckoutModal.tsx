// from: shop@3a322cf9:app/src/components/CartCheckoutModal/CartCheckoutModal.tsx, app/src/pages/Cart.tsx (openNoFunds,
//       buyCreditsAndItems, the processing stages, the failure), app/src/intl/en.json (cartCheckout)
// The cart's checkout dialog, upstream's CartCheckoutModal over the shell Buy now's dialog shares (CheckoutDialog.tsx).
// The cart page decides when it shows and what it says; the dialog holds no purchase logic of its own:
//   - "Buy Credits and Items" when the Credits fall short: the shortfall, the cart's lines, the packs that finish the
//     purchase and the Stripe hand-off, which comes back to the cart;
//   - Authorize and Buy, for a payment whose contract may not take the MANA yet (PurchaseSteps.tsx);
//   - "Buy Items" while the purchase runs: preparing it, then completing it once it is sent;
//   - the failure panel, with a retry.
// Purchase complete is the success page the cart navigates to, as upstream's.
import { createPortal } from "react-dom";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";

import { groupInFlight } from "@shop/cart/machine";
import type { ManaWei } from "@shop/model/money";
import type { CartLineDisplay, GroupProgress } from "@shop/model/purchase";
import { manaNetworkOf } from "../../market/components/kit";
import { DialogAsset, DialogAssetList, DialogShell, ErrorBody, NoFundsBody, ProcessingBody, useLeaveHold } from "./CheckoutDialog";
import { CreditsOnHoldNotice } from "./CreditsOnHold";
import { FeeChoiceBody, type FeeChoice } from "../feeChoice";
import { PurchaseStepsBody, stepsTitle, type PurchaseSteps } from "./PurchaseSteps";

const TEXT = {
  titleBuy: "Buy Items",
  titleNoFunds: "Buy Items",
  titleError: "Oops! Something went wrong",
  preparing: "Preparing your purchase…",
  completing: "Completing transaction...",
} as const;

/** A cart line as the dialog lists it: what it shows, its whole-credit price per unit and how many units. */
export type CheckoutLine = { id: string; display: CartLineDisplay; priceCredits: number; quantity: number };

/** A line of a payment whose fee is asked for, at what the payment takes: whole Credits for each unit, or MANA for them all. */
export type FeeLine = CheckoutLine & { priceMana?: { network: ReturnType<typeof manaNetworkOf>; wei: ManaWei } };

/** The payment under way, of all the checkout has: "2/3". */
export type PaymentCount = { number: number; total: number };

/** Which payment of the checkout is under way, or starts next, those already confirmed counted first; null with a single one. */
export function paymentUnderWay(payments: readonly GroupProgress[]): PaymentCount | null {
  if (payments.length < 2) return null;
  const left = payments.filter((p) => p.status !== "confirmed");
  const running = left.findIndex((p) => p.status === "authorizing" || groupInFlight(p));
  const at = running >= 0 ? running : left.findIndex((p) => p.status === "idle");
  return { number: Math.min(payments.length, payments.length - left.length + Math.max(0, at) + 1), total: payments.length };
}

export type CartCheckoutPhase =
  /** The Credits fall short by `shortfall` whole credits. */
  | { kind: "nofunds"; shortfall: number }
  /** The payment under way takes MANA that has to be authorized first, or has just been. `mana`: the buyer's, null unread. */
  | { kind: "steps"; steps: PurchaseSteps; sent: boolean; managed: boolean; mana: ManaWei | null }
  /** The relay didn't carry the payment under way, which buys `lines`. */
  | { kind: "fee"; choice: FeeChoice; lines: FeeLine[]; mana: ManaWei | null }
  /** Preparing (the Credits reserved, the purchase signed) or completing (sent, being confirmed). */
  | { kind: "processing"; stage: "preparing" | "completing"; payment: PaymentCount | null }
  /** `credits`: what failed was to be paid in Credits. */
  | { kind: "error"; message: string | null; credits: boolean };

export default function CartCheckoutModal(props: {
  phase: CartCheckoutPhase;
  lines: CheckoutLine[];
  /** The buyer's Credits, as the head shows them; null when they can't be read. */
  balance: number | null;
  onClose(): void;
  /** Runs again what did not complete; absent when nothing can run now (the cart's banner says why). */
  onRetry?: () => void;
  /** The cart's top-up hand-off (useCheckout's stashForTopUp), left before the pack checkout opens. */
  onLeave(): void;
  /** The pack checkout did not open: the hand-off it left is dropped. */
  onLeaveFailed(): void;
  onCheckout(session: { orderId: string; url?: string }): void;
}) {
  const { phase } = props;
  const steps = phase.kind === "steps" ? phase.steps : null;
  const inMana = phase.kind === "fee" ? phase.lines.find((l) => l.priceMana)?.priceMana : undefined;
  const busy = phase.kind === "processing" || !!steps?.busy;
  const close = () => {
    if (busy) return;
    if (phase.kind === "fee") phase.choice.later();
    else if (steps) steps.asked.onCancel();
    else props.onClose();
  };
  useLeaveHold(phase.kind === "processing" || steps?.at === "buy");
  const packs = useReviewAttempts();
  if (typeof document === "undefined") return null;
  const title = phase.kind === "error" ? TEXT.titleError : phase.kind === "nofunds" ? TEXT.titleNoFunds : steps ? stepsTitle(steps) : TEXT.titleBuy;
  const units = props.lines.reduce((n, l) => n + l.quantity, 0);
  const processingText = phase.kind === "processing" ? (phase.stage === "preparing" ? TEXT.preparing : TEXT.completing) : "";
  const payment = phase.kind === "processing" ? phase.payment : null;
  return createPortal(
    <DialogShell
      title={title}
      titled={!!steps}
      balance={phase.kind === "steps" ? { mana: phase.mana, network: manaNetworkOf(phase.steps.asked.auth.chainId) } : phase.kind === "fee" && inMana ? { mana: phase.mana, network: inMana.network } : { credits: props.balance }}
      testId="cart-checkout"
      busy={busy}
      onClose={close}
      closeOnBackdrop={!steps && phase.kind !== "fee"}
      tall={phase.kind === "processing"}
      wide={phase.kind === "nofunds"}
      phase={steps?.at ?? phase.kind}
      // The steps read out their own.
      status={payment ? `${processingText} Payment ${payment.number} of ${payment.total}` : processingText}
    >
      {phase.kind === "steps" ? <PurchaseStepsBody steps={phase.steps} sent={phase.sent} managed={phase.managed} /> : null}
      {phase.kind === "fee" ? (
        <FeeChoiceBody choice={phase.choice}>
          <DialogAssetList>
            {phase.lines.map((l) => (
              <DialogAsset key={l.id} display={l.display} priceCredits={l.priceCredits} priceMana={l.priceMana} quantity={l.quantity} />
            ))}
          </DialogAssetList>
        </FeeChoiceBody>
      ) : null}
      {phase.kind === "nofunds" ? (
        <NoFundsBody
          testId="cart-checkout"
          shortfall={phase.shortfall}
          units={units}
          items={
            <DialogAssetList>
              {props.lines.map((l) => (
                <DialogAsset key={l.id} display={l.display} priceCredits={l.priceCredits} quantity={l.quantity} />
              ))}
            </DialogAssetList>
          }
          // The cart's pack checkout is its own confirmation, ended when this dialog goes.
          review={() => packs.begin()}
          onLeave={() => {
            props.onLeave();
            return null;
          }}
          onFailed={() => props.onLeaveFailed()}
          onCancel={close}
          onCheckout={props.onCheckout}
        />
      ) : null}
      {phase.kind === "processing" ? (
        <ProcessingBody text={processingText} count={payment ? `${payment.number}/${payment.total}` : undefined} />
      ) : null}
      {phase.kind === "error" ? <ErrorBody message={phase.message} notice={phase.credits ? <CreditsOnHoldNotice /> : null} onClose={close} onRetry={props.onRetry} /> : null}
    </DialogShell>,
    document.body,
  );
}
