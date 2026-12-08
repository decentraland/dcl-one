import { redirect } from "react-router";

import { marketplaceTarget } from "@/core/lib/shop/redirects";

import type { Route } from "./+types/marketplace.$";

export function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  return redirect(marketplaceTarget(url.pathname, url.search) ?? "/shop/overview", 308);
}

export function clientLoader({ request }: Route.ClientLoaderArgs) {
  const url = new URL(request.url);
  return redirect(marketplaceTarget(url.pathname, url.search, url.hash) ?? "/shop/overview");
}

export default function MarketplaceRedirect() {
  return null;
}
