import { useMemo } from "react";
import {
  Outlet,
  redirect,
  useRevalidator,
  useRouteError,
  type LoaderFunctionArgs,
  type RouteObject,
} from "react-router";

import ShopChrome from "./frames/ShopChrome";
import type { ShopHost } from "./native-contract";
import { nativeShopPages } from "./native-pages";
import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import type { AuthIdentity } from "@web-core/auth/identity";

import { legacyShopTarget } from "@/core/lib/shop/redirects";
import { useAuth } from "@/data/lib/auth/context";
import ChromeNavBridge from "@/features/components/chrome/ChromeNavBridge";

import { ShopProviders } from "./host";

function Failure() {
  const error = useRouteError();
  const retry = useRevalidator();
  return (
    <section className="mk-native__status" role="alert">
      <h2>Couldn't open the Shop</h2>
      <p>
        {error instanceof Error
          ? error.message
          : "This screen is unavailable. Please try again."}
      </p>
      <button type="button" onClick={() => void retry.revalidate()}>
        Try again
      </button>
    </section>
  );
}

function legacyRedirect({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  return redirect(
    legacyShopTarget(url.pathname, url.search, url.hash) ?? "/shop/overview",
  );
}

function nativeWalletHost(
  host: ShopHost,
  identity: AuthIdentity | null,
): ShopWalletHost {
  return {
    identity,
    walletKind: identity
      ? (host.walletKind ?? (host.walletProvider ? "web3" : "managed"))
      : null,
    provider: host.walletProvider ? () => host.walletProvider!() : null,
    onSignIn: () => host.onSignIn(),
    onConnectWallet: () => host.onSignIn(),
    onSwitchAccount: () => host.onSignIn(),
  };
}

function NativeLayout({ host }: { host: ShopHost }) {
  const { identity } = useAuth();
  const walletHost = useMemo(
    () => nativeWalletHost(host, identity as AuthIdentity | null),
    [host, identity],
  );
  const services = useMemo(
    () => ({ openExternal: (url: string) => host.onExternalLink(url) }),
    [host],
  );
  return (
    <ChromeNavBridge>
      <ShopProviders host={walletHost} services={services}>
        <ShopChrome>
          <div className="mk-native__view">
            <Outlet />
          </div>
        </ShopChrome>
      </ShopProviders>
    </ChromeNavBridge>
  );
}

export function nativeShopRoutes(host: ShopHost): RouteObject[] {
  return [
    {
      id: "root",
      element: <NativeLayout host={host} />,
      ErrorBoundary: Failure,
      children: [
        {
          path: "/shop",
          children: [{ index: true, loader: legacyRedirect }, ...nativeShopPages],
        },
        { path: "/marketplace", loader: legacyRedirect },
        { path: "/marketplace/*", loader: legacyRedirect },
        { path: "*", loader: () => redirect("/shop/overview") },
      ],
    },
  ];
}
