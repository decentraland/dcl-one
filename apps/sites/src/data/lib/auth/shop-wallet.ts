// The Shop's buyer wallet from sites' sign-in, for the web Shop's host (routes/shop/host.tsx) and for the
// in-world Shop's purchases in the web Explorer's shell (routes/routes/play.tsx). How the account signs is
// a fact of the sign-in. Thirdweb and Magic accounts sign typed data through their managed wallets;
// browser-wallet accounts use the provider selected at sign-in.

import type { AuthIdentity } from "@web-core/auth/identity";
import type { ShellShopWallet } from "@play/shell/shop/purchase";
import type { WalletKind } from "@dcl/one-ui/apps/shop/session";
import { registerBoundSender, registerBoundSigner, typedDataSnapshot, type ConfirmedIntent } from "@shop/market/lib/intentProvider";
import { isEthereumChain, type EthereumChainId, type EthereumPurchaseIntent, type SendRequest, type SendStep } from "@shop/market/lib/sendIntent";
import { intentClass, type IntentClass } from "@shop/market/lib/resaleIntent";
import { boundKind, checkSigningIntent, type BidIntent, type ListingIntent, type RentalIntent, type SigningIntent } from "@shop/market/lib/signingIntent";

import { landChainId } from "../shop/land-chain";
import { magicSigningKeyFor } from "./magic-session";
import { signInKindFor, type SignInKind } from "./signin-kind";
import { getThirdwebSession, type ThirdwebSession } from "./thirdweb/session";
import type { ManagedTypedDataCheck } from "./managed-typed-data";
import { holdConfirmed, managedSignIn, signTypedData, type Confirmed } from "./typed-data";
import { hasWallet, walletProvider, WalletError, type Eip1193Provider } from "./wallet";

/**
 * How the signed identity was made, as the sign-in recorded it (`signin-kind.ts`): a browser wallet or
 * WalletConnect is web3, an in-app (thirdweb) or Magic account managed. An in-app session for the same
 * account is managed whatever the record says. An identity this site never recorded (signed before the
 * record existed, or shared from another site) is guessed as before: web3 while a browser wallet is
 * present. The guess serves signing only; the Marketplace needs `web3Usable`.
 *
 * With neither here, the web Shop still takes the identity for managed, as it always has: its pages
 * browse, quote and send the buyer to sign in again when the in-app signer has no session. The /play
 * shell (`playShopWallet`) answers none instead, because the in-world Shop offers a purchase only when
 * something on this page can sign it, and says why not otherwise.
 */
export function sitesWalletKind(
  identity: Pick<AuthIdentity, "signer"> | null,
  facts: { inApp: ThirdwebSession | null; injected: boolean; recorded?: SignInKind | null },
): WalletKind | null {
  if (!identity) return null;
  if (inAppSessionFor(identity.signer, facts.inApp)) return "managed";
  if (facts.recorded) return facts.recorded;
  return facts.injected ? "web3" : "managed";
}

/** `identity`'s kind from this browser's facts: its in-app session, its sign-in record, a browser wallet. */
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

/**
 * How `identity` signed in, when this site recorded it and nothing here signs as it now: an email account's in-app signer is
 * gone, or no browser wallet is here (WalletConnect keeps no session, and an extension can be removed). Null while something
 * signs, and for a sign-in this site never recorded, which is only guessed.
 */
export function signerAway(identity: Pick<AuthIdentity, "signer">): SignInKind | null {
  const recorded = signInKindFor(identity.signer);
  if (recorded === "web3") return inAppSessionFor(identity.signer) || hasWallet() ? null : "web3";
  return recorded === "managed" && !managedSignerFor(identity.signer) ? "managed" : null;
}

/** Whether this browser's in-app (thirdweb) session is `account`'s. */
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

/** Sends one step of a confirmed Ethereum purchase for `account` (`features/shop/market/ethereum/sender.ts`). */
export type EthereumSend = (account: string, tx: SendRequest, intent: ConfirmedIntent<EthereumPurchaseIntent>, step: SendStep, live: () => boolean) => Promise<string>;

// Unless the host hands it a sender, the in-app wallet sends nothing: only the web Shop's host does
// (routes/shop/host.tsx), so the in-world Shop, /play and the creators' pages never send a purchase on Ethereum.
const noSend: EthereumSend = async () => {
  throw new WalletError("The in-app wallet does not send purchases on Ethereum here.", 4200);
};

/** Signs `account`'s confirmed offer on a token on Ethereum, or its listing of one for sale or for rent (`features/shop/market/ethereum/offerSigner.ts`). */
export type EthereumOfferSign = (account: string, typedData: unknown, intent: BidIntent | ListingIntent | RentalIntent, live: () => boolean) => Promise<string>;

const noOffer: EthereumOfferSign = async () => {
  throw new WalletError("The in-app wallet does not sign offers or listings on Ethereum here.", 4200);
};

/**
 * The web Shop's word on a step of an email account's resale (`resaleIntent.ts`: a marketplace's permission, the old
 * listing's cancellation, the new listing, an offer's acceptance), which the in-app signer asks before it signs one
 * (`features/shop/seller/lib/resaleAuthority.ts`): it refuses with a 4100 `WalletError` unless the step belongs to the
 * operation the account's screen reviewed, and answers what must still hold until the signature is handed back.
 */
export type ResaleAuthority = (
  account: string,
  intent: ConfirmedIntent,
  typedData: unknown,
  step: Extract<IntentClass, { kind: "resale" }>,
) => Promise<() => boolean>;

// Unless the host hands it one, the in-app wallet signs no resale step: only the web Shop's host does (routes/shop/host.tsx),
// so the in-world Shop, /play and the creators' pages never sell, re-price or take down a resale, or accept an offer, whatever the switch says.
const noResale: ResaleAuthority = async () => {
  throw new WalletError("The in-app wallet does not sell or take down listings here.", 4100);
};

/** The class of a confirmed intent for the in-app signer; one of no known shape is refused before anything is signed. */
function classOf(intent: SigningIntent): IntentClass {
  try {
    return intentClass(intent);
  } catch {
    throw new WalletError("This isn't what you confirmed, so nothing was signed.", 4100);
  }
}

// One check for the page, so the collections it confirms are remembered across the providers it hands out. It loads on
// the first signature: the contract tables it reads stay out of the pages that never sign.
let pageCheck: Promise<ManagedTypedDataCheck> | null = null;
const managedCheck: ManagedTypedDataCheck = async (typedData) => {
  pageCheck ??= import("./managed-typed-data").then(
    (module) => module.managedTypedDataCheck(),
    (error: unknown) => {
      pageCheck = null;
      throw error;
    },
  );
  return (await pageCheck)(typedData);
};

/**
 * The managed (in-app) wallet as the Shop's signing seam: it names its account and signs EIP-712 data
 * through the in-app signer, which is all the relayed rails (credits, approvals) ask of it. It holds
 * no gas and sends nothing itself, so every other request is refused; reads go over the Shop's RPC.
 * Nothing asks the account before it signs, so `check` decides what it signs: Decentraland's contracts
 * on Polygon (`managed-typed-data.ts`). A trade, an NFT transfer or a marketplace's permission over a collection hands the
 * account's assets on terms only its screen knows, so it is signed only through the screen's confirmed intent
 * (`@shop/market/lib/intentProvider`), never on a plain request. Likewise it sends nothing on a plain request: a
 * purchase on Ethereum paid from the account's own ETH and MANA is sent only through the screen's confirmed intent, by
 * `send`, a step at a time, which the host hands it (none: it sends nothing). And an offer on a token there, or its listing for sale or for rent, is signed only
 * by `signOffer`, with a check of its own: `check` takes nothing on Ethereum, so nothing else is ever signed there.
 * On Polygon, a step of a resale (a marketplace's permission, a resale listing or its cancellation, an offer's acceptance) is signed only as `resale`
 * allows, which the web Shop's host alone hands it (none: never), for as long as it holds.
 */
export function managedShopProvider(
  account: string,
  sign: (typedData: TypedData, from: string, confirmed?: Confirmed) => Promise<string> = signTypedData,
  check: ManagedTypedDataCheck = managedCheck,
  send: EthereumSend = noSend,
  signOffer: EthereumOfferSign = noOffer,
  resale: ResaleAuthority = noResale,
): Eip1193Provider {
  const self = account.toLowerCase();
  // `live`: the confirmation a bound signature is for, signed by the sign-in there when it was asked. The check may wait (a
  // collection's lookup), and so may the signer (Magic's login proof): both are read after each, and once more before the
  // signature is handed back, so an attempt that ended, or a sign-in that changed (even to a new one of this account),
  // gets nothing.
  const signChecked = async (from: unknown, typed: unknown, live?: () => boolean): Promise<string> => {
    if (typeof from !== "string" || from.toLowerCase() !== self) throw new WalletError("The in-app wallet signs only for its own account.", 4100);
    const confirmed: Confirmed | undefined = live ? { live, signIn: managedSignIn(self) } : undefined;
    const held = () => {
      if (confirmed) holdConfirmed(self, confirmed);
    };
    await check(typed);
    held();
    const signature = await (confirmed ? sign(typed as TypedData, self, confirmed) : sign(typed as TypedData, self));
    held();
    return signature;
  };
  const provider: Eip1193Provider = {
    async request({ method, params }) {
      switch (method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return [self];
        case "eth_signTypedData_v4": {
          const [from, data] = (params ?? []) as [string, unknown];
          // One private copy, checked and then signed: a caller still holding the object can't change it in between.
          const typed = typedDataSnapshot(data);
          if (typed === null || typeof typed !== "object") throw new WalletError("The in-app wallet signs only EIP-712 typed data.", 4100);
          if (boundKind(typed) !== null) throw new WalletError("The in-app wallet signs this only for what you confirmed.", 4100);
          return signChecked(from, typed);
        }
        default:
          throw new WalletError(`The in-app wallet does not support ${method}.`, 4200);
      }
    },
  };
  registerBoundSigner(provider, async (from, typed, intent, live) => {
    // Checked again here, by the signer: the intent is the screen's, the typed data the builder's.
    checkSigningIntent(intent, typed);
    if (intent.account.toLowerCase() !== self) throw new WalletError("The in-app wallet signs only for its own account.", 4100);
    // On Ethereum, an offer or a listing of a token has a check and a signer of its own. A LAND is offered for rent only there.
    const trades = intent.kind === "bid" || intent.kind === "rentalListing" || (intent.kind === "listing" && intent.asset.kind === "token");
    if (trades && isEthereumChain(intent.chainId) && from.toLowerCase() === self) return signOffer(self, typed, intent, live);
    const step = classOf(intent);
    // A resale step holds only while the web Shop's operation does: read with the confirmation at every point the signer
    // reads it, the check's and Magic's waits included, and once more before the signature is handed back.
    let held = live;
    if (step.kind === "resale") {
      const holds = await resale(self, intent, typed, step);
      held = () => live() && holds();
    }
    return signChecked(from, typed, held);
  });
  registerBoundSender(
    provider,
    async (tx, intent, step, live) => {
      if (intent.account.toLowerCase() !== self || tx.from.toLowerCase() !== self) throw new WalletError("The in-app wallet sends only for its own account.", 4100);
      return send(self, tx, intent, step, live);
    },
    () => landChainId() as EthereumChainId,
  );
  return provider;
}

/**
 * Whether a managed (in-app) signer can sign for `account` on this page: its thirdweb session, or a recorded Magic
 * sign-in whose signing key is here. The web Shop's host and the in-world Shop's wallet both read it.
 */
export function managedSignerFor(account: string): boolean {
  if (inAppSessionFor(account)) return true;
  return signInKindFor(account) === "managed" && !!magicSigningKeyFor(account);
}

/**
 * The in-world Shop offers a purchase only when the login can sign on this page. A managed login
 * needs its own session even when a browser wallet is installed.
 */
export function playShopWallet(): ShellShopWallet {
  const kind = (account: string): WalletKind | null => {
    if (managedSignerFor(account)) return "managed";
    if (signInKindFor(account) === "managed") return null;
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
