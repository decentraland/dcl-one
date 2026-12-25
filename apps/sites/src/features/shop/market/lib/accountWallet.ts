// The browser wallet as the web Shop hands it to its pages: whatever its owner confirms there, it confirms as the account
// signed in on this site. A wallet can be on another account by the time a button is pressed, and what each page read of
// it before is no longer true: so it is read here, right before the wallet is asked, for every page at once. On another
// account the wallet is asked nothing, and the site follows it (`wallet-account-switch.ts`): the page opens again as that
// account, or asks it to sign in. An email account's in-app signer names its own account and needs none of this.

import { RefusedBeforeWallet } from "@dcl/one-ui/apps/shop/checkout/chain/wallet";
import { askedFor, refusedBeforeWallet, WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { ERROR_COPY } from "@shop/checkout/lib/errors";
import { ReviewEndedError } from "@shop/model/review";
import { bounded, READ_TIMEOUT_MS } from "@web-core/bounded";
import type { Eip1193Provider } from "@web-core/auth/eip1193";

import { askingAccounts, eventMethods } from "@/data/lib/auth/wallet-account-switch";
import { WalletAccountChangedError } from "./tx";

/** The wallet didn't say which account it is on: it is locked, or doesn't answer. It was asked for nothing else. */
class WalletUnreadError extends RefusedBeforeWallet {
  override name = "WalletUnreadError";
  readonly code = 4100;
  constructor() {
    super(ERROR_COPY.walletUnauthorized);
  }
}

/**
 * The account a request asks its owner to confirm for; undefined for one the wallet answers on its own. A kind of
 * signature the Shop doesn't use names none.
 */
function signerOf({ method, params }: { method: string; params?: unknown[] }): string | null | undefined {
  const first = params?.[0];
  if (method === "eth_signTypedData_v4") return typeof first === "string" ? first.toLowerCase() : null;
  if (method === "eth_sendTransaction") {
    const from = (first as { from?: unknown } | undefined)?.from;
    return typeof from === "string" ? from.toLowerCase() : null;
  }
  return /sign|send/i.test(method) ? null : undefined;
}

const firstOf = (accounts: unknown): string | null => {
  const first: unknown = Array.isArray(accounts) ? accounts[0] : null;
  return typeof first === "string" && first ? first.toLowerCase() : null;
};

async function currentAccount(wallet: Eip1193Provider): Promise<string> {
  const account = firstOf(await askingAccounts(wallet, () => bounded(wallet.request({ method: "eth_accounts" }), READ_TIMEOUT_MS)).catch(() => null));
  if (!account) throw new WalletUnreadError();
  return account;
}

// One for each wallet, so a page that asks for it again keeps the one it has.
const handedOut = new WeakMap<Eip1193Provider, { account: string; guarded: Eip1193Provider }>();

async function currentChain(wallet: Eip1193Provider): Promise<number> {
  // A wallet can throw at the call itself, before it returns a promise: that is a failed read too.
  const ask = async () => wallet.request({ method: "eth_chainId" });
  const chain = Number(await bounded(ask(), READ_TIMEOUT_MS).catch(() => NaN));
  if (!Number.isSafeInteger(chain)) throw new WalletUnreadError();
  return chain;
}

/**
 * Whether `wallet` said that it left `account` or `chainId` (where that matters) since `moved` was last cleared, until
 * `stop`. One that has no events, or refuses a listener, says nothing.
 */
function leaving(wallet: Eip1193Provider, account: string, chainId?: number): { moved: boolean; stop(): void } {
  const events = eventMethods(wallet);
  const said: [string, (value: unknown) => void][] = [
    ["accountsChanged", (accounts) => { if (firstOf(accounts) !== account) state.moved = true; }],
    ["chainChanged", (chain) => { if (chainId !== undefined && Number(chain) !== chainId) state.moved = true; }],
  ];
  const each = (method: "on" | "removeListener") => {
    try {
      for (const [event, listener] of said) events?.[method].call(wallet, event, listener);
    } catch {
      // An extension can refuse a listener, or revoke access to its provider while the page is open.
    }
  };
  const state = { moved: false, stop: () => each("removeListener") };
  each("on");
  return state;
}

/** JSON-RPC's "invalid params": the wallet did nothing with the request. */
const INVALID_PARAMS = -32602;

/**
 * Sends the transaction in `args` naming the network it is for, so a wallet that left it after the last reading turns it down
 * instead of sending it there. Not every wallet compares the two, which is why its network is read before as well.
 */
async function sendOn(wallet: Eip1193Provider, args: { method: string; params?: unknown[] }, chainId: number): Promise<unknown> {
  const [transaction, ...rest] = args.params ?? [];
  try {
    return await wallet.request({ ...args, params: [{ ...(transaction as object), chainId: `0x${chainId.toString(16)}` }, ...rest] });
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code !== INVALID_PARAMS) throw e;
    const current = await currentChain(wallet).catch(() => chainId);
    throw current === chainId ? e : refusedBeforeWallet(new WrongNetworkError(current, chainId));
  }
}

/** A wallet that keeps moving is asked nothing after this many readings. */
const MOST_READINGS = 5;

/**
 * `wallet`, signing and sending only while it is on `account` and only as it. A transaction for a known network names it; any
 * other request goes to the wallet unchanged.
 */
export function accountWallet(wallet: Eip1193Provider, account: string): Eip1193Provider {
  const self = account.toLowerCase();
  const known = handedOut.get(wallet);
  if (known?.account === self) return known.guarded;
  const guarded: Eip1193Provider = {
    async request(args) {
      const signer = signerOf(args);
      if (signer === undefined) {
        const ask = () => wallet.request(args);
        return args.method === "eth_accounts" || args.method === "eth_requestAccounts" ? askingAccounts(wallet, ask) : ask();
      }
      const what = askedFor(args);
      const left = leaving(wallet, self, what?.chainId);
      try {
        // Its account and its network are two answers, and the first can be old once the second comes. So both are read again
        // when it says that it moved meanwhile, and once more in any case, for a wallet that moves without saying it.
        for (let readings = 0, good = 0; good < (what?.chainId === undefined ? 1 : 2); readings++) {
          if (readings === MOST_READINGS) throw new WalletUnreadError();
          left.moved = false;
          const [current, chain] = await Promise.all([currentAccount(wallet), what?.chainId === undefined ? undefined : currentChain(wallet)]);
          if (left.moved) continue;
          if (current !== self || signer !== self) throw new WalletAccountChangedError();
          if (what?.chainId !== undefined && chain !== what.chainId) throw refusedBeforeWallet(new WrongNetworkError(chain!, what.chainId));
          good++;
        }
        // Whoever asks checked it before this wait, which a slow wallet makes long.
        if (what && !what.review.live()) throw refusedBeforeWallet(new ReviewEndedError());
        return args.method === "eth_sendTransaction" && what?.chainId !== undefined ? sendOn(wallet, args, what.chainId) : wallet.request(args);
      } finally {
        left.stop();
      }
    },
    // Read when they are used: some wallets throw when these are read, and whoever listens expects that.
    get on() {
      return wallet.on?.bind(wallet);
    },
    get removeListener() {
      return wallet.removeListener?.bind(wallet);
    },
  };
  handedOut.set(wallet, { account: self, guarded });
  return guarded;
}
