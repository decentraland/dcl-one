import { createTopUpReturns } from "@shop/credits/returns";
import { pageSessionStorage } from "@web-core/pageStorage";

export type { BuyNowReturn, TopUpReturn } from "@shop/credits/returns";

export const {
  stashTopUpReturn,
  stashCartTopUp,
  takePressedCart,
  takeTopUpReturn,
  keepHandoffsOf,
  clearTopUpHandoffs,
  stashBuyNowTopUp,
  bindTopUpReturn,
  bindBuyNowTopUp,
  dropBuyNowTopUp,
  takeBuyNowReturn,
} = createTopUpReturns(pageSessionStorage);
