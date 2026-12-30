// from: shop@2d3bf62:app/src/components/AssetCard/AssetCard.tsx, app/src/components/AssetCard/AssetCard.styles.ts
//       (the favorites grid's card: artwork on the rarity wash, name, "By {creator}", price, rarity and category chips, heart)

import { isEthereumItem } from "@shop/discovery/lib/pricing";
import { rarityDescription, rarityLabel } from "@shop/discovery/lib/rarity";
import { ShopCard, ShopCardFavorite, ShopFavoriteCardActions, ShopThumbnailImage, useThumbnailPublicBase, ShopGlyph as Icon, ChromeLink, type ShopFavoriteCardAction } from "@dcl/one-ui";
import { publicThumbnail, publicThumbnailSet } from "@web-core/thumbnail";
import { ShopCatalogueCreditsAmount as CreditsAmount } from "@dcl/one-ui";
import { useCreatorName } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { t } from "@shop/discovery/intl";
import { categoryIcon } from "../../discovery/lib/itemIcons";
import { shopPath } from "@shop/route-pages";
import type { FavoriteItem } from "@shop/market/lib/catalog";
import { shopCartDrawer } from "@shop/cart/drawer";
import { cartLineId } from "@shop/cart/store";
import { isPolygon } from "@shop/model/chain";
import { shopCart, useCart } from "@dcl/one-ui/apps/shop/wallet-account";
import { cartInputFor } from "../../discovery/components/AssetCard";
import cardStyles from "../../discovery/components/AssetCard.module.css";
import { reportCartAdd } from "../lib/funnelEvents";

function itemPrice(item: Pick<FavoriteItem, "isOnSale" | "priceCredits" | "chainId">) {
  if (!item.isOnSale || isEthereumItem(item))
    return (
      <span className="shop-price" data-kind="not-for-sale">
        {t("assetCard.notForSale")}
      </span>
    );
  if (item.priceCredits === null)
    return (
      <span className="shop-price" data-kind="credits-unavailable" data-testid="shop-credits-unavailable">
        <Icon name="warning-fill" size={14} />
        <span>Credits price unavailable</span>
      </span>
    );
  return (
    <span className="shop-price" data-kind="credits">
      <CreditsAmount credits={item.priceCredits} />
    </span>
  );
}

/**
 * Add to cart, as the catalogue card offers it: a Polygon item the creator lists for sale in Credits. One saved before its
 * listing was kept is bought from its page. An item on Ethereum isn't sold new.
 */
function useCardCart(item: FavoriteItem) {
  const lines = useCart((s) => s.lines);
  const input =
    item.isOnSale && item.priceCredits !== null && item.tradeId && isPolygon(item.chainId)
      ? cartInputFor({ ...item, tradeId: item.tradeId, priceCredits: item.priceCredits }, "favorites")
      : null;
  if (!input) return undefined;
  const line = lines.find((l) => l.id === cartLineId(input.asset, input.listing));
  const full = !!line && line.quantity >= item.available;
  return {
    label: t("itemDetail.addToCart"),
    fullLabel: t("itemDetail.inCart"),
    full,
    itemName: item.name,
    onClick: () => {
      if (full) return;
      const before = line?.quantity ?? 0;
      const held = shopCart.add(input);
      if (held.quantity > before) {
        reportCartAdd(shopCart, held, "favorites");
        shopCartDrawer.added();
      } else shopCartDrawer.open();
    },
  };
}

export default function ItemCard({
  item,
  saved,
  onToggleSave,
  action,
}: {
  item: FavoriteItem;
  saved?: boolean;
  onToggleSave?: () => void;
  /** The card's own action (Add to list, Remove from list), in its actions row: on hover or focus, always on touch. */
  action?: ShopFavoriteCardAction;
}) {
  const cart = useCardCart(item);
  const thumbnailBase = useThumbnailPublicBase();
  const href = shopPath("itemDetail", { contractAddress: item.contractAddress, itemId: item.itemId });
  const author = useCreatorName(item.creator);
  const catIco = categoryIcon({ category: item.category });
  return (
    <ShopCard
        variant="catalogue"
        name={item.name}
        aria-label={item.name}
        data-testid="shop-item-card"
        href={href}
        linkComponent={ChromeLink}
        rarity={item.rarity}
        rarityLabel={rarityLabel(item.rarity)}
        rarityDescription={rarityDescription(item.rarity)}
        subtitle={author ? t("search.byCreator", { name: author }) : undefined}
        categoryIcon={catIco ? <Icon name={catIco} size={15} /> : undefined}
        price={<span data-testid="shop-item-price">{itemPrice(item)}</span>}
        actions={action || cart ? <ShopFavoriteCardActions action={action} cart={cart} /> : undefined}
        favorite={
          onToggleSave ? (
            <ShopCardFavorite saved={!!saved} label={saved ? `Remove ${item.name} from favorites` : `Save ${item.name}`} onClick={onToggleSave} />
          ) : null
        }
        artwork={
          item.thumbnail ? (
            <ShopThumbnailImage
              className={cardStyles.img}
              src={publicThumbnail(item.thumbnail, 320, thumbnailBase)}
              srcSet={publicThumbnailSet(item.thumbnail, [320, 640], thumbnailBase)}
              sizes="(max-width: 640px) 45vw, 240px"
              fallbackSrc={item.thumbnail}
              alt=""
              loading="lazy"
              decoding="async"
            />
          ) : null
        }
      />
  );
}
