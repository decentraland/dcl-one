import { ShopGlyph, ShopPaymentMethodStep, type ShopPaymentMethodStepProps } from "@dcl/one-ui";
import type { CartLineDisplay } from "@shop/model/purchase";
import type { CatalogItem } from "@shop/discovery/lib/catalogItem";
import { useCreatorName } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { slotIcon } from "../../discovery/lib/itemIcons";

export type { StepRail, StepRails } from "@dcl/one-ui";

type PaymentMethodStepProps = Omit<ShopPaymentMethodStepProps, "display" | "creator" | "categoryIcon"> & {
  display: CartLineDisplay;
};

/** Whether an item's thumbnail carries the category flap: a wearable's or an emote's, never a LAND's or a NAME's. */
const flapped = (category: string | undefined) => category === undefined || category === "wearable" || category === "emote";

export default function PaymentMethodStep({ display, ...props }: PaymentMethodStepProps) {
  const creator = useCreatorName(display.creator);
  const glyph = flapped(display.category) ? slotIcon({ category: (display.category ?? "wearable") as CatalogItem["category"], wearableCategory: display.wearableCategory }) : null;
  return (
    <ShopPaymentMethodStep
      {...props}
      display={display}
      categoryIcon={glyph ? <ShopGlyph name={glyph} size={16} /> : undefined}
      creator={display.creator ? { name: creator || " " } : undefined}
    />
  );
}
