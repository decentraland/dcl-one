// What a wallet's owner is offered once the relay didn't cover an action on Polygon and sent nothing: try again later, or
// send it from the wallet and pay the network fee. The wallet is never asked to pay for one that its owner didn't choose here.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { subscribeWallet, TRANSIENT_DISCONNECT_CODE } from "@web-core/auth/wallet-events";

import { Alert, Button, formatEth, shopEthereumChecks, ShopEthereumFundsCheck, useMediaQuery, type ShopFeeToken } from "@dcl/one-ui";
import { revisionNow } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { signInNow } from "@dcl/one-ui/apps/shop/checkout/sign-in-turn";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { isGaslessUnavailable, provedNotSent } from "@shop/checkout/chain/metatx";
import { relayLimitText } from "@shop/checkout/lib/errors";
import { HIGH_FEES_TEXT, payInstead, type PayInstead, type RefusedCall, TOO_LARGE_TEXT, TOO_LOW_TEXT } from "@shop/checkout/lib/relay-refusal";
import { chainLabel, gasTokenSymbol, type ChainId } from "@shop/model/chain";
import { DialogBody, DialogButton, DialogCtas, DialogWarning, PHONE } from "../../checkout/components/CheckoutDialog";
import { usePolUsd } from "../ethereum/usd";
import { type CallFee, useCallFee } from "../lib/callFee";
import { CANT_COMPLETE, MetaTransactionError } from "../lib/metaTx";
import { payingOnly } from "../lib/paidCall";
import { switchChain } from "../lib/switchChain";
import { useShopProvider, web3ProviderOf } from "./kit";
import styles from "./payFee.module.css";
import { NewTabLink } from "./tokenDialog";

/** What the relay turned down, and why. */
export type PayOffer = {
  /** `too-low` or `too-large`: its price is under what the relay covers, or its gas over it, and waiting doesn't change that. */
  kind: PayInstead;
  /** The reason, when the relay's answer says; without one, the action's own words do. */
  why: string | null;
  /** The call to pay for, and the only one: its fee is read before its owner chooses. */
  call: RefusedCall;
};

const WHY: Partial<Record<PayInstead, string>> = { "high-fees": HIGH_FEES_TEXT, "too-low": TOO_LOW_TEXT, "too-large": TOO_LARGE_TEXT };
/** Whether waiting doesn't change the relay's answer. */
const stays = ({ kind }: PayOffer) => kind === "too-low" || kind === "too-large";

/** What `error` lets a wallet's owner choose: null unless the relay turned down a call, says that it sent nothing, and another way may work. `unsigned`: also for a call that never got to the relay, whose wallet can't sign for it. */
export function payOffer(error: unknown, { unsigned = false }: { unsigned?: boolean } = {}): PayOffer | null {
  // The site's own relay client, or the one the checkout shares with Settings.
  const refused =
    error instanceof MetaTransactionError ? error : isGaslessUnavailable(error) && (!error.earlierOpen || error.call?.exit) ? { notSent: unsigned ? provedNotSent(error) : error.reason === "relayer-rejected", code: error.refusal.error, reason: error.detail, call: error.call } : null;
  const kind = refused && payInstead(refused);
  if (!kind || !refused.call) return null;
  const limit = relayLimitText(error);
  return { kind, why: WHY[kind] ?? (limit && `${limit} Nothing was sent.`), call: refused.call };
}

/** What `onFails` is handed: read as the relay's own word that the network would reject the call. */
const wouldFail = () => new MetaTransactionError(`${CANT_COMPLETE} Nothing was sent.`, "invalid_transaction", undefined, true, {}, true);

/** Whether the sign-in that asked for `call` isn't the one here any more, even if it looks the same. */
const askedBefore = ({ signIn }: RefusedCall) => signIn !== undefined && signIn !== signInNow();

/** Whether something else was asked for the same thing since `call` was refused, here or in another tab. */
const movedSince = (call: RefusedCall) => call.revision !== undefined && (call.revision === "" || revisionNow(call) !== call.revision);

/**
 * `payFee`: the wallet moves to `chainId` if it isn't there, and `send` runs once it is, with a wallet that sends the call of
 * `offer` and nothing else, for the web3 sign-in and the wallet that were asked. `ended`: another one is here now, or
 * that wallet moved to another account, locked or disconnected (even if it is back since), and `onEnds` puts the choice away. `payable`: whether it can still be paid for, read again once the wallet answered.
 */
export function usePayFee({ chainId, offer, payable, onEnds, readTimeoutMs }: { chainId: ChainId; offer: PayOffer; payable: boolean; onEnds: () => void; readTimeoutMs?: number }) {
  const wallet = useShopWallet();
  const provider = useShopProvider();
  const [state, setState] = useState<"idle" | "switching" | "refused" | "unavailable">("idle");
  const [asked] = useState({ account: wallet.account, provider });
  const [moved, setMoved] = useState(false);
  const owner = offer.call.from.toLowerCase();
  useEffect(
    () =>
      subscribeWallet(asked.provider, {
        onAccountsChanged: (next) => next !== owner && setMoved(true),
        // Older MetaMask's reconnect keeps the account.
        onDisconnect: (code) => code !== TRANSIENT_DISCONNECT_CODE && setMoved(true),
      }),
    [asked.provider, owner],
  );
  const ended = moved || !asked.provider || provider !== asked.provider || wallet.account !== asked.account || wallet.account?.toLowerCase() !== owner || askedBefore(offer.call);
  const latest = useRef({ offer, payable, ended });
  latest.current = { offer, payable, ended };
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => void (open.current = false);
  }, []);
  const ends = useRef(onEnds);
  ends.current = onEnds;
  useLayoutEffect(() => {
    if (ended) ends.current();
  }, [ended]);
  const { now } = wallet;
  // Once the sign-in or the wallet was another, the choice is over, even if the first one is back.
  const left = useRef(false);
  if (ended) left.current = true;
  const same = () => {
    left.current ||= askedBefore(offer.call) || now().account !== asked.account || web3ProviderOf(now()) !== asked.provider;
    return !left.current;
  };
  async function payFee(send: (from: Eip1193Provider) => void) {
    const from = asked.provider;
    if (!from || ended || !payable || state === "switching") return;
    if (movedSince(offer.call)) return ends.current();
    setState("switching");
    const switched = await switchChain(from, chainId, () => open.current && same(), readTimeoutMs);
    if (!open.current) return;
    setState(switched === "done" ? "idle" : switched);
    // The wallet's answer may have taken long: what was offered may be another, or not payable any more. Each refusal has
    // its own call, whatever the page drew again meanwhile.
    if (switched !== "done" || !same() || latest.current.ended || latest.current.offer.call !== offer.call || !latest.current.payable) return;
    if (movedSince(offer.call)) return ends.current();
    send(payingOnly(from, offer.call, same));
  }
  return { state, payFee, ended };
}

/** Why, and what its owner can do. `inToken`: the fee's token, where no fee row names it. */
const choiceText = (offer: PayOffer, unavailable: string, inToken = "") =>
  stays(offer) ? `${offer.why} You can send it from your wallet and pay the fee${inToken}.` : `${offer.why ?? unavailable} You can wait, or send it now from your wallet and pay the network fee${inToken}.`;

/** Why, for a wallet that can't pay for it either. */
function shortText(offer: PayOffer, funds: CallFee["funds"], chainId: ChainId): string {
  if (stays(offer)) return `${offer.why} You need about ${formatEth(funds?.likelyFee ?? 0n, "up")} ${gasTokenSymbol(chainId)} on ${chainLabel(chainId)}.`;
  if (offer.kind === "high-fees") return `${offer.why} Try again later.`;
  return offer.why ?? "We can't cover the network fee right now, and nothing was sent. Try again later.";
}

/** `text`, for `offer`: over an earlier one that may still go through, only this one is known not to have been sent, and paying may cost twice. */
const overEarlier = (offer: PayOffer, text: string, pays = true) =>
  offer.call.exit ? `${text.replace(/\b(nothing) was sent\b/gi, "$1 new was sent")}${pays ? " If your last try also goes through, you may pay the network fee twice." : ""}` : text;

/** Who covers the network fee and when, and what to do when nobody does. For wallets: an email account never sees this choice. */
const LEARN_MORE_URL = "https://docs.decentraland.org/blockchain-integration/blockchain-integration/transactions-in-polygon";
const LearnMore = () => (
  <>
    {" "}
    <NewTabLink href={LEARN_MORE_URL}>Learn more</NewTabLink>
  </>
);

const laterText = (offer: PayOffer, short: boolean) => (short ? "Close" : stays(offer) ? "Cancel" : "Try again later");

/**
 * The fee of the call `offer` is for. `onFails` runs once the network would reject the call, which paying for wouldn't
 * change. `closeRef`: the button that is left when the balance falls short, which takes the focus the other one had.
 */
function useOfferFee(offer: PayOffer, onFails: (error: MetaTransactionError) => void) {
  const fee = useCallFee(offer.call);
  const usd = usePolUsd(fee.funds !== null, offer.call.chainId);
  const failed = useRef(onFails);
  failed.current = onFails;
  useEffect(() => {
    if (fee.fails) failed.current(wouldFail());
  }, [fee.fails]);
  const closeRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (fee.short && document.activeElement === document.body) closeRef.current?.focus({ preventScroll: true });
  }, [fee.short]);
  return { fee, usd, closeRef };
}

/** Why a wallet that was asked to move to `network` to pay didn't. */
const NETWORK_FAILURE = {
  refused: (network: string) => `Your wallet didn't switch to ${network}, so nothing was sent. Switch to ${network} to pay the fee yourself.`,
  unavailable: (network: string) => `We couldn't switch your wallet to ${network}, so nothing was sent. Choose ${network} in your wallet, then try again.`,
};

type Choice = {
  testId: string;
  chainId: ChainId;
  offer: PayOffer;
  /** What the action says when the relay gave no reason. */
  unavailable: string;
  onLater: () => void;
  /** The network would reject the call now: the action says so as it does when the relay finds it. */
  onFails: (error: MetaTransactionError) => void;
  /** Another sign-in or wallet is here than the one that was asked: back to the action, with nothing sent. */
  onEnds: () => void;
  /** The action again, sent from `from`, which sends only the call turned down. It checks everything anew. */
  send: (from: Eip1193Provider) => void;
};

export function PayFeeBody({ testId, chainId, offer, unavailable, disabled = false, onLater, onFails, onEnds, send, readTimeoutMs, children, after }: Choice & { disabled?: boolean; readTimeoutMs?: number; children: ReactNode; /** What else its owner should know before paying. */ after?: ReactNode }) {
  const { fee, usd, closeRef } = useOfferFee(offer, onFails);
  const payable = !disabled && !fee.reading && !fee.fails && !fee.short;
  const { state, payFee, ended } = usePayFee({ chainId, offer, payable, onEnds, readTimeoutMs });
  if (ended) return null;
  const network = chainLabel(chainId);
  return (
    <DialogBody testId={testId}>
      {children}
      {fee.short ? (
        <DialogWarning key="short" alert testId={`${testId}-short`}>
          {overEarlier(offer, shortText(offer, fee.funds, chainId), false)}
          <LearnMore />
        </DialogWarning>
      ) : state === "refused" || state === "unavailable" ? (
        <DialogWarning key="network" alert testId={`${testId}-network`}>
          {overEarlier(offer, NETWORK_FAILURE[state](network))}
        </DialogWarning>
      ) : (
        <DialogWarning key="why" alert>
          {overEarlier(offer, choiceText(offer, unavailable))}
          <LearnMore />
        </DialogWarning>
      )}
      <div data-testid={`${testId}-fee`}>
        <ShopEthereumFundsCheck funds={fee.reading ? "checking" : { mana: { needed: 0n, balance: 0n }, eth: fee.funds }} feeOnly walletFee feeToken={gasTokenSymbol(chainId) as ShopFeeToken} ethUsd={usd} />
      </div>
      {fee.short ? null : after}
      <DialogCtas stack>
        <DialogButton key="later" ref={closeRef} variant={fee.short ? "primary" : "secondary"} onClick={onLater}>
          {laterText(offer, fee.short)}
        </DialogButton>
        {fee.short ? null : (
          <DialogButton key="pay" variant="primary" disabled={!payable || state === "switching"} onClick={() => void payFee(send)}>
            {state === "switching" ? `Switching to ${network}…` : "Pay the fee yourself"}
          </DialogButton>
        )}
      </DialogCtas>
    </DialogBody>
  );
}

/** The same choice where the action has no dialog of its own to put it in: a row of a list. Its buttons take the dialogs' order. */
export function PayFeeAlert({ testId, chainId, offer, unavailable, before, after, className, onLater, onFails, onEnds, send }: Choice & { /** What already happened, said first. */ before?: string; /** What paying for it does, when it is one step of two. */ after?: string; className?: string }) {
  const { fee, usd, closeRef } = useOfferFee(offer, onFails);
  const payable = !fee.reading && !fee.fails && !fee.short;
  const { state, payFee, ended } = usePayFee({ chainId, offer, payable, onEnds });
  const phone = useMediaQuery(PHONE, false);
  if (ended) return null;
  const network = chainLabel(chainId);
  const token = gasTokenSymbol(chainId) as ShopFeeToken;
  const why = fee.short ? shortText(offer, fee.funds, chainId) : state === "refused" || state === "unavailable" ? NETWORK_FAILURE[state](network) : choiceText(offer, unavailable, ` in ${token}`);
  const cost = fee.reading ? "Checking the network fee…" : shopEthereumChecks({ mana: { needed: 0n, balance: 0n }, eth: fee.funds }, { walletFee: true, feeToken: token, ethUsd: usd }).eth.detail;
  // Each button keeps its key in either order, so a resize moves it with its focus.
  const buttons = [
    <Button key="later" ref={closeRef} className={styles.choice} size="sm" variant="secondary" onClick={onLater}>
      {laterText(offer, fee.short)}
    </Button>,
    ...(fee.short
      ? []
      : [
          <Button key="pay" className={styles.choice} size="sm" disabled={!payable || state === "switching"} onClick={() => void payFee(send)}>
            {state === "switching" ? `Switching to ${network}…` : "Pay the fee yourself"}
          </Button>,
        ]),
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
      {overEarlier(offer, why, !fee.short)}
      {after && !fee.short ? ` ${after}` : ""}
      {fee.short || (state !== "refused" && state !== "unavailable") ? <LearnMore /> : null}
      <span className={styles.cost} data-testid={`${testId}-fee`}>
        {fee.reading || fee.funds === null || fee.funds.balance === null ? cost : `Network fee: ${cost.replace(/^About/, "about")}`}
      </span>
    </Alert>
  );
}
