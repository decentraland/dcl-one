import Page from "@/features/shop/market/pages/TokenBid";
import { ReportedGate } from "@/features/shop/market/ReportedGate";

import { shopLoader } from "../shop/loader.server";
import { ShopPage, shopClientLoader, shopHeaders, shopMeta } from "../shop/page";

import type { Route } from "./+types/shop.token.$contractAddress.$tokenId_.bid";

export const loader = ({ request, params, context }: Route.LoaderArgs) => shopLoader("tokenBid", request, params, context);
export const clientLoader = shopClientLoader;
export const meta = shopMeta("tokenBid");
export const headers = shopHeaders;

export default function ShopTokenBidRoute() {
  return (
    <ShopPage>
      <ReportedGate>
        <Page />
      </ReportedGate>
    </ShopPage>
  );
}
