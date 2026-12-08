import { useMemo } from "react";
import { Outlet, useMatches } from "react-router";
import { RemoteFlagsProvider } from "@dcl/one-ui/apps/shop/remote-flags";

import type { ShopPageData } from "@/data/lib/shop/pages";

import SitesShopFrame from "../shop/host";

export const links = () => [
  { rel: "preload", as: "font", type: "font/woff2", crossOrigin: "anonymous" as const, href: "/fonts/Inter-v20-latin.woff2" },
];

export default function ShopLayout() {
  const data = useMatches().at(-1)?.loaderData as ShopPageData | null | undefined;
  const { featureFlags, featureFlagVariants } = data ?? {};
  const answer = useMemo(
    () => (featureFlags ? { flags: featureFlags, variants: featureFlagVariants ?? {} } : null),
    [featureFlags, featureFlagVariants],
  );
  return (
    <RemoteFlagsProvider answer={answer}>
      <SitesShopFrame>
        <Outlet />
      </SitesShopFrame>
    </RemoteFlagsProvider>
  );
}
