import { isIdentityExpired } from "./expiry";
import {
  getIdentity,
  getSavedWebsiteIdentity,
  setBrowserWalletIdentity,
  subscribe,
  suspendWalletIdentity,
} from "./session";
import { browserWalletRdnsFor, recordSignIn, UNRECORDED_BROWSER_WALLET } from "./signin-kind";
import { sharedIdentityFor, walletSessionFor } from "./single-sign-on";
import { browserWalletProvider, selectWallet, type Eip1193Provider } from "./wallet";

const ADDRESS = /^0x[\da-f]{40}$/i;
const ANNOUNCE_PROVIDER = "eip6963:announceProvider";

type WalletAccountChange = "activated" | "sign-in";

function exposedAccount(value: unknown): string | null | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.length === 0) return null;
  const first: unknown = value[0];
  return typeof first === "string" && ADDRESS.test(first) ? first.toLowerCase() : undefined;
}

/** The wallet's event methods, or null for one that has none or throws when they are read. */
export function eventMethods(provider: Eip1193Provider): Required<Pick<Eip1193Provider, "on" | "removeListener">> | null {
  try {
    const { on, removeListener } = provider;
    return typeof on === "function" && typeof removeListener === "function" ? { on, removeListener } : null;
  } catch {
    return null;
  }
}

// The wallet this page's watcher follows, for what it answers to anyone else (`askingAccounts`). `events`: how many times it
// has said that it changed account.
let watched: { provider: Eip1193Provider; signer: string; events: number; apply: (accounts: unknown) => void } | null = null;

/**
 * What `ask` gets when a page asks `provider` for its accounts, told to the watcher too: a wallet can move to another
 * account without an `accountsChanged`, and is then followed from here. The signed-in account, or none (locked), changes
 * nothing, and nor does an answer to something asked before the wallet's latest `accountsChanged`, which is newer.
 */
export async function askingAccounts(provider: Eip1193Provider, ask: () => Promise<unknown>): Promise<unknown> {
  const following = watched?.provider === provider ? watched : null;
  const before = following?.events;
  const accounts = await ask();
  const account = exposedAccount(accounts);
  if (following && following.events === before && account && account !== following.signer) following.apply(accounts);
  return accounts;
}

export function watchBrowserWalletAccount(win: Window, onChange: (change: WalletAccountChange) => void): () => void {
  let boundSigner: string | undefined;
  let boundRdns: string | undefined;
  let unbind: (() => void) | undefined;

  function bind() {
    const identity = getSavedWebsiteIdentity();
    const signer = identity?.signer.toLowerCase();
    const recordedRdns = signer ? browserWalletRdnsFor(signer) : null;
    const rdns = recordedRdns === UNRECORDED_BROWSER_WALLET ? "injected" : recordedRdns;
    if (signer && signer === boundSigner && rdns === boundRdns) return;
    unbind?.();
    unbind = undefined;
    boundSigner = undefined;
    boundRdns = undefined;
    if (!signer || !rdns) return;
    try {
      const provider = browserWalletProvider(rdns);
      if (!provider) return;
      const events = eventMethods(provider);

      let live = true;
      let trusted = recordedRdns !== UNRECORDED_BROWSER_WALLET;
      let pendingAccount: string | null = null;
      const apply = (accounts: unknown) => {
        if (!live || !trusted) return;
        const account = exposedAccount(accounts);
        if (account === undefined) return;
        if (account === null) {
          pendingAccount = null;
          suspendWalletIdentity();
          return;
        }
        const saved = getSavedWebsiteIdentity();
        if (saved?.signer.toLowerCase() !== signer) return;
        if (account === signer && getIdentity() && !isIdentityExpired(saved)) return;

        const next = account === signer && !isIdentityExpired(saved)
          ? saved
          : sharedIdentityFor(account) ?? walletSessionFor(account);
        if (next) {
          setBrowserWalletIdentity(next, rdns, true);
          onChange("activated");
        } else if (pendingAccount !== account) {
          pendingAccount = account;
          suspendWalletIdentity();
          onChange("sign-in");
        }
      };
      const following = { provider, signer, events: 0, apply };
      const changed = (accounts: unknown) => {
        if (exposedAccount(accounts) !== undefined) following.events++;
        apply(accounts);
      };
      events?.on.call(provider, "accountsChanged", changed);
      boundSigner = signer;
      boundRdns = rdns;
      watched = following;
      unbind = () => {
        live = false;
        try {
          events?.removeListener.call(provider, "accountsChanged", changed);
        } catch {
          // An extension can revoke access to its provider while the page is open.
        }
      };
      if (trusted) selectWallet(rdns);
      void Promise.resolve()
        .then(() => live && following.events === 0 ? provider.request({ method: "eth_accounts" }) : undefined)
        .then((accounts) => {
          if (!live || following.events > 0) return;
          // Older Web3 sessions can come from a phone. Require a matching account before trusting the default wallet.
          if (!trusted && exposedAccount(accounts) === signer) {
            trusted = true;
            recordSignIn(signer, "web3", rdns);
            selectWallet(rdns);
          }
          if (exposedAccount(accounts)) apply(accounts);
        })
        .catch(() => {});
    } catch {
      // Some extensions throw when a listener is added.
    }
  }

  const unsubscribe = subscribe(bind);
  bind();
  win.addEventListener(ANNOUNCE_PROVIDER, bind);
  return () => {
    win.removeEventListener(ANNOUNCE_PROVIDER, bind);
    unsubscribe();
    unbind?.();
  };
}
