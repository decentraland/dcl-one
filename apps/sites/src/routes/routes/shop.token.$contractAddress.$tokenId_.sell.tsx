import Page from "@/features/shop/seller/pages/TokenSell";
import { MarketplaceGate } from "@/features/shop/market/MarketplaceGate";
import { ReportedGate } from "@/features/shop/market/ReportedGate";

import { shopLoader } from "../shop/loader.server";
import { ShopPage, shopClientLoader, shopHeaders, shopMeta } from "../shop/page";

import type { Route } from "./+types/shop.token.$contractAddress.$tokenId_.sell";

export const loader = ({ request, params, context }: Route.LoaderArgs) => shopLoader("tokenSell", request, params, context);
export const clientLoader = shopClientLoader;
export const meta = shopMeta("tokenSell");
export const headers = shopHeaders;

export default function ShopTokenSellRoute() {
  return (
    <ShopPage>
      <MarketplaceGate audience="web3" emailTrading>
        <ReportedGate>
          <Page />
        </ReportedGate>
      </MarketplaceGate>
    </ShopPage>
  );
}
