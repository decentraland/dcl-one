// The versioned, same-document contract between the Explorer and the Shop runtime: no frame, cookies or second login.
// The host supplies its identity and wallet provider; the runtime navigates inside the Explorer's route.

import type { AuthIdentity } from "@web-core/auth/identity";
import type { Eip1193Provider } from "@web-core/auth/eip1193";

export type ShopHost = {
  identity: AuthIdentity | null;
  path: string;
  onNavigate(path: string): void;
  onSignIn(): void;
  onExternalLink(url: string): void;
  walletProvider?(): Eip1193Provider | null;
  walletKind?: "web3" | "managed";
};

export type ShopMount = {
  updateIdentity(identity: AuthIdentity | null): void;
  navigate(path: string): void;
  unmount(): void;
};

export type ShopRuntime = {
  version: 1;
  mount(container: HTMLElement, host: ShopHost): ShopMount;
};

export function isShopPath(path: string): boolean {
  return /^\/(?:shop|marketplace)(?:[/?#]|$)/.test(path);
}

export type MarketplaceHost = ShopHost;
export type MarketplaceMount = ShopMount;
export type MarketplaceRuntime = ShopRuntime;
export const isMarketplacePath = isShopPath;
