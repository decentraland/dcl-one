// The website supplies its recorded sign-in kind, account signer and API client to the Shop.
import { useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useLocation } from "react-router";

import { useChromeAuth } from "@dcl/one-ui";
import { ItemPreviewSession } from "@dcl/one-ui/apps/shop/preview";
import { RemoteFlagsProvider } from "@dcl/one-ui/apps/shop/remote-flags";
import { identitySigner } from "@web-core/auth/shopRequest";
import { ShopServicesProvider, useShopServices, type ShopServices } from "@/features/shop/checkout/services";
import ShopChrome from "./frames/ShopChrome";
import { accountWallet } from "@/features/shop/market/lib/accountWallet";
import { markShopSignIn, reportSignedOutThen, useShopPageViewed, useShopSignInReports } from "@/features/shop/market/lib/funnelEvents";
import { ShopManaHeldProvider } from "@/features/shop/market/mana-held";
import ShopCreditsChip from "./frames/ShopCreditsChip";
import { ShopDataAgain } from "@/features/shop/market/lib/ShopDataAgain";
import { ShopWalletProvider, useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import type { AuthIdentity } from "@web-core/auth/identity";

import { useAuth } from "@/data/lib/auth/index";
import { hasMagicSession } from "@/data/lib/auth/magic-session";
import { browserProvider, currentWalletKind, managedShopProvider, managedSignerFor, signerAway, web3Usable, type EthereumOfferSign, type EthereumSend, type ResaleAuthority } from "@/data/lib/auth/shop-wallet";
import { installSitesShopClient } from "@/data/lib/auth/shop-client";
import { readDappsFlags } from "@/data/lib/feature-flags.browser";
import { openSignIn } from "@/features/components/auth/signin-store";
import SitesTopBar from "@/features/components/chrome/SitesTopBar";

const noSubscription = () => () => {};

// The web Shop's in-app wallet sends an email account's confirmed purchases on Ethereum; the code loads on the first send.
const shopEthereumSend: EthereumSend = async (account, tx, intent, step, live) => {
  const { defaultEthereumSend } = await import("@/features/shop/market/ethereum/defaultSender");
  return defaultEthereumSend(account, tx, intent, step, live);
};

// It also signs the account's confirmed offers and listings on Ethereum, which its everyday check never takes.
const shopEthereumOffer: EthereumOfferSign = async (account, typedData, intent, live) => {
  const { defaultEthereumOffer } = await import("@/features/shop/market/ethereum/defaultSender");
  return defaultEthereumOffer(account, typedData, intent, live);
};

// And it signs the steps of an email account's resale its screens reviewed (`dapps-shop-email-trading`); no other host does.
const shopResale: ResaleAuthority = async (...args) => {
  const { webShopResale } = await import("@/features/shop/seller/lib/resaleAuthority");
  return webShopResale(...args);
};

/** The browser wallet, for `account` alone (`accountWallet`). */
function browserWalletOf(account: string) {
  const wallet = browserProvider();
  return wallet && accountWallet(wallet, account);
}

/** The wallet host for the Shop from sites' auth; the return destination is the page the buyer is on. */
export function useSitesShopHost(): ShopWalletHost {
  const auth = useAuth();
  // The session lives in localStorage, which the server and the hydrating render cannot read: until
  // hydration is over, a null identity is unknown rather than signed out.
  const hydrated = useSyncExternalStore(noSubscription, () => true, () => false);
  const location = useLocation();
  const identity = auth.identity as AuthIdentity | null;
  const returnTo = useRef("");
  returnTo.current = `${location.pathname}${location.search}${location.hash}`;
  const { disconnect } = auth;
  // A sign-in is ending: the login page opens once it has, so another press meanwhile, when nobody is signed in anymore, opens nothing.
  const ending = useRef(false);
  return useMemo<ShopWalletHost>(() => {
    const walletKind = typeof window === "undefined" ? null : currentWalletKind(identity);
    const signIn = (opts?: { returnTo?: string }) => {
      if (ending.current) return;
      markShopSignIn();
      openSignIn({ redirectTo: opts?.returnTo ?? returnTo.current });
    };
    // Signing in again leaves the page: Magic's logout gets to finish first, and the visitor comes back to where they pressed.
    const signInAfresh = (opts?: { returnTo?: string }) => {
      if (ending.current) return;
      ending.current = true;
      const redirectTo = opts?.returnTo ?? returnTo.current;
      void disconnect()
        .finally(() => void (ending.current = false))
        .then(() => {
          markShopSignIn();
          openSignIn({ redirectTo });
        });
    };
    return {
      identity,
      walletKind,
      // A managed login signs through its in-app signer: a thirdweb session or a Magic sign-in (as the in-world Shop's wallet).
      provider:
        identity && walletKind === "web3"
          ? () => browserWalletOf(identity.signer)
          : identity && managedSignerFor(identity.signer)
            ? () => managedShopProvider(identity.signer, undefined, undefined, shopEthereumSend, shopEthereumOffer, shopResale)
            : null,
      // The login page sends an account that is signed in straight back. One whose in-app signer isn't here needs a new
      // sign-in to get it, so the one it has ends first. The same for one that is only guessed to be a wallet's.
      onSignIn: (opts) => (identity && (walletKind === "managed" ? !managedSignerFor(identity.signer) : !web3Usable(identity) && !signerAway(identity)) ? signInAfresh(opts) : signIn(opts)),
      // The same for an account whose wallet isn't here: the one it connects is a new sign-in.
      onConnectWallet: () => (identity && signerAway(identity) === "web3" ? signInAfresh() : signIn()),
      onSwitchAccount: () => signInAfresh(),
      resolving: !hydrated,
      web3Usable: typeof window === "undefined" || !identity ? true : web3Usable(identity),
      signerAway: () => (typeof window === "undefined" || !identity ? null : signerAway(identity)),
    };
  }, [identity, disconnect, hydrated]);
}

/** The providers every Shop page needs, for a host that already knows its wallet host. */
export function ShopProviders({ host, services, children }: { host: ShopWalletHost; services?: Partial<ShopServices>; children: ReactNode }) {
  const value = useMemo<Partial<ShopServices>>(
    () => ({ signer: identitySigner(host.identity), ...services }),
    [host.identity, services],
  );
  return (
    <RemoteFlagsProvider reader={readDappsFlags}>
      <ShopWalletProvider host={host}>
        <ShopServicesProvider value={value}>
          <ShopDataAgain />
          <ShopManaHeldProvider>{children}</ShopManaHeldProvider>
        </ShopServicesProvider>
      </ShopWalletProvider>
    </RemoteFlagsProvider>
  );
}

/** The web Shop's top bar, over the session and services the providers above it give. */
export function ShopTopBar() {
  const { reader } = useShopServices();
  const wallet = useShopWallet();
  const { onSignOut } = useChromeAuth();
  return (
    <SitesTopBar
      manaReader={reader}
      variant="sites"
      shadeOnScroll
      active="shop"
      signedIn={wallet.session.kind !== "signedOut"}
      account={wallet.account ?? undefined}
      onSignIn={wallet.host?.onSignIn}
      onSignOut={onSignOut && (() => reportSignedOutThen(onSignOut))}
      balances={<ShopCreditsChip />}
    />
  );
}

function BrowseSession({ children }: { children: ReactNode }) {
  const { account } = useShopWallet();
  return <ItemPreviewSession account={account ?? null}>{children}</ItemPreviewSession>;
}

/** Identifies the signed-in account to the Shop's Segment source and reports a sign-in the visitor came back from. */
export function useShopAccountReports(host: ShopWalletHost): void {
  const signedIn = !host.resolving && !!host.identity;
  useShopSignInReports(signedIn ? (host.walletKind === "managed" && hasMagicSession() ? "magic" : "wallet") : null);
}

/** The web Shop frame and its document session. */
export default function SitesShopFrame({ children }: { children: ReactNode }) {
  useState(installSitesShopClient);
  useShopPageViewed();
  const host = useSitesShopHost();
  useShopAccountReports(host);
  return (
    <ShopProviders host={host}>
      <ShopChrome topbar={<ShopTopBar />}>
        <BrowseSession>{children}</BrowseSession>
      </ShopChrome>
    </ShopProviders>
  );
}
