// The hook the Ethereum pay screens render (ShopEthereumChecks, ShopEthereumReview, ShopEthereumSend): one purchase by
// an email account paid from its own ETH and Ethereum MANA. With no purchase, or without the capability
// (`useEthereumByEmail`), it reads nothing, loads no SDK and writes nothing, so a page can call it unconditionally.
// Its state lives in a store per account and purchase (`purchase.ts`): closing and reopening the dialog on the same item
// comes back to the same purchase, and a reload comes back to what the records say was sent. Another account signing in,
// or a sign-out, ends the previous account's stores: nothing more is sent from them, and their balances aren't kept.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { ShopEthereumFunds, ShopEthereumSendState, ShopEthereumUsd } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { getIdentity, subscribe as subscribeIdentity } from "@/data/lib/auth/session";
import { landChainId } from "@/data/lib/shop/land-chain";
import { useEthereumByEmail, type EthereumWallet } from "./capability";
import { oneAtATime, webSendLock } from "./lock";
import { EthereumPurchaseStore, IDLE, type Done, type PurchaseDeps, type Review } from "./purchase";
import { pageRecords } from "./records";
import { forgetWalletsExcept } from "./wallets";
import { useEthereumUsd } from "./usd";
import { purchaseKey, type EthereumPurchase } from "./venue";

export type EthereumPurchaseView = {
  funds: ShopEthereumFunds | "checking";
  /** Reads again. Answers whether it is `done`, as the two confirmations do once they end. */
  refresh(): Promise<boolean>;
  review: Review | null;
  usd: ShopEthereumUsd;
  confirm(holds?: () => boolean): Promise<boolean>;
  /** `confirm`, held to the wallet the account had when it pressed, and to the review it saw (`EthereumPurchaseStore.confirmWith`). */
  confirmWith(wallet: EthereumWallet | null, reviewed?: Review | null, onUpdated?: () => void, holds?: () => boolean): Promise<boolean>;
  send: ShopEthereumSendState | null;
  /** For an offer's approval and a cancel: nothing is left to send. `send` is null meanwhile. */
  done: Done | null;
  confirmFee(holds?: () => boolean): Promise<boolean>;
  /** `confirmFee`, held to the wallet the account had when it pressed. */
  confirmFeeWith(wallet: EthereumWallet | null, holds?: () => boolean): Promise<boolean>;
  /**
   * While the purchase is `unconfirmed`, and only once the network turns out not to know it: makes a new review, whose
   * purchase takes the place of that one (at most one of the two can go through). Null otherwise, and for a purchase known
   * only from its records: there is no listing to review.
   */
  tryAgain: (() => void) | null;
  /**
   * The purchase is `unconfirmed` and the network doesn't know its step, so another purchase by the account would take its
   * nonce. `tryAgain` offers that for this same purchase; one known only from its records says it here alone.
   */
  lost: boolean;
  /**
   * While the purchase is `lost`: puts it away, so that no page brings it up by itself (`keptPurchase`), after a reload
   * either. Rejects when this browser couldn't keep that. Null otherwise. Its record stays, so its nonce is still the next
   * one used.
   */
  dismiss: (() => Promise<void>) | null;
  /**
   * This browser can't read or keep the account's purchase history, so nothing can be sent from it. Set with the review,
   * or once a send was refused for it: the account has to allow site data, free up storage or use another browser.
   */
  historyBlocked: boolean;
  /**
   * Another purchase of this account is on its way (its transaction, on the block explorer, when this browser has it: not
   * while another tab is about to send it), so this one can't be reviewed or sent until that one ends. `refresh` looks again. Set with no review, or once a send was refused for it.
   * `earlierTransfer`: it is an earlier transfer of the same token to someone else, which may not end by itself.
   */
  waitsForAnother: { txUrl: string | null; earlierTransfer: boolean } | null;
  /**
   * A transfer refused, or found gone, because the token isn't the account's anymore: the recipient of another transfer of
   * the account's who has it now. Null when none does: it left the account some other way.
   */
  wentTo: string | null;
  /** A transfer that stopped before it was sent: who the account's earlier ones that can still go through are for. */
  stillOut: readonly string[];
  /** A NAME's transfer that stopped with only its record given: whether the account still has the NAME. Null when that isn't known. */
  stillHeld: boolean | null;
  /** The same transfer: whether its recipient still controls the NAME's record. Null when that isn't known. */
  stillGiven: boolean | null;
  /** Whether it is such a transfer: said even when neither of the two above is known. */
  halfway: boolean;
  /** A used NAME bought here: the most ETH wei confirmed, with its purchase, for taking over its ENS record; null when nothing was. */
  recordMax: bigint | null;
  /** `send` is what the last confirmation made here sent, or is sending: false for an earlier one, or another tab's. */
  sentHere: boolean;
  /** The transaction `txUrl` links to. */
  txHash: string | null;
  txUrl: string | null;
  mustStayOpen: boolean;
  busy: boolean;
};

const stores = new Map<string, EthereumPurchaseStore>();
const noop = () => {};
const nothing = () => Promise.resolve(false);
const idleSubscribe = () => noop;
const idleSnapshot = () => IDLE;

/** What the hook reads and writes through; the Sites fake shop and tests pass their own. */
export type EthereumPurchaseEnv = Omit<PurchaseDeps, "account" | "provider" | "chainId" | "signedIn"> & {
  chainId?: EthereumChainId;
  /** The account signed in here now, or null. */
  signedInAs: () => string | null;
};

const siteEnv = (): EthereumPurchaseEnv => ({ signedInAs: () => getIdentity()?.signer ?? null, records: pageRecords, lock: webSendLock, turn: oneAtATime, now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });

/** Ends and drops the stores of every account but `account`, and forgets their in-app wallets. */
function keepStoresOf(account: string | null): void {
  forgetWalletsExcept(account);
  for (const [key, store] of stores) {
    if (store.account === account?.toLowerCase()) continue;
    store.end();
    stores.delete(key);
  }
}

let watching: (() => void) | null = null;

/** The store of `purchase` for `account`, made once per page. */
export function purchaseStore(purchase: EthereumPurchase, account: string, deps: Omit<PurchaseDeps, "account">): EthereumPurchaseStore {
  const key = `${account.toLowerCase()}|${purchaseKey(purchase, deps.chainId)}`;
  let store = stores.get(key);
  if (!store) {
    store = new EthereumPurchaseStore(purchase, { ...deps, account: account.toLowerCase() });
    stores.set(key, store);
  }
  return store;
}

/** Drops every store: for tests. */
export function resetEthereumPurchasesForTests(): void {
  keepStoresOf(null);
  watching?.();
  watching = null;
}

/** The stores each `onBuySent` listens to already. */
const watchedForBuy = new WeakSet<EthereumPurchaseStore>();

/** Whether the purchase itself went out, after any authorization. */
const buySent = (send: ShopEthereumSendState | null): boolean =>
  send?.kind === "complete" || (send?.kind === "sending" && send.steps.some(({ step, state }) => step === "buy" && (state === "sent" || state === "confirmed")));

/**
 * `onBuySent`: called once the purchase itself is sent, also after whoever asked is gone, since its store goes on sending
 * without them, with its transaction and whether it went `through`. Called again as it goes on, so it has to stand being
 * repeated.
 * `staysOnceSent`: one that was sent, or ended, while this is mounted stays readable when the account loses the capability
 * (the switch goes off, or this browser's sign-in is gone). The sender still signs nothing without it.
 */
export function useEthereumPurchase(purchase: EthereumPurchase | null, env?: EthereumPurchaseEnv, { staysOnceSent = false, onBuySent }: { staysOnceSent?: boolean; onBuySent?: (hash: string, through: boolean) => void } = {}): EthereumPurchaseView {
  const capable = useEthereumByEmail();
  const wallet = useShopWallet();
  const account = wallet.session.kind === "web2" ? wallet.session.account : null;
  const host = wallet.host;
  const wanted = purchase !== null && account !== null;
  const chainId = (env?.chainId ?? (wanted ? (landChainId() as EthereumChainId) : null)) as EthereumChainId | null;
  const key = wanted && chainId !== null ? `${account.toLowerCase()}|${purchaseKey(purchase, chainId)}` : null;
  const [sent, setSent] = useState<string | null>(null);
  const active = wanted && (capable || (staysOnceSent && sent !== null && sent === key));
  const store = useMemo(() => {
    if (!active || chainId === null) return null;
    const { signedInAs, ...base } = env ?? siteEnv();
    const signedIn = () => signedInAs()?.toLowerCase() === account!.toLowerCase();
    return purchaseStore(purchase!, account!, { ...base, chainId, signedIn, provider: () => host?.provider?.() ?? null });
    // A purchase is the same purchase while its key is: a new object for the same item reuses its store, which adopts it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, account, chainId, key, host, env]);
  // In the layout phase, and before the caller's own: a dialog that reads again as it opens reviews what it was given now.
  useLayoutEffect(() => {
    if (store && purchase) store.adopt(purchase);
  }, [store, purchase]);
  const tellBuySent = useRef(onBuySent);
  tellBuySent.current = onBuySent;
  // Before the store starts, which may find the purchase sent already. It tells whoever opened the store, for the account
  // it buys with: a later render may be for another one.
  useEffect(() => {
    const tell = tellBuySent.current;
    if (!store || !tell || watchedForBuy.has(store)) return;
    watchedForBuy.add(store);
    store.subscribe(() => {
      const { send, txUrlHash } = store.snapshot();
      if (txUrlHash !== null && buySent(send)) tell(txUrlHash, send?.kind === "complete");
    });
  }, [store]);
  useEffect(() => {
    if (!store) return;
    const { signedInAs } = env ?? siteEnv();
    // From the first purchase on and never undone: the account can change with no purchase on screen.
    watching ??= subscribeIdentity(() => keepStoresOf(signedInAs()));
    keepStoresOf(store.account);
    store.start();
  }, [store, env]);
  const view = useSyncExternalStore(store?.subscribe ?? idleSubscribe, store?.snapshot ?? idleSnapshot, idleSnapshot);
  const under = view.send !== null || view.done !== null;
  useLayoutEffect(() => setSent(under ? key : null), [under, key]);
  const usd = useEthereumUsd(active);
  return {
    funds: view.funds,
    refresh: store ? store.refresh : nothing,
    review: view.review,
    usd,
    confirm: store ? store.confirm : nothing,
    confirmWith: store ? store.confirmWith : nothing,
    send: view.send,
    done: view.done,
    confirmFee: store ? store.confirmFee : nothing,
    confirmFeeWith: store ? store.confirmFeeWith : nothing,
    tryAgain: store && view.replaceable && purchase?.kind !== "kept" ? () => void store.refresh() : null,
    lost: view.replaceable,
    dismiss: store && view.replaceable ? store.dismiss : null,
    historyBlocked: view.historyBlocked,
    waitsForAnother: view.waitsForAnother && chainId !== null ? { txUrl: view.waitsForAnother.hash && explorerTxUrl(chainId, view.waitsForAnother.hash), earlierTransfer: view.waitsForAnother.earlierTransfer } : null,
    wentTo: view.wentTo,
    stillOut: view.stillOut,
    stillHeld: view.stillHeld,
    stillGiven: view.stillGiven,
    halfway: view.halfway,
    recordMax: view.recordMax,
    sentHere: view.sentHere,
    txHash: view.txUrlHash,
    txUrl: view.txUrlHash && chainId !== null ? explorerTxUrl(chainId, view.txUrlHash) : null,
    mustStayOpen: view.mustStayOpen,
    busy: view.busy,
  };
}
