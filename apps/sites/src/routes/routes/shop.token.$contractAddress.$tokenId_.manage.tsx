import { Navigate, redirect, useLocation, useParams } from "react-router";

import { landCategoryOf } from "@shop/land/contracts";
import { shopPath } from "@shop/route-pages";

import { MANAGE_HASH } from "@/features/shop/land/links";

import type { Route } from "./+types/shop.token.$contractAddress.$tokenId_.manage";

/** Every token is managed from its own page. A LAND's asks whoever isn't signed in to, for this address. */
const ownPage = ({ contractAddress = "", tokenId = "" }: { contractAddress?: string; tokenId?: string }, search: string) =>
  `${shopPath("tokenDetail", { contractAddress, tokenId })}${search}${landCategoryOf(contractAddress) ? MANAGE_HASH : ""}`;

export const loader = ({ request, params }: Route.LoaderArgs) => redirect(ownPage(params, new URL(request.url).search));

/** The Shop's own router, where no server answers, reads this page alone. */
export default function ShopTokenManageRoute() {
  const params = useParams();
  const { search } = useLocation();
  return <Navigate to={ownPage(params, search)} replace />;
}
