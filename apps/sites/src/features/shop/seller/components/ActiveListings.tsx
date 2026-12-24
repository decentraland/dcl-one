import { queryOptions, useQuery } from "@tanstack/react-query";
import { ShopActiveListings, ShopCatalogueManaAmount } from "@dcl/one-ui";
import { LEGACY_MARKETPLACE } from "@shop/market/lib/contracts";
import { parseManaWei } from "@shop/model/money";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { USD_PRICE_TEXT, usdPrice } from "../../market/components/AssetTile";
import { useIsOwner, type TokenRecord } from "../../market/components/TokenAction";
import { formatDate, manaNetworkOf } from "../../market/components/kit";
import { priceAmount, tradePrice } from "../../market/lib/trades";
import { type RecoveryOrder, type SellerOrder, fetchOwnListings, fetchOwnTrade, orderKey } from "../../market/purchase/ownListing";

const listingKeys = {
  book: (token: TokenRecord, recovery?: RecoveryOrder) =>
    ["private", token.owner.toLowerCase(), "shop", "seller-listings", token.chainId, token.contractAddress, token.tokenId, recovery] as const,
  amount: (order: SellerOrder) =>
    ["private", order.owner.toLowerCase(), "shop", "listing-amount", order.contractAddress, order.tokenId, orderKey(order), order.price] as const,
};

function sellerListingsOptions(token: TokenRecord, recovery?: RecoveryOrder) {
  return queryOptions({
    queryKey: listingKeys.book(token, recovery),
    queryFn: ({ signal }) => fetchOwnListings(shopClient(), token.owner, token, recovery, signal),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

export function useSellerListings(token: TokenRecord, recovery?: RecoveryOrder) {
  const owner = useIsOwner(token);
  return useQuery({ ...sellerListingsOptions(token, recovery), enabled: owner });
}

const NO_ORDER: SellerOrder = { owner: "", id: "", price: "0", chainId: 0, contractAddress: "", tokenId: "", marketplaceAddress: "", tradeId: null, expiresAt: null };

/** The row's own signed listing, at a price that isn't one amount of MANA or dollars. */
export const UNREADABLE = "unreadable";

function listingAmountOptions(order: SellerOrder) {
  return queryOptions({
    queryKey: listingKeys.amount(order),
    gcTime: 0,
    enabled: !!order.tradeId,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (!order.tradeId || !order.tokenId) return null;
      const trade = await fetchOwnTrade(order.tradeId, order.owner, { ...order, tokenId: order.tokenId }, signal);
      if (!trade || trade.contract.toLowerCase() !== order.marketplaceAddress.toLowerCase()) return null;
      return tradePrice(trade) ?? UNREADABLE;
    },
  });
}

/** The price a signed listing was signed at, which says its currency: null when it isn't `order`'s, `UNREADABLE` when it is and its price can't be told. */
export function useSignedPrice(order: SellerOrder | null) {
  return useQuery({
    ...listingAmountOptions(order ?? NO_ORDER),
    enabled: !!order?.tradeId,
    select: (price) => (price === UNREADABLE ? price : price && order && parseManaWei(order.price) === priceAmount(price) ? price : null),
  });
}

/** Order rows carry the raw amount. The signed trade names its denomination. */
function ListingAmount({ order }: { order: SellerOrder }) {
  const price = useQuery(listingAmountOptions(order));
  const wei = parseManaWei(order.price);
  if (!wei) return "Price unavailable";
  if (order.tradeId) {
    if (price.isPending) return "Checking price…";
    if (!price.data || price.data === UNREADABLE) return "Price unavailable";
    if (price.data.kind === "usdPegged") return price.data.usdWei === wei ? <span title={USD_PRICE_TEXT}>{usdPrice(wei)}</span> : "Price unavailable";
    if (price.data.wei !== wei) return "Price unavailable";
  }
  return <ShopCatalogueManaAmount wei={wei} network={manaNetworkOf(order.chainId)} wrap />;
}

export function ActiveListings({ orders, selected, onSelect }: { orders: SellerOrder[]; selected?: string; onSelect?: (id: string) => void }) {
  return (
    <ShopActiveListings
      selected={selected}
      onSelect={onSelect}
      listings={orders.map((order) => {
        const classic = LEGACY_MARKETPLACE[order.chainId]?.address;
        const market = order.marketplaceAddress.toLowerCase();
        const source = order.tradeId ? "Signed listing" : market === classic ? "On-chain listing" : "Earlier on-chain listing";
        return {
          id: orderKey(order),
          source,
          price: <ListingAmount order={order} />,
          expiry: order.expiresAt == null ? null : `Expires ${formatDate(order.expiresAt)}`,
        };
      })}
    />
  );
}
