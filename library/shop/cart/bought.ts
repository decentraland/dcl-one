import { parseAssetId, sameAsset } from "../model/asset";
import type { CartStore } from "./store";

const UNDER_WAY = ["authorizing", "submitted", "pending", "confirmed"];

/**
 * Takes a token bought on its own page off the buyer's cart, where it may have been saved before: it is no longer for
 * sale, and its line would keep the cart from checking out. A line the cart's own checkout sent stays, followed there to
 * its end.
 */
export function removeBoughtToken(cart: CartStore, { chainId, contractAddress, tokenId }: { chainId: number; contractAddress: string; tokenId: string }): void {
  const bought = parseAssetId({ chainId, contract: contractAddress, token: { kind: "token", tokenId } });
  if (!bought) return;
  const { lines, checkout } = cart.getSnapshot();
  const underWay = new Set((checkout?.groups ?? []).filter((g) => UNDER_WAY.includes(g.status)).flatMap((g) => g.lineIds));
  cart.removeLines(lines.filter((line) => sameAsset(line.asset, bought) && !underWay.has(line.id)).map((line) => line.id));
}
