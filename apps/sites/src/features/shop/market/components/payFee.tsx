// What a wallet's owner is offered once the relay didn't cover an action on Polygon and sent nothing: try again later, or
// send it from the wallet and pay the network fee. The wallet is never asked to pay for one that its owner didn't choose here.

import { useEffect, useRef, useState, type ReactNode } from "react";

import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { switchChain } from "@shop/checkout/chain/wallet-network";
import { relayLimitText } from "@shop/checkout/lib/errors";
import { HIGH_FEES_TEXT, payInstead, TOO_LOW_TEXT } from "@shop/checkout/lib/relay-refusal";
import { chainLabel, gasTokenSymbol, type ChainId } from "@shop/model/chain";
import { DialogBody, DialogButton, DialogCtas, DialogWarning } from "../../checkout/components/CheckoutDialog";
import { MetaTransactionError } from "../lib/metaTx";
import { useShopProvider } from "./kit";
import { FeeRow } from "./tokenDialog";

/** Why the relay didn't cover it, when its answer says; without one, the action's own words do. */
export type PayOffer = { why: string | null };

/** What `error` lets a wallet's owner choose: null unless the relay says that it sent nothing and another way may work. */
export function payOffer(error: unknown): PayOffer | null {
  if (!(error instanceof MetaTransactionError)) return null;
  const why = payInstead(error);
  if (!why) return null;
  if (why === "high-fees") return { why: HIGH_FEES_TEXT };
  if (why === "too-low") return { why: `${TOO_LOW_TEXT} Nothing was sent.` };
  const limit = relayLimitText(error);
  return { why: limit && `${limit} Nothing was sent.` };
}

/** `payFee`: the wallet moves to `chainId` if it isn't there, and `send` runs once it is, for the account that chose it. */
export function usePayFee(chainId: ChainId, readTimeoutMs?: number) {
  const wallet = useShopWallet();
  const provider = useShopProvider();
  const [state, setState] = useState<"idle" | "switching" | "refused" | "unavailable">("idle");
  const signedIn = useRef(wallet.account);
  signedIn.current = wallet.account;
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => void (open.current = false);
  }, []);
  async function payFee(send: () => void) {
    if (!provider || state === "switching") return;
    const chose = wallet.account;
    setState("switching");
    const ended = await switchChain(provider, chainId, readTimeoutMs);
    if (!open.current) return;
    // Another account signed in meanwhile: it didn't choose this.
    if (signedIn.current !== chose) return setState("idle");
    setState(ended === "done" ? "idle" : ended);
    if (ended === "done") send();
  }
  return { state, payFee };
}

/**
 * `unavailable`: what the action says when the relay gave no reason. `send`: the action again, sent by the wallet, which
 * checks everything anew.
 */
export function PayFeeBody({ testId, chainId, offer, unavailable, disabled = false, onLater, send, readTimeoutMs, children, after }: { testId: string; chainId: ChainId; offer: PayOffer; unavailable: string; disabled?: boolean; onLater: () => void; send: () => void; readTimeoutMs?: number; children: ReactNode; /** What else its owner should know before paying. */ after?: ReactNode }) {
  const { state, payFee } = usePayFee(chainId, readTimeoutMs);
  const network = chainLabel(chainId);
  return (
    <DialogBody testId={testId}>
      {children}
      <DialogWarning alert>
        {offer.why ?? unavailable} You can wait, or send it now from your wallet and pay the network fee.
      </DialogWarning>
      <FeeRow label="Network fee" value={`Paid in ${gasTokenSymbol(chainId)} from your wallet`} testId={`${testId}-fee`} />
      {after}
      {state === "refused" ? <DialogWarning alert testId={`${testId}-network`}>Your wallet didn&apos;t switch to {network}, so nothing was sent. Switch to {network} to pay the fee yourself.</DialogWarning> : null}
      {state === "unavailable" ? <DialogWarning alert testId={`${testId}-network`}>We couldn&apos;t switch your wallet to {network}, so nothing was sent. Choose {network} in your wallet, then try again.</DialogWarning> : null}
      <DialogCtas stack>
        <DialogButton variant="secondary" onClick={onLater}>
          Try again later
        </DialogButton>
        <DialogButton variant="primary" disabled={disabled || state === "switching"} onClick={() => void payFee(send)}>
          {state === "switching" ? `Switching to ${network}…` : "Pay the fee yourself"}
        </DialogButton>
      </DialogCtas>
    </DialogBody>
  );
}
