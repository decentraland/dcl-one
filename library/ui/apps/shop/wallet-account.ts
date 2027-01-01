import { createElement, useMemo, useSyncExternalStore, type ReactNode, createContext, useContext, useCallback, useEffect, useRef, useState } from "react";

import { useSignInTurns } from "./checkout/sign-in-turn";
import { shopSession, type ShopWalletHost } from "./session";
import { SIGNED_OUT, sessionAccount, type Session } from "@shop/model/settlement";
import type { Eip1193Provider } from "../../../web-core/auth/eip1193";
import { isUserRejection, readChainId, requestChainSwitch } from "@shop/checkout/chain/wallet-network";
import { subscribeWallet } from "../../../web-core/auth/wallet-events";
import { READ_TIMEOUT_MS } from "../../../web-core/bounded";

import { pageLocalStorage } from "../../../web-core/pageStorage";
import { noteSpentCredits } from "../../../shop/credits/spentCredits";
import { createCartStore as createStoredCart, type CartSnapshot, type CartStore, type CartStoreOptions } from "../../../shop/cart/store";

export function createCartStore(opts: Partial<CartStoreOptions> = {}): CartStore {
  return createStoredCart({ ...opts, storage: opts.storage ?? pageLocalStorage });
}

/**
 * A web Shop cart's `onSpent`: its credits are no longer shown as on hold. In the page's own storage, wherever the cart is
 * kept: the header reads it from any page. Not for the in-world Shop, which tells a purchase went through only later.
 */
export const noteSpent = (account: string, creditIds: readonly string[]): void => noteSpentCredits(pageLocalStorage(), account, creditIds);

export const shopCart = createCartStore({ onSpent: noteSpent });

export function useCart<T>(select: (snapshot: CartSnapshot) => T, store: CartStore = shopCart): T {
  return select(useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot));
}

export function useWalletAccount(provider: Eip1193Provider | null): string | null {
  return useWalletAccountRead(provider).account;
}

/**
 * The account `provider` is on, and whether it has said: one that fails to, or takes too long, has, with none. An answer is
 * only ever its own provider's, and ends when that one is let go.
 */
function useWalletAccountRead(provider: Eip1193Provider | null): { account: string | null; read: boolean } {
  const [answer, setAnswer] = useState<{ from: Eip1193Provider; account: string | null } | null>(null);
  useEffect(() => {
    if (!provider) return;
    let live = true;
    let receivedAccountChange = false;
    const answered = (account: string | null) => {
      clearTimeout(late);
      if (live && !receivedAccountChange) setAnswer({ from: provider, account });
    };
    const late = setTimeout(() => answered(null), READ_TIMEOUT_MS);
    const off = subscribeWallet(provider, {
      onAccountsChanged: (next) => {
        clearTimeout(late);
        receivedAccountChange = true;
        setAnswer({ from: provider, account: next });
      },
    });
    provider.request({ method: "eth_accounts" }).then(
      (list) => answered((list as string[] | undefined)?.[0]?.toLowerCase() ?? null),
      () => answered(null),
    );
    return () => {
      live = false;
      clearTimeout(late);
      off();
      setAnswer(null);
    };
  }, [provider]);
  const own = answer !== null && answer.from === provider ? answer : null;
  return { account: own?.account ?? null, read: own !== null };
}

export type WalletChain = {
  chainId: number | null;
  pendingChainId: number | null;
  switchTo(chainId: number): Promise<void>;
};

export function useWalletChain(provider: Eip1193Provider | null): WalletChain {
  const [chainId, setChainId] = useState<number | null>(null);
  const [pendingChainId, setPending] = useState<number | null>(null);
  const pending = useRef<number | null>(null);

  useEffect(() => {
    if (!provider) {
      setChainId(null);
      return;
    }
    let live = true;
    const refresh = () => {
      readChainId(provider).then(
        (next) => live && setChainId(next),
        () => {
        },
      );
    };
    refresh();
    const off = subscribeWallet(provider, {
      onChainChanged: () => {
        pending.current = null;
        setPending(null);
        refresh();
      },
      onAccountsChanged: refresh,
    });
    return () => {
      live = false;
      off();
    };
  }, [provider]);

  const switchTo = useCallback(
    async (target: number) => {
      if (!provider || target === chainId || pending.current !== null) return;
      pending.current = target;
      setPending(target);
      try {
        await requestChainSwitch(provider, target);
        setChainId(await readChainId(provider));
      } catch (e) {
        if (!isUserRejection(e)) console.warn("[shop/wallet] network switch failed", e);
      } finally {
        pending.current = null;
        setPending(null);
      }
    },
    [provider, chainId],
  );

  return { chainId, pendingChainId, switchTo };
}

export type ShopWalletState = WalletChain & {
  host: ShopWalletHost | null;
  session: Session;
  account: string | null;
  walletAccount: string | null;
  accountMismatch: boolean;
  /**
   * Nobody recorded here how this account signed in, and it is only guessed to be a wallet's because the browser has one: it
   * may be an email account, with no wallet at all. Told to sign in again, which records it, and never about the wallet here.
   */
  signInUnknown: boolean;
  /** Such an account, while the wallet here hasn't said which account it is on: nothing is confirmed until it has. */
  walletUnread: boolean;
  resolving: boolean;
  revision: string;
  /** The sign-in as it is when asked, for what goes on after the component that began it is gone. */
  now(): Pick<ShopWalletState, "host" | "session" | "account">;
};

const SIGNED_OUT_STATE: ShopWalletState = {
  host: null,
  session: SIGNED_OUT,
  account: null,
  walletAccount: null,
  accountMismatch: false,
  signInUnknown: false,
  walletUnread: false,
  resolving: false,
  chainId: null,
  pendingChainId: null,
  switchTo: async () => {},
  revision: "out",
  now: () => SIGNED_OUT_STATE,
};

export const ShopWalletContext = createContext<ShopWalletState>(SIGNED_OUT_STATE);

export function useShopWallet(): ShopWalletState {
  return useContext(ShopWalletContext);
}

export function ShopWalletProvider({
  host,
  cart = shopCart,
  children,
}: {
  host: ShopWalletHost;
  cart?: CartStore;
  children: ReactNode;
}) {
  const session = useMemo(() => shopSession(host), [host.identity, host.walletKind]);
  const account = sessionAccount(session);
  const provider = useMemo(
    () => (session.kind === "web3" ? (host.provider?.() ?? null) : null),
    [session.kind, host.provider],
  );
  // The delegated key tells one sign-in from the next of the same account, whose in-app signer is another one then.
  useSignInTurns(account, session.kind, provider, host.identity?.ephemeral.address);
  const chain = useWalletChain(provider);
  const { account: walletAccount, read: walletRead } = useWalletAccountRead(provider);

  useEffect(() => {
    cart.scopeTo(account);
  }, [cart, account, session.kind]);

  const signInUnknown = session.kind === "web3" && host.web3Usable === false && !host.signerAway?.();
  const walletUnread = signInUnknown && !!provider && !walletRead;
  // A recorded wallet that shares no account is asked for it when it signs. One that is only guessed has to say it is this
  // account first.
  const accountMismatch = !!account && (walletAccount ? walletAccount !== account : signInUnknown && !!provider && walletRead);
  const resolving = !!host.resolving;
  const latest = useRef({ host, session, account });
  latest.current = { host, session, account };
  const now = useCallback(() => latest.current, []);
  const value = useMemo<ShopWalletState>(
    () => ({
      now,
      ...chain,
      host,
      session,
      account,
      walletAccount,
      accountMismatch,
      signInUnknown,
      walletUnread,
      resolving,
      revision: `${session.kind}:${account ?? "-"}:${walletAccount ?? "-"}:${chain.chainId ?? "-"}`,
    }),
    [now, chain, host, session, account, walletAccount, accountMismatch, signInUnknown, walletUnread, resolving],
  );
  return createElement(ShopWalletContext.Provider, { value }, children);
}
