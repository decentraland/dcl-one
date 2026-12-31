import { isUserRejection, readChainId, requestChainSwitch } from "@shop/checkout/chain/wallet-network";
import { bounded, READ_TIMEOUT_MS } from "@web-core/bounded";
import type { Eip1193Provider } from "@web-core/auth/eip1193";

/**
 * `requestChainSwitch`, with how it ended by the network the wallet is on afterwards, whatever it answered: `refused` when its
 * user declined, `unavailable` when it can't switch, didn't, or doesn't say its network within `readTimeoutMs`. Call ONLY
 * from the buyer's click. `asks`: whether the wallet may still be asked, read right before it is.
 */
export async function switchChain(provider: Eip1193Provider, chainId: number, asks: () => boolean, readTimeoutMs = READ_TIMEOUT_MS): Promise<"done" | "refused" | "unavailable"> {
  const read = () => bounded(readChainId(provider), readTimeoutMs).catch(() => null);
  const from = await read();
  if (from === chainId) return "done";
  if (from === null || !asks()) return "unavailable";
  let thrown: unknown;
  try {
    // A wallet that doesn't have the network is asked a second time, to add it.
    await requestChainSwitch({ request: (args) => (asks() ? provider.request(args) : Promise.reject(new Error("Not asked."))) }, chainId);
  } catch (e) {
    thrown = e;
  }
  if ((await read()) === chainId) return "done";
  return isUserRejection(thrown) ? "refused" : "unavailable";
}
