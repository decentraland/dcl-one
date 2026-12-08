// The Shop's buyer wallet from sites' sign-in, for the web Shop's host (routes/shop/host.tsx) and for the
// in-world Shop's purchases in the web Explorer's shell (routes/routes/play.tsx). How the account signs is
// a fact of the sign-in. Thirdweb and Magic accounts sign typed data through their managed wallets;
// browser-wallet accounts use the provider selected at sign-in.

import type { AuthIdentity } from "@web-core/auth/identity";
import type { ShellShopWallet } from "@play/shell/shop/purchase";
import type { WalletKind } from "@dcl/one-ui/apps/shop/session";

import { magicSigningKeyFor } from "./magic-session";
import { signInKindFor, type SignInKind } from "./signin-kind";
import { getThirdwebSession, type ThirdwebSession } from "./thirdweb/session";
import { signTypedData } from "./typed-data";
import { hasWallet, walletProvider, WalletError, type Eip1193Provider } from "./wallet";

export function sitesWalletKind(
  identity: Pick<AuthIdentity, "signer"> | null,
  facts: { inApp: ThirdwebSession | null; injected: boolean; recorded?: SignInKind | null },
): WalletKind | null {
  if (!identity) return null;
  if (inAppSessionFor(identity.signer, facts.inApp)) return "managed";
  if (facts.recorded) return facts.recorded;
  return facts.injected ? "web3" : "managed";
}

export function currentWalletKind(identity: Pick<AuthIdentity, "signer"> | null): WalletKind | null {
  if (!identity) return null;
  return sitesWalletKind(identity, { inApp: getThirdwebSession(), injected: hasWallet(), recorded: signInKindFor(identity.signer) });
}

/**
 * Whether `identity` may use the Shop's Marketplace as web3: this site recorded a web3 sign-in for it (not a guess)
 * and a browser wallet is here to sign as it. A WalletConnect sign-in keeps no session to sign with afterwards, so
 * it waits for one.
 */
export function web3Usable(identity: Pick<AuthIdentity, "signer">): boolean {
  return !inAppSessionFor(identity.signer) && signInKindFor(identity.signer) === "web3" && hasWallet();
}

export function inAppSessionFor(account: string, session: ThirdwebSession | null = getThirdwebSession()): boolean {
  return session != null && session.address.toLowerCase() === account.toLowerCase();
}

export function browserProvider(): Eip1193Provider | null {
  try {
    return walletProvider();
  } catch {
    return null;
  }
}

type TypedData = Parameters<typeof signTypedData>[0];

export function managedShopProvider(account: string, sign: (typedData: TypedData, from: string) => Promise<string> = signTypedData): Eip1193Provider {
  const self = account.toLowerCase();
  return {
    async request({ method, params }) {
      switch (method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return [self];
        case "eth_signTypedData_v4": {
          const [from, data] = (params ?? []) as [string, unknown];
          if (typeof from !== "string" || from.toLowerCase() !== self) throw new WalletError("The in-app wallet signs only for its own account.", 4100);
          return sign((typeof data === "string" ? JSON.parse(data) : data) as TypedData, self);
        }
        default:
          throw new WalletError(`The in-app wallet does not support ${method}.`, 4200);
      }
    },
  };
}

export function playShopWallet(): ShellShopWallet {
  const kind = (account: string): WalletKind | null => {
    if (inAppSessionFor(account)) return "managed";
    if (signInKindFor(account) === "managed") return magicSigningKeyFor(account) ? "managed" : null;
    return hasWallet() ? "web3" : null;
  };
  return {
    kind,
    marketplace: (account) => kind(account) === "web3" && web3Usable({ signer: account }),
    provider(account) {
      const k = kind(account);
      if (k === "managed") return managedShopProvider(account);
      return k === "web3" ? browserProvider() : null;
    },
  };
}
