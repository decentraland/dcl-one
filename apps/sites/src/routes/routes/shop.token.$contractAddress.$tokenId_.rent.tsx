import { useParams } from "react-router";

import Page from "@/features/shop/land/RentPage";
import { MarketplaceGate } from "@/features/shop/market/MarketplaceGate";
import { ReportedGate } from "@/features/shop/market/ReportedGate";

import { shopLoader } from "../shop/loader.server";
import { ShopPage, shopClientLoader, shopHeaders, shopMeta } from "../shop/page";

import type { Route } from "./+types/shop.token.$contractAddress.$tokenId_.rent";

export const loader = ({ request, params, context }: Route.LoaderArgs) => shopLoader("tokenRent", request, params, context);
export const clientLoader = shopClientLoader;
export const meta = shopMeta("tokenRent");
export const headers = shopHeaders;

export default function ShopTokenRentRoute() {
  const { contractAddress = "", tokenId = "" } = useParams();
  return (
    <ShopPage>
      {/* A signed-out visitor picks its period here and signs in to rent it (RentPage). */}
      <MarketplaceGate audience="web3" ethereumByEmail signedOut>
        <ReportedGate>
          {/* Another LAND's rental starts with a page of its own: nothing chosen or sent for one carries over to the next. */}
          <Page key={`${contractAddress.toLowerCase()}/${tokenId}`} />
        </ReportedGate>
      </MarketplaceGate>
    </ShopPage>
  );
}
