import { Navigate, useParams } from "react-router";

import { landCategoryOf } from "@shop/land/contracts";
import { shopPath } from "@shop/route-pages";

import Page from "@/features/shop/land/ManageAsset";
import { MarketplaceGate } from "@/features/shop/market/MarketplaceGate";

import { shopLoader } from "../shop/loader.server";
import { ShopPage, shopClientLoader, shopHeaders, shopMeta } from "../shop/page";

import type { Route } from "./+types/shop.token.$contractAddress.$tokenId_.manage";

export const loader = ({ request, params, context }: Route.LoaderArgs) => shopLoader("tokenManage", request, params, context);
export const clientLoader = shopClientLoader;
export const meta = shopMeta("tokenManage");
export const headers = shopHeaders;

/** Where LAND is managed. Any other token is managed from its own page. */
export default function ShopTokenManageRoute() {
  const { contractAddress = "", tokenId = "" } = useParams();
  if (!landCategoryOf(contractAddress)) return <Navigate to={shopPath("tokenDetail", { contractAddress, tokenId })} replace />;
  return (
    <ShopPage>
      <MarketplaceGate audience="web3" ethereumByEmail signsInAgain>
        <Page />
      </MarketplaceGate>
    </ShopPage>
  );
}
