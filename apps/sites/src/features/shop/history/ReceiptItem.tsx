// One item a finished purchase bought, as the design's card: its picture on its rarity's glow, its name, who made it and
// what it cost.
import { Link } from "react-router";
import { CartItem, ItemLabel, ItemThumb, ShopCatalogueCreditsAmount, ShopManaText, cardRarity } from "@dcl/one-ui";
import { SHOP_BASE } from "@shop/route-aliases";
import { useCreatorName } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { flapGlyph, useCartCreator } from "../checkout/components/itemRow";
import type { ReceiptLine } from "./receipt";
import accessibility from "../ShopAccessibility.module.css";
import styles from "./ReceiptItem.module.css";

/** What it was paid with: the Credits it cost, or the method alone where the receipt keeps no amount. */
function Paid({ item }: { item: ReceiptLine }) {
  if (item.method === "credits" && item.credits !== undefined) return <ShopCatalogueCreditsAmount credits={item.credits} size="lg" full className={styles.amount} />;
  return (
    <span className={styles.method}>
      Paid with {item.method === "credits" ? "Credits" : item.manaNetwork ? <ShopManaText network={item.manaNetwork} /> : "MANA"}
    </span>
  );
}

export function ReceiptItem({ item }: { item: ReceiptLine }) {
  const creator = useCartCreator(item.creator);
  // Until it answers there is no name to link: the row keeps the creator's place blank.
  const named = useCreatorName(item.creator) !== undefined;
  return (
    <CartItem
      size="lg"
      art={
        <>
          <ItemThumb image={item.thumbnail} rarity={cardRarity(item.rarity)} categoryIcon={flapGlyph(item)} className={styles.thumb} />
          {item.quantity > 1 ? <ItemLabel variant="amount" className={styles.units} aria-hidden="true">{`× ${item.quantity}`}</ItemLabel> : null}
        </>
      }
      title={
        <span title={item.name}>
          {item.href ? (
            <Link className={styles.link} to={item.href}>
              {item.name}
            </Link>
          ) : (
            item.name
          )}
          {item.quantity > 1 ? <span className={accessibility.visuallyHidden}>{` × ${item.quantity}`}</span> : null}
        </span>
      }
      creator={
        creator && {
          ...creator,
          name: named ? (
            <>
              <span className={accessibility.visuallyHidden}>by </span>
              <Link className={styles.link} to={`${SHOP_BASE}/items/creator/${item.creator}`}>
                {creator.name}
              </Link>
            </>
          ) : (
            creator.name
          ),
        }
      }
      price={<Paid item={item} />}
    />
  );
}
