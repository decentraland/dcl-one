// What a wallet's owner is offered once the relay didn't cover an action on Polygon and sent nothing: try again later, or
// send it from the wallet and pay the network fee. The wallet is never asked to pay for one that its owner didn't choose here.

import { useEffect, useRef, useState, type ReactNode } from "react";

import { Alert, Button, useMediaQuery } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { isGaslessUnavailable, provedNotSent } from "@shop/checkout/chain/metatx";
import { switchChain } from "@shop/checkout/chain/wallet-network";
import { relayLimitText } from "@shop/checkout/lib/errors";
import { HIGH_FEES_TEXT, payInstead, TOO_LOW_TEXT } from "@shop/checkout/lib/relay-refusal";
import { chainLabel, gasTokenSymbol, type ChainId } from "@shop/model/chain";
import { DialogBody, DialogButton, DialogCtas, DialogWarning, PHONE } from "../../checkout/components/CheckoutDialog";
import { MetaTransactionError } from "../lib/metaTx";
import { useShopProvider } from "./kit";
import styles from "./payFee.module.css";
import { FeeRow } from "./tokenDialog";

/** Why the relay didn't cover it, when its answer says; without one, the action's own words do. */
export type PayOffer = { why: string | null; /** Its price is under what the relay covers: waiting doesn't change that. */ tooLow?: boolean };

/** What `error` lets a wallet's owner choose: null unless the relay says that it sent nothing and another way may work. */
export function payOffer(error: unknown): PayOffer | null {
  // The site's own relay client, or the one the checkout shares with Settings.
  const refused = error instanceof MetaTransactionError ? error : isGaslessUnavailable(error) ? { notSent: provedNotSent(error), code: error.refusal.error } : null;
  const why = refused && payInstead(refused);
  if (!why) return null;
  if (why === "high-fees") return { why: HIGH_FEES_TEXT };
  if (why === "too-low") return { why: TOO_LOW_TEXT, tooLow: true };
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

/** Why, and what its owner can do. `inToken`: the fee's token, where no fee row names it. */
const choiceText = (offer: PayOffer, unavailable: string, inToken = "") =>
  offer.tooLow ? `${offer.why} You can send it from your wallet and pay the fee${inToken}.` : `${offer.why ?? unavailable} You can wait, or send it now from your wallet and pay the network fee${inToken}.`;
const laterText = (offer: PayOffer) => (offer.tooLow ? "Cancel" : "Try again later");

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
      {state === "refused" || state === "unavailable" ? (
        <DialogWarning key="network" alert testId={`${testId}-network`}>
          {NETWORK_FAILURE[state](network)}
        </DialogWarning>
      ) : (
        <DialogWarning key="why" alert>
          {choiceText(offer, unavailable)}
        </DialogWarning>
      )}
      <FeeRow label="Network fee" value={`Paid in ${gasTokenSymbol(chainId)} from your wallet`} testId={`${testId}-fee`} />
      {after}
      <DialogCtas stack>
        <DialogButton variant="secondary" onClick={onLater}>
          {laterText(offer)}
        </DialogButton>
        <DialogButton variant="primary" disabled={disabled || state === "switching"} onClick={() => void payFee(send)}>
          {state === "switching" ? `Switching to ${network}…` : "Pay the fee yourself"}
        </DialogButton>
      </DialogCtas>
    </DialogBody>
  );
}

/** The same choice where the action has no dialog of its own to put it in: a row of a list. Its buttons take the dialogs' order. */
export function PayFeeAlert({ testId, chainId, offer, unavailable, before, className, onLater, send }: { testId: string; chainId: ChainId; offer: PayOffer; unavailable: string; /** What already happened, said first. */ before?: string; className?: string; onLater: () => void; send: () => void }) {
  const { state, payFee } = usePayFee(chainId);
  const phone = useMediaQuery(PHONE, false);
  const network = chainLabel(chainId);
  const why = state === "refused" || state === "unavailable" ? NETWORK_FAILURE[state](network) : choiceText(offer, unavailable, ` in ${gasTokenSymbol(chainId)}`);
  // Each button keeps its key in either order, so a resize moves it with its focus.
  const buttons = [
    <Button key="later" className={styles.choice} size="sm" variant="secondary" onClick={onLater}>
      {laterText(offer)}
    </Button>,
    <Button key="pay" className={styles.choice} size="sm" disabled={state === "switching"} onClick={() => void payFee(send)}>
      {state === "switching" ? `Switching to ${network}…` : "Pay the fee yourself"}
    </Button>,
  ];
  return (
    <Alert
      tone="warning"
      role="alert"
      className={className}
      data-testid={testId}
      actions={phone ? buttons.reverse() : buttons}
    >
      {before ? `${before} ` : ""}
      {why}
    </Alert>
  );
}
