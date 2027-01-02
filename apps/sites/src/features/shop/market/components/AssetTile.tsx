// from: shop@94584a5c:app/src/components/AssetCard (the owned-token card of My Assets);
//       catalyrst-v2 ui3/src/marketplace/components/AssetPreviewTile.tsx (the tile markup)
// One owned token in a grid, as the catalogue's cards (the design system's shop-card): thumbnail, name, rarity,
// and its open listing, or NOT FOR SALE; VIEW on hover opens the token's page, where its owner sells,
// transfers, manages or rents it. A token's listing is a resale, so the price shown is the MANA the order signed
// (or "USD-pegged, paid in MANA"), never credits.

import type { ReactNode } from "react";

import PreviewCard from "../../discovery/components/PreviewCard";
import { ShopCardPrice, ShopCardStatus, ChromeLink, ShopNameCardArt } from "@dcl/one-ui";
import { shopPath } from "@shop/route-pages";
import type { MyAsset } from "@shop/market/lib/api";
import { formatMana, type ManaWei } from "@shop/model/money";
import { CardViewLink } from "../../discovery/components/AssetCard";
import PriceTag from "../../discovery/components/PriceTag";
import { ManaAmount, manaNetworkOf } from "./kit";
import kind from "../../names/NameKind.module.css";

/** A price in dollars, paid in MANA at the rate when it sells, as its seller sees it: exact, with two decimals at least. */
export function usdPrice(usdWei: bigint): string {
  // Dollars are signed with MANA's 18 decimals.
  const [whole, rest = ""] = formatMana(usdWei as ManaWei, { group: true }).split(".");
  return `$${whole}.${rest.padEnd(2, "0")}`;
}
export const USD_PRICE_TEXT = "This price is set in dollars. The buyer pays that value in MANA.";
export const USD_OFFER_TEXT = "This offer is set in dollars. You pay that value in MANA.";

/** The label of a card its account just bought. */
export const JUST_BOUGHT = "Just bought";

/** A stored offer's price in dollars, as its bidder sees it. */
export const UsdOfferPrice = ({ usdWei }: { usdWei: bigint }) => (
  <span className="mk-usd">{usdPrice(usdWei)}</span>
);

export function listingLabel(asset: Pick<MyAsset, "listing" | "chainId">): ReactNode {
  const price = asset.listing?.price;
  if (!price) return "On sale";
  if (price.kind === "mana") return <ManaAmount wei={price.wei} network={manaNetworkOf(asset.chainId)} />;
  return (
    <span className="mk-usd" title={USD_PRICE_TEXT}>
      {usdPrice(price.usdWei)}
    </span>
  );
}

/**
 * `subtitle` replaces the issued number under the name (an account's NFT names its network when it has none), and
 * `badges` follow the rarity label (an account's NFT: its category, body shape, smart, parcel and rental tags).
 * A NAME is drawn as the NAMEs page's resale card: its art, `<name>.dcl.eth`, "Decentraland Name", and its price or
 * Not for Sale under them. `bought`: the account just bought it, and the server's list doesn't have it yet.
 */
export default function AssetTile({ asset, subtitle, badges, bought = false }: { asset: MyAsset; subtitle?: ReactNode; badges?: ReactNode; bought?: boolean }) {
  const href = shopPath("tokenDetail", { contractAddress: asset.contractAddress, tokenId: asset.tokenId });
  const isName = asset.category === "ens";
  const name = isName ? `${asset.name}.dcl.eth` : asset.name;
  return (
    <PreviewCard
      item={{ ...asset, thumbnail: asset.image, gender: asset.gender ?? null }}
      variant="catalogue"
      data-testid="shop-asset-tile"
      name={name}
      subtitle={
        isName ? (
          <span className={kind.kind}>Decentraland Name</span>
        ) : (
          (subtitle ?? (asset.issuedId ? `#${asset.issuedId}` : undefined))
        )
      }
      badges={isName ? undefined : badges}
      aria-label={name}
      href={href}
      linkComponent={ChromeLink}
      artwork={isName ? <ShopNameCardArt name={asset.name} /> : undefined}
      image={isName ? undefined : (asset.image ?? undefined)}
      placeholder={asset.name.slice(0, 1)}
      rarity={isName ? undefined : (asset.rarity ?? asset.category)}
      priceAlign={isName ? "start" : undefined}
      price={bought ? (
        <ShopCardStatus label={JUST_BOUGHT} />
      ) : asset.isOnSale ? (
        <span data-testid="shop-asset-price">{listingLabel(asset)}</span>
      ) : asset.openRentalId ? (
        <ShopCardPrice kind="none" label={asset.rentalStatus === "executed" ? "Rented" : "Listed for rent"} />
      ) : (
        <PriceTag price={{ kind: "notForSale" }} />
      )}
      actions={<CardViewLink to={href} />}
    />
  );
}
