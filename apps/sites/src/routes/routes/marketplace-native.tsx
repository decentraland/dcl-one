import { mountShop } from "../shop/native.client";

// The Explorer's first native entry: an alias of /shop-native (same runtime and handle contract) for builds still
// fetching the old name.
export const handle = { version: 1 as const, mount: mountShop };
export default function MarketplaceNativeEntry() {
  return null;
}
