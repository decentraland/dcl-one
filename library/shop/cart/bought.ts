import { parseAssetId, sameAsset } from "../model/asset";
import type { CartStore } from "./store";

/**
 * Takes a token `buyer` bought on its own page off that account's cart, where it may have been saved before: it is no
 * longer for sale, and its line would keep the cart from checking out. The purchase may confirm after another account
 * signed in: that one's cart is left alone. A line the cart's own checkout is paying stays, in this page or another,
 * followed there to its end.
 */
export function removeBoughtToken(
  cart: CartStore,
  buyer: string | null,
  { chainId, contractAddress, tokenId }: { chainId: number; contractAddress: string; tokenId: string },
): void {
  const bought = parseAssetId({ chainId, contract: contractAddress, token: { kind: "token", tokenId } });
  const { account, lines } = cart.getSnapshot();
  if (!bought || !buyer || account !== buyer.toLowerCase()) return;
  const underWay = cart.linesUnderWay();
  cart.removeLines(lines.filter((line) => sameAsset(line.asset, bought) && !underWay.has(line.id)).map((line) => line.id));
}
