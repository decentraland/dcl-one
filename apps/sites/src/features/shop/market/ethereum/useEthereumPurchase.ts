// The hook the Ethereum pay screens render (ShopEthereumChecks, ShopEthereumReview, ShopEthereumSend): one purchase by
// an email account paid from its own ETH and Ethereum MANA. With no purchase, or without the capability
// (`useEthereumByEmail`), it reads nothing, loads no SDK and writes nothing, so a page can call it unconditionally.
// Its state lives in a store per account and purchase (`purchase.ts`): closing and reopening the dialog on the same item
// comes back to the same purchase, and a reload comes back to what the records say was sent.
import { useEffect, useMemo, useSyncExternalStore } from "react";

import type { ShopEthereumFunds, ShopEthereumSendState, ShopEthereumStep, ShopEthereumUsd } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { landChainId } from "@/data/lib/shop/land-chain";
import { useEthereumByEmail } from "./capability";
import { webSendLock } from "./lock";
import { EthereumPurchaseStore, type PurchaseDeps, type PurchaseView } from "./purchase";
import { localRecordStore, recordsOf, type RecordStore, type SendRecord } from "./records";
import { useEthereumUsd } from "./usd";
import { purchaseKey, type EthereumPurchase } from "./venue";

export type EthereumPurchaseView = {
  funds: ShopEthereumFunds | "checking";
  refresh(): void;
  review: { spender: string; price: bigint; approve: bigint | null; fee: { likely: bigint; max: bigint }; steps: readonly ShopEthereumStep[] } | null;
  usd: ShopEthereumUsd;
  confirm(): void;
  send: ShopEthereumSendState | null;
  confirmFee(): void;
  txUrl: string | null;
  mustStayOpen: boolean;
  busy: boolean;
};

const stores = new Map<string, EthereumPurchaseStore>();
const IDLE: PurchaseView = { funds: "checking", review: null, send: null, txUrlHash: null, mustStayOpen: false, busy: false };
const noop = () => {};
const idleSubscribe = () => noop;
const idleSnapshot = () => IDLE;

/** What the hook reads and writes through; the Sites fake shop and tests pass their own. */
export type EthereumPurchaseEnv = Omit<PurchaseDeps, "account" | "provider" | "chainId"> & { chainId?: EthereumChainId };

const siteEnv = (): EthereumPurchaseEnv => ({ records: localRecordStore(), lock: webSendLock, now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });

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
  for (const store of stores.values()) store.cancel();
  stores.clear();
}

export function useEthereumPurchase(purchase: EthereumPurchase | null, env?: EthereumPurchaseEnv): EthereumPurchaseView {
  const capable = useEthereumByEmail();
  const wallet = useShopWallet();
  const account = wallet.session.kind === "web2" ? wallet.session.account : null;
  const host = wallet.host;
  const active = capable && purchase !== null && account !== null;
  const chainId = (env?.chainId ?? (active ? (landChainId() as EthereumChainId) : null)) as EthereumChainId | null;
  const store = useMemo(() => {
    if (!active || chainId === null) return null;
    const base = env ?? siteEnv();
    return purchaseStore(purchase!, account!, { ...base, chainId, provider: () => host?.provider?.() ?? null });
    // A purchase is the same purchase while its key is: a new object for the same item reuses its store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, account, chainId, purchase && chainId !== null ? purchaseKey(purchase, chainId) : null, host, env]);
  useEffect(() => store?.start(), [store]);
  const view = useSyncExternalStore(store?.subscribe ?? idleSubscribe, store?.snapshot ?? idleSnapshot, idleSnapshot);
  const usd = useEthereumUsd(active);
  return {
    funds: view.funds,
    refresh: store ? () => void store.refresh() : noop,
    review: view.review,
    usd,
    confirm: store ? () => void store.confirm() : noop,
    send: view.send,
    confirmFee: store ? () => void store.confirmFee() : noop,
    txUrl: view.txUrlHash && chainId !== null ? explorerTxUrl(chainId, view.txUrlHash) : null,
    mustStayOpen: view.mustStayOpen,
    busy: view.busy,
  };
}

/**
 * This purchase's records as this browser keeps them, from storage alone (no RPC, no SDK): what the item page shows
 * after a reload, before the hook has read any receipt. Null when there are none.
 */
export function persistedEthereumSend(account: string, purchase: EthereumPurchase, chainId: EthereumChainId = landChainId() as EthereumChainId, records: RecordStore = localRecordStore()): SendRecord[] | null {
  const mine = recordsOf(records.read(account), purchaseKey(purchase, chainId)).filter((r) => r.outcome !== "refused");
  return mine.length > 0 ? mine : null;
}
