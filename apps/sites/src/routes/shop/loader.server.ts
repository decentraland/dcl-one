import { data, type RouterContextProvider } from "react-router";

import type { ShopPageId } from "@shop/route-pages";

import { sidLoader } from "@/core/lib/telemetry/page-loader";
import { publicResponseContext } from "@/core/lib/telemetry/session";
import { track } from "@/core/lib/telemetry/track";
import { loadShopPage } from "@/data/lib/shop/pages.server";

export async function shopLoader(
  page: ShopPageId,
  request: Request,
  params: Record<string, string | undefined>,
  context: Readonly<RouterContextProvider>,
) {
  const load = await loadShopPage(page, { request, params });
  if (context.get(publicResponseContext)) return data(load.data, { status: load.status });
  const session = sidLoader(request, context);
  const url = new URL(request.url);
  if (page === "itemDetail" && url.searchParams.get("src") === "ffw") {
    const listing = load.data.queries.find(([key]) => key[0] === "shop-item");
    track(
      "ffw_shop_landing",
      { item_id: `${params.contractAddress ?? ""}-${params.itemId ?? ""}`.toLowerCase(), nid: url.searchParams.get("nid") ?? "", on_sale: !!listing?.[1] },
      { sid: session.sid, story: "notifications/first-wear", requestUserAgent: request.headers.get("user-agent") },
    );
  }
  return session.wrap({ ...load.data, sid: session.sid }, { status: load.status });
}
