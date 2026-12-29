import { assetKey, parseAssetId, sameAsset } from "../model/asset";
import type { CartStore } from "./store";

/** The sent tokens each cart takes off an account's lines once that account is back, by account and token. */
const waiting = new WeakMap<CartStore, Set<string>>();

/**
 * Takes a token `buyer` is buying on its own page off that account's cart, where it may have been saved before the cart
 * stopped selling tokens: its line would only keep the cart from checking out. Called once the purchase was sent, not once
 * it confirms: by then its dialog may be gone. With another account signed in, that one's cart is left alone, and the
 * token leaves the buyer's once the buyer is back on this page. One that fails after that can be bought again on the
 * token's page. A line the cart's own checkout is paying stays, whichever page started it: it is followed there to its end.
 */
export function removeSentToken(
  cart: CartStore,
  buyer: string | null,
  { chainId, contractAddress, tokenId }: { chainId: number; contractAddress: string; tokenId: string },
): void {
  const token = parseAssetId({ chainId, contract: contractAddress, token: { kind: "token", tokenId } });
  const { account, lines } = cart.getSnapshot();
  if (!token || !buyer) return;
  if (account !== buyer.toLowerCase()) {
    const theirs = waiting.get(cart) ?? new Set<string>();
    waiting.set(cart, theirs);
    const key = `${buyer.toLowerCase()}|${assetKey(token)}`;
    if (theirs.has(key)) return;
    const stop = cart.subscribe(() => {
      if (cart.getSnapshot().account !== buyer.toLowerCase()) return;
      stop();
      theirs.delete(key);
      removeSentToken(cart, buyer, { chainId, contractAddress, tokenId });
    });
    theirs.add(key);
    return;
  }
  const underWay = cart.linesUnderWay();
  cart.removeLines(lines.filter((line) => sameAsset(line.asset, token) && !underWay.has(line.id)).map((line) => line.id));
}
