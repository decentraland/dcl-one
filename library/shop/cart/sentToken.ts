import { parseAssetId, sameAsset } from "../model/asset";
import type { CartStore } from "./store";

/**
 * Takes a token `buyer` is buying on its own page off that account's cart, where it may have been saved before the cart
 * stopped selling tokens: its line would only keep the cart from checking out. Called once the purchase was sent, not once
 * it confirms: by then its dialog may be gone, or another account signed in, whose cart is left alone. One that fails
 * after that can be bought again on the token's page. A line the cart's own checkout is paying stays, whichever page
 * started it: it is followed there to its end.
 */
export function removeSentToken(
  cart: CartStore,
  buyer: string | null,
  { chainId, contractAddress, tokenId }: { chainId: number; contractAddress: string; tokenId: string },
): void {
  const token = parseAssetId({ chainId, contract: contractAddress, token: { kind: "token", tokenId } });
  const { account, lines } = cart.getSnapshot();
  if (!token || !buyer || account !== buyer.toLowerCase()) return;
  const underWay = cart.linesUnderWay();
  cart.removeLines(lines.filter((line) => sameAsset(line.asset, token) && !underWay.has(line.id)).map((line) => line.id));
}
