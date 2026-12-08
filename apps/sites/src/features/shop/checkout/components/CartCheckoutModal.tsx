// from: shop@3a322cf9:app/src/components/CartCheckoutModal/CartCheckoutModal.tsx, app/src/pages/Cart.tsx (openNoFunds,
//       buyCreditsAndItems, the processing stages, the failure), app/src/intl/en.json (cartCheckout)
// The cart's checkout dialog, upstream's CartCheckoutModal over the shell Buy now's dialog shares (CheckoutDialog.tsx).
// The cart page decides when it shows and what it says; the dialog holds no purchase logic of its own:
//   - "Buy Credits and Items" when the Credits fall short: the shortfall, the cart's lines, the packs that finish the
//     purchase and the Stripe hand-off, which comes back to the cart;
//   - "Buy Items" while the purchase runs: preparing it, then completing it once it is sent;
//   - the failure panel, with a retry.
// Purchase complete is the success page the cart navigates to, as upstream's.
import { createPortal } from "react-dom";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";

import type { CartLineDisplay } from "@shop/model/purchase";
import { DialogAsset, DialogAssetList, DialogHead, DialogShell, ErrorBody, NoFundsBody, ProcessingBody, useDialog } from "./CheckoutDialog";

const TEXT = {
  label: "Check out your cart",
  titleBuy: "Buy Items",
  titleNoFunds: "Buy Credits and Items",
  titleError: "Oops! Something went wrong",
  preparing: "Preparing your purchase…",
  completing: "Completing your purchase…",
} as const;

export type CheckoutLine = { id: string; display: CartLineDisplay; priceCredits: number; quantity: number };

export type CartCheckoutPhase =
  | { kind: "nofunds"; shortfall: number }
  | { kind: "processing"; stage: "preparing" | "completing" }
  | { kind: "error"; message: string | null };

export default function CartCheckoutModal(props: {
  phase: CartCheckoutPhase;
  lines: CheckoutLine[];
  balance: string;
  onClose(): void;
  onRetry?: () => void;
  onLeave(): void;
  onLeaveFailed(): void;
  onCheckout(session: { orderId: string; url?: string }): void;
}) {
  const { phase } = props;
  const busy = phase.kind === "processing";
  const close = () => {
    if (!busy) props.onClose();
  };
  const dialog = useDialog(busy, close);
  const packs = useReviewAttempts();
  if (typeof document === "undefined") return null;
  const title = phase.kind === "error" ? TEXT.titleError : phase.kind === "nofunds" ? TEXT.titleNoFunds : TEXT.titleBuy;
  const units = props.lines.reduce((n, l) => n + l.quantity, 0);
  return createPortal(
    <DialogShell dialog={dialog} label={TEXT.label} testId="cart-checkout" busy={busy} onClose={close} tall={busy} phase={phase.kind}>
      <DialogHead title={title} balance={props.balance} busy={busy} onClose={close} testId="cart-checkout" />
      {phase.kind === "nofunds" ? (
        <NoFundsBody
          testId="cart-checkout"
          shortfall={phase.shortfall}
          units={units}
          learnMoreBelow
          items={
            <DialogAssetList>
              {props.lines.map((l) => (
                <DialogAsset key={l.id} display={l.display} priceCredits={l.priceCredits} quantity={l.quantity} flapTestId="cart-checkout-flap" />
              ))}
            </DialogAssetList>
          }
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
        <ProcessingBody text={phase.stage === "preparing" ? TEXT.preparing : TEXT.completing} />
      ) : null}
      {phase.kind === "error" ? <ErrorBody message={phase.message} onClose={close} onRetry={props.onRetry} /> : null}
    </DialogShell>,
    document.body,
  );
}
