import { CREATOR_HUB_HOME, CREATOR_HUB_SCOPE, creatorHubHost, type CreatorHubHost } from "@web-core/creator-hub-host";
import { embedEscapeHref, installEmbedGuards } from "@/core/lib/embed";

import { claimWalletCookieOnUse, setHostIdentity } from "@/data/lib/auth/session";
import type { AuthIdentity } from "@/data/lib/auth/types";
import { installHostWalletProvider } from "@/data/lib/auth/wallet";
import { installHostSignIn } from "../auth/signin-store";

// A document framed by the Explorer's Create panel (its explorer-host protocol, version 1)
// runs on the Explorer's session: its identity, sign-in and wallet, never the website's own login.

let adopted: CreatorHubHost | null = null;

function own(identity: AuthIdentity | null): AuthIdentity | null {
  return identity ? (JSON.parse(JSON.stringify(identity)) as AuthIdentity) : null;
}

export function adoptExplorerHost(win: Window): CreatorHubHost | null {
  const host = creatorHubHost(win);
  if (!host) return null;
  setHostIdentity(own(host.identity()));
  installHostSignIn(() => host.signIn());
  installHostWalletProvider(() => host.walletProvider());
  adopted = host;
  return host;
}

export function explorerHost(): CreatorHubHost | null {
  return adopted;
}

let accountReloads = 0;

export function reloadingForAccount(): boolean {
  return accountReloads > 0;
}

export function followExplorerIdentity(win: Window, onChange: () => void | Promise<void>): () => void {
  if (!adopted) return () => {};
  const off = adopted.subscribe((identity) => {
    setHostIdentity(own(identity));
    accountReloads++;
    let reloading: void | Promise<void> = undefined;
    try {
      reloading = onChange();
    } finally {
      void Promise.resolve(reloading).finally(() => {
        accountReloads--;
      });
    }
  });
  win.addEventListener("pagehide", off);
  return () => {
    win.removeEventListener("pagehide", off);
    off();
  };
}

/**
 * The framed hub's side of the contract: links leaving /create go to the Explorer, Escape stays
 * the hub's, the Explorer's account switches reload the page's data (`reload`), and the wallet
 * cookie is taken back for the Explorer account whenever the hub is used again, since a website
 * tab used meanwhile points it at the website's own account.
 */
export function installHubFrame(win: Window, host: CreatorHubHost, reload: () => void | Promise<void>): () => void {
  const offGuards = installEmbedGuards(win, { scope: CREATOR_HUB_SCOPE, open: (url) => host.openLink(url) });
  const offIdentity = followExplorerIdentity(win, reload);
  const offClaim = claimWalletCookieOnUse(win);
  return () => {
    offGuards();
    offIdentity();
    offClaim();
  };
}

type HubLocation = { pathname: string; search: string; hash: string; key: string };

export function hubLocationKeeper(host: CreatorHubHost): (location: HubLocation, base: string) => string | null {
  let last: string | null = null;
  let handled: string | null = null;
  return (location, base) => {
    const href = embedEscapeHref(location.pathname, location.search, location.hash, CREATOR_HUB_SCOPE);
    if (!href) {
      last = location.pathname + location.search + location.hash;
      return null;
    }
    if (handled === location.key) return null;
    handled = location.key;
    host.openLink(new URL(href, base).href);
    return last ?? CREATOR_HUB_HOME;
  };
}

export function hubAccountActions(signOut: () => void): { onSignOut?: () => void; onSwitchAccount?: () => void } {
  const host = adopted;
  return host ? { onSwitchAccount: () => host.signIn() } : { onSignOut: signOut };
}
