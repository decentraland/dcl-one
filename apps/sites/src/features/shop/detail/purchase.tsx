
import { createContext, useContext, type ReactNode } from "react";

import { shopCartDrawer, type CartDrawerStore } from "@shop/cart/drawer";
import { cartLineId, type CartAddInput, type CartStore } from "@shop/cart/store";
import { shopCart } from "@dcl/one-ui/apps/shop/wallet-account";
import type { PurchaseOffer } from "@shop/model/purchase";
import type { PaymentMethod } from "@shop/model/settlement";
import { SHOP_BASE } from "@shop/route-aliases";

export type PurchaseRequest = {
  line: CartAddInput;
  method: PaymentMethod | null;
  offer: PurchaseOffer | null;
  intent?: "add" | "buy";
};

export type PurchaseLauncher = (request: PurchaseRequest, navigate: (to: string) => void) => void;

export function cartLauncher(cart: CartStore = shopCart, drawer: CartDrawerStore = shopCartDrawer): PurchaseLauncher {
  return ({ line, method, offer, intent = "buy" }, navigate) => {
    const id = cartLineId(line.asset, line.listing);
    const before = cart.getSnapshot().lines.find((l) => l.id === id)?.quantity ?? 0;
    if (before === 0) cart.add({ ...line, seen: offer ?? line.seen ?? null });
    else if (intent === "add") {
      cart.add(line);
      if (offer) cart.markSeen(id, offer);
    } else if (offer) cart.markSeen(id, offer);
    cart.setMethod(id, method);
    if (intent === "buy") navigate(`${SHOP_BASE}/cart`);
    else if ((cart.getSnapshot().lines.find((l) => l.id === id)?.quantity ?? 0) > before) drawer.added();
    else drawer.open();
  };
}

const LauncherContext = createContext<PurchaseLauncher>(cartLauncher());
const InPlaceContext = createContext(true);

export function ShopPurchaseProvider({ launcher, buysInPlace = false, children }: { launcher: PurchaseLauncher; buysInPlace?: boolean; children: ReactNode }) {
  return (
    <LauncherContext.Provider value={launcher}>
      <InPlaceContext.Provider value={buysInPlace}>{children}</InPlaceContext.Provider>
    </LauncherContext.Provider>
  );
}

export function usePurchaseLauncher(): PurchaseLauncher {
  return useContext(LauncherContext);
}

export function useBuysInPlace(): boolean {
  return useContext(InPlaceContext);
}
