// What a wallet's owner is offered once the relay didn't cover an action on Polygon and sent nothing: try again later, or
// send it from the wallet and pay the network fee. The wallet is never asked to pay for one that its owner didn't choose here.

import { useEffect, useRef, useState, type ReactNode } from "react";

import { Alert, Button } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { isGaslessUnavailable, provedNotSent } from "@shop/checkout/chain/metatx";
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
  // The site's own relay client, or the one the checkout shares with Settings.
  const refused = error instanceof MetaTransactionError ? error : isGaslessUnavailable(error) ? { notSent: provedNotSent(error), code: error.refusal.error } : null;
  const why = refused && payInstead(refused);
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

const CHOICE = "You can wait, or send it now from your wallet and pay the network fee";

/** Why a wallet that was asked to move to `network` to pay didn't. */
const NETWORK_FAILURE = {
  refused: (network: string) => `Your wallet didn't switch to ${network}, so nothing was sent. Switch to ${network} to pay the fee yourself.`,
  unavailable: (network: string) => `We couldn't switch your wallet to ${network}, so nothing was sent. Choose ${network} in your wallet, then try again.`,
};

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
        {offer.why ?? unavailable} {CHOICE}.
      </DialogWarning>
      <FeeRow label="Network fee" value={`Paid in ${gasTokenSymbol(chainId)} from your wallet`} testId={`${testId}-fee`} />
      {after}
      {state === "refused" || state === "unavailable" ? <DialogWarning alert testId={`${testId}-network`}>{NETWORK_FAILURE[state](network)}</DialogWarning> : null}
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

/** The same choice where the action has no dialog of its own to put it in: a row of a list, or a step's message. */
export function PayFeeAlert({ testId, chainId, offer, unavailable, before, className, onLater, send }: { testId: string; chainId: ChainId; offer: PayOffer; unavailable: string; /** What already happened, said first. */ before?: string; className?: string; onLater: () => void; send: () => void }) {
  const { state, payFee } = usePayFee(chainId);
  const network = chainLabel(chainId);
  const why = state === "refused" || state === "unavailable" ? NETWORK_FAILURE[state](network) : `${offer.why ?? unavailable} ${CHOICE} in ${gasTokenSymbol(chainId)}.`;
  return (
    <Alert
      tone="warning"
      role="alert"
      className={className}
      data-testid={testId}
      actions={
        <>
          <Button size="sm" variant="secondary" onClick={onLater}>
            Try again later
          </Button>
          <Button size="sm" disabled={state === "switching"} onClick={() => void payFee(send)}>
            {state === "switching" ? `Switching to ${network}…` : "Pay the fee yourself"}
          </Button>
        </>
      }
    >
      {before ? `${before} ` : ""}
      {why}
    </Alert>
  );
}
