import "@dcl/one-ui/apps/shop/flags";

export function marketplaceOn(on = true): () => void {
  const before = window.__SHOP_FLAGS__;
  window.__SHOP_FLAGS__ = { ...before, marketplaceFeatures: on };
  return () => {
    window.__SHOP_FLAGS__ = before;
  };
}
