// The permission an email account gives a marketplace on Ethereum before it sells there, from its own address
// (market/ethereum/actions.ts `allowSales`): a send of its own, with its fee, confirmed apart from the sale. It covers every
// token the account has in the collection, and says so.
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useEffect, useRef, useState, type ReactNode } from "react";

import type { SalesPermission } from "@shop/market/lib/ethereumActions";
import { DialogBody, DialogButton, DialogCtas, DialogNote, DialogShell, ProcessingBody } from "../../checkout/components/CheckoutDialog";
import { OLDER_LISTINGS_TEXT } from "../emailTrading";
import { ethereumWalletNow } from "../ethereum/capability";
import type { EthereumPurchaseEnv } from "../ethereum/useEthereumPurchase";
import { useFeeUpdated } from "./feeUpdated";
import { DialogHint, TokenAsset, tokenName } from "./tokenDialog";
import type { TokenRecord } from "./TokenAction";
import { useEthereumAction } from "./useEthereumAction";

/** What it is, as a sentence calls it. */
const IN_TEXT: Record<string, string> = { parcel: "parcel", estate: "Estate", wearable: "wearable", emote: "emote" };
const COVERS: Record<string, string> = { parcel: "every parcel you have", estate: "every Estate you have" };
/** `OLDER_LISTINGS_TEXT` for LAND, which nobody calls a collection. */
const OLDER: Record<string, string> = {
  parcel: "If you have older parcel listings that you never removed and that haven't expired, they can be bought again at those prices.",
  estate: "If you have older Estate listings that you never removed and that haven't expired, they can be bought again at those prices.",
};

export function AllowMarketplace({ token, reviewed, title, blocked = null, beforeAllow, onAllowed, onClose, env }: {
  token: TokenRecord;
  /** The same object while it is the same permission. */
  reviewed: { purchase: { kind: "action"; chainId: number; action: { name: "allowSales"; args: SalesPermission }; item: { name: string; kind: string } } };
  /** What it is the first step of. */
  title: string;
  /** What takes its place while it can't be asked for; never one already on its way. */
  blocked?: ReactNode;
  /** Read as it is pressed, and as a moved fee is confirmed: whether it is still needed. Nothing is sent otherwise. */
  beforeAllow?: () => Promise<boolean>;
  onAllowed: () => void;
  onClose: () => void;
  env?: EthereumPurchaseEnv;
}): ReactNode {
  const { account } = useShopWallet();
  const [checking, setChecking] = useState(false);
  const { view, done, close, screen, buying, fee, ready } = useEthereumAction({ reviewed, account, purpose: "allow", done: "allowed", feeTestId: "shop-allow-fee", onClose, env, onConfirmFee: () => void allow("confirmFeeWith"), checking });
  const updated = useFeeUpdated({ ready, busy: view.busy });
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
    const needed = beforeAllow ? await beforeAllow() : true;
    if (!here.current) return;
    setChecking(false);
    if (needed && !stopped.current) void (send === "confirmWith" ? view.confirmWith(wallet, reviewed, () => here.current && updated.onUpdated()) : view.confirmFeeWith(wallet));
  }
  // Waiting for its new fee it sent nothing, so what stops it takes its place there too; not of ETH being bought.
  if (screen && !(blocked && !buying && view.send?.kind === "fee-moved")) return screen;
  const shell = { title, subject: tokenName(token), testId: "shop-allow", onClose: close, phase: "review", status: "" };
  if (done)
    return (
      <DialogShell {...shell} busy={false}>
        <ProcessingBody text="The Marketplace is allowed. Getting the next step ready…" />
      </DialogShell>
    );
  if (blocked) return blocked;
  return (
    <DialogShell {...shell} busy={view.busy}>
      <DialogBody testId="shop-allow-confirm">
        <TokenAsset token={token} />
        <DialogNote>Step 1 of 2: allow the Decentraland Marketplace to move your {IN_TEXT[token.category] ?? "item"} when it sells.</DialogNote>
        <DialogHint testId="shop-allow-covers">
          This permission covers {COVERS[token.category] ?? "every item you have in this collection"}, now and later. It doesn&apos;t sell anything by itself, and you can&apos;t turn it off from the Shop yet.
        </DialogHint>
        <DialogHint testId="shop-allow-older">{OLDER[token.category] ?? OLDER_LISTINGS_TEXT}</DialogHint>
        {fee}
        {updated.line}
        <DialogCtas stack>
          <DialogButton variant="secondary" onClick={close} disabled={view.busy}>
            Cancel
          </DialogButton>
          <DialogButton variant="primary" onClick={() => void allow("confirmWith")} disabled={!ready || checking}>
            Allow
          </DialogButton>
        </DialogCtas>
        {view.review ? <DialogHint>No wallet pop-up: confirming here sends it from your email account.</DialogHint> : null}
      </DialogBody>
    </DialogShell>
  );
}
