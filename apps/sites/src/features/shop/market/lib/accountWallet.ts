// The browser wallet as the web Shop hands it to its pages: whatever its owner confirms there, it confirms as the account
// signed in on this site. A wallet can be on another account by the time a button is pressed, and what each page read of
// it before is no longer true: so it is read here, right before the wallet is asked, for every page at once. On another
// account the wallet is asked nothing, and the site follows it (`wallet-account-switch.ts`): the page opens again as that
// account, or asks it to sign in. An email account's in-app signer names its own account and needs none of this.

import { RefusedBeforeWallet } from "@dcl/one-ui/apps/shop/checkout/chain/wallet";
import { ERROR_COPY } from "@shop/checkout/lib/errors";
import { bounded, READ_TIMEOUT_MS } from "@web-core/bounded";
import type { Eip1193Provider } from "@web-core/auth/eip1193";

import { noteWalletAccounts } from "@/data/lib/auth/wallet-account-switch";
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

async function currentAccount(wallet: Eip1193Provider): Promise<string> {
  const accounts = await bounded(wallet.request({ method: "eth_accounts" }), READ_TIMEOUT_MS).catch(() => null);
  noteWalletAccounts(wallet, accounts);
  const first: unknown = Array.isArray(accounts) ? accounts[0] : null;
  if (typeof first !== "string" || !first) throw new WalletUnreadError();
  return first.toLowerCase();
}

// One for each wallet, so a page that asks for it again keeps the one it has.
const handedOut = new WeakMap<Eip1193Provider, { account: string; guarded: Eip1193Provider }>();

/** `wallet`, signing and sending only while it is on `account` and only as it. Any other request goes to it unchanged. */
export function accountWallet(wallet: Eip1193Provider, account: string): Eip1193Provider {
  const self = account.toLowerCase();
  const known = handedOut.get(wallet);
  if (known?.account === self) return known.guarded;
  const guarded: Eip1193Provider = {
    async request(args) {
      const signer = signerOf(args);
      if (signer === undefined) {
        const answer = await wallet.request(args);
        if (args.method === "eth_accounts" || args.method === "eth_requestAccounts") noteWalletAccounts(wallet, answer);
        return answer;
      }
      if ((await currentAccount(wallet)) !== self || signer !== self) throw new WalletAccountChangedError();
      return wallet.request(args);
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
