// The permission an email account gives a marketplace on Ethereum before it sells there, or the Rentals contract before it
// rents its LAND out, from its own address (market/ethereum/actions.ts `allowSales`, `allowRentals`): a send of its own, with its fee, confirmed apart from the sale. It covers every
// token the account has in the collection, and says so.
import { ShopAuthorizeSteps } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useEffect, useRef, useState, type ReactNode } from "react";

import type { RentalsPermission, SalesPermission } from "@shop/market/lib/ethereumActions";
import { DialogBody, DialogButton, DialogCtas, DialogShell, ProcessingBody } from "../../checkout/components/CheckoutDialog";
import { ethereumWalletNow } from "../ethereum/capability";
import type { EthereumPurchaseEnv } from "../ethereum/useEthereumPurchase";
import { useFeeUpdated } from "./feeUpdated";
import { rentalPermission, salePermission } from "./saleAuthorization";
import { DialogHint, tokenName } from "./tokenDialog";
import { useEthereumAction } from "./useEthereumAction";

type Token = Parameters<typeof tokenName>[0] & { category: string };

export function AllowMarketplace({ token, reviewed, title, action = "Sign", blocked = null, warning = null, feeWarning, onBack, beforeAllow, holds, onAllowed, onClose, env }: {
  token: Token;
  /** The same object while it is the same permission. */
  reviewed: { purchase: { kind: "action"; chainId: number; action: { name: "allowSales"; args: SalesPermission } | { name: "allowRentals"; args: RentalsPermission }; /** What it is asked for. */ token: { contractAddress: string; tokenId: string }; item: { name: string; kind: string } } };
  /** What it is the first step of. */
  title: string;
  /** The step after it, in a word. */
  action?: "Sign" | "Accept";
  /** What takes its place while it can't be asked for; never one already on its way. */
  blocked?: ReactNode;
  /** What to know before paying for it. */
  warning?: ReactNode;
  /** The same, before confirming a fee that went up: leaving there closes the dialog. */
  feeWarning?: ReactNode;
  /** Returns to the step before, in place of leaving. */
  onBack?: () => void;
  /** Read as it is pressed, and as a moved fee is confirmed: whether it is still needed. Nothing is sent otherwise. */
  beforeAllow?: () => Promise<boolean>;
  /** Asked again right before the wallet signs: whether what it is for can still be made, by the clock. */
  holds?: () => boolean;
  onAllowed: () => void;
  onClose: () => void;
  env?: EthereumPurchaseEnv;
}): ReactNode {
  const { account } = useShopWallet();
  const { action: asked, chainId } = reviewed.purchase;
  const rents = asked.name === "allowRentals";
  const [checking, setChecking] = useState(false);
  const { view, done, close, screen, buying, fee, ready } = useEthereumAction({ reviewed, account, purpose: rents ? "allow-rentals" : "allow", done: "allowed", feeTestId: "shop-allow-fee", onClose, env, onConfirmFee: () => void allow("confirmFeeWith"), checking, feeWarning, stopped: blocked !== null });
  const updated = useFeeUpdated({ ready: ready && !blocked, busy: view.busy && !blocked, buying });
  // Given on an earlier opening, it may have been taken back since: it is read again, and only what that finds counts.
  const earlier = useRef(done);
  useEffect(() => {
    if (!done) earlier.current = false;
    else if (earlier.current) void view.refresh();
    else onAllowed();
    // Once, as it ends.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done]);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  const stopped = useRef(false);
  stopped.current = blocked !== null;
  async function allow(send: "confirmWith" | "confirmFeeWith") {
    // The wallet and the review of the press, not of when the reading ends.
    const wallet = account ? ethereumWalletNow(account) : null;
    const reviewed = view.review;
    updated.press();
    setChecking(true);
    const stillHolds = () => !stopped.current && (holds?.() ?? true);
    const needed = beforeAllow ? await beforeAllow() : true;
    if (!here.current) return;
    setChecking(false);
    if (needed && !stopped.current) void (send === "confirmWith" ? view.confirmWith(wallet, reviewed, updated.onUpdated, stillHolds) : view.confirmFeeWith(wallet, stillHolds));
  }
  // Waiting for its new fee it sent nothing, so what stops it takes its place there too; not of ETH being bought.
  if (screen && !(blocked && !buying && view.send?.kind === "fee-moved")) return screen;
  const shell = { title, subject: tokenName(token), testId: "shop-allow", onClose: close, phase: "review", status: "" };
  if (done)
    return (
      <DialogShell {...shell} busy={false}>
        <ProcessingBody text={`The ${rents ? "Rentals contract" : "Marketplace"} is allowed. Getting the next step ready…`} />
      </DialogShell>
    );
  if (blocked) return blocked;
  return (
    <DialogShell {...shell} busy={view.busy} titled>
      {/* Outside the body, which scrolls and would cut the steps where they reach up to the title bar. */}
      {/* Outside the body, which scrolls and would cut the steps where they reach up to the title bar. */}
      <ShopAuthorizeSteps
        label={rents ? "The rental's steps" : "The sale's steps"}
        action={action}
        settingsHref={null}
        at="authorize"
        permission={
          asked.name === "allowSales"
            ? salePermission({ category: token.category, chainId }, { name: "Decentraland Marketplace", address: asked.args.marketplace })
            : rentalPermission({ category: token.category, chainId })
        }
      />
      <DialogBody testId="shop-allow-confirm">
        {warning}
        {fee}
        {updated.line}
        <DialogCtas stack>
          <DialogButton variant="secondary" onClick={onBack ?? close} disabled={view.busy || (checking && !!onBack)}>
            {onBack ? "Back" : "Cancel"}
          </DialogButton>
          <DialogButton variant="primary" onClick={() => void allow("confirmWith")} disabled={!ready || checking}>
            Authorize
          </DialogButton>
        </DialogCtas>
        {view.review ? <DialogHint>No wallet pop-up: confirming here sends it from your email account.</DialogHint> : null}
      </DialogBody>
    </DialogShell>
  );
}
