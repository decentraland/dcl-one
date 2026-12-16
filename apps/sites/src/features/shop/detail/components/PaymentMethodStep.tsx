import { ShopPaymentMethodStep, type ShopPaymentMethodStepProps } from "@dcl/one-ui";
import type { CartLineDisplay } from "@shop/model/purchase";
import { flapGlyph, useCartCreator } from "../../checkout/components/itemRow";

export type { StepRail, StepRails } from "@dcl/one-ui";

type PaymentMethodStepProps = Omit<ShopPaymentMethodStepProps, "display" | "creator" | "categoryIcon"> & {
  display: CartLineDisplay;
};

export default function PaymentMethodStep({ display, ...props }: PaymentMethodStepProps) {
  const creator = useCartCreator(display.creator);
  return <ShopPaymentMethodStep {...props} display={display} categoryIcon={flapGlyph(display)} creator={creator} />;
}
