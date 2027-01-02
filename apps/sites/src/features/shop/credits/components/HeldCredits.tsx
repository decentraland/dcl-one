import { ShopHeldCredits, ShopCreditsAmount, ShopGlyph, ShopOwedCredits } from "@dcl/one-ui";
import type { ShownHeldCredits } from "@shop/credits/spentCredits";


export default function HeldCredits({ held, owing, now }: { held: ShownHeldCredits | undefined; owing?: boolean; now?: number }) {
  if (!held || held.credits <= 0) return null;
  return (
    <ShopHeldCredits credits={held.credits} purchaseCount={held.purchases.length} releasesAtSeconds={held.releasesAtSeconds ?? null} owing={owing} now={now}>
      <ShopGlyph name="clock" size={14} />
      <ShopCreditsAmount credits={held.credits} size={12} />
    </ShopHeldCredits>
  );
}

export function OwedCredits({ credits = 0 }: { credits: number | undefined }) {
  return (
    <ShopOwedCredits credits={credits}>
      <ShopCreditsAmount credits={credits} size={12} />
    </ShopOwedCredits>
  );
}
