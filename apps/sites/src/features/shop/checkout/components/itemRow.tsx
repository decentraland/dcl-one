// What every row of an item being bought shares: its category flap's glyph and who made it.
import type { ReactNode } from "react";
import { ProfilePic, ShopGlyph, type CartItemCreator } from "@dcl/one-ui";
import { useCreatorName, useCreatorProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import type { CatalogItem } from "@shop/discovery/lib/catalogItem";
import type { CartLineDisplay } from "@shop/model/purchase";
import { slotIcon } from "../../discovery/lib/itemIcons";

/** The category flap's 16px glyph: a wearable's slot or an emote's; none for a LAND or a NAME, which carry no flap. */
export function flapGlyph(display: Pick<CartLineDisplay, "category" | "wearableCategory">): ReactNode {
  const { category } = display;
  if (category !== undefined && category !== "wearable" && category !== "emote") return undefined;
  const glyph = slotIcon({ category: (category ?? "wearable") as CatalogItem["category"], wearableCategory: display.wearableCategory });
  return glyph ? <ShopGlyph name={glyph} size={16} /> : undefined;
}

/**
 * An item's creator as Figma `cart-item` draws it: the 20px profile picture before the name. Without a face, the
 * address's blockie; until the profile answers, a blank disc, so neither flashes before the face. The picture is
 * decoration: the name beside it is what is read.
 */
export function useCartCreator(address: string | null | undefined): CartItemCreator | undefined {
  const name = useCreatorName(address);
  const { profile, loading } = useCreatorProfile(address);
  if (!address) return undefined;
  return {
    name: name || "\u00a0",
    avatar: <ProfilePic name={name ?? ""} alt="" size={20} src={profile?.picture || undefined} fallback={loading ? "gradient" : "blockie"} seed={address} />,
  };
}
