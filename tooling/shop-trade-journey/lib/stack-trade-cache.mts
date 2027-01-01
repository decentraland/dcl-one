import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { checked, header, hex, pins, type Read } from "./stack-cache.mts";

// The public Amoy endpoint listed in the wallet network settings, including the final slash.
// Accept only the reviewed spelling. A credential in any part of the URL changes the digest.
export function tradeEndpoint(line: string) {
  if (createHash("sha256").update(line).digest("base64") !== "Jj8Xbon+pO13B3/LrMamI7pkf5ppBNnucPrmPn7tu+w=")
    throw Error("Unrecognized trade endpoint");
}

export function tradeReads(): Read[] {
  const registry = new URL("../../../services/catalyst/shop/src/evm/addresses.json", import.meta.url);
  const { amoy } = JSON.parse(readFileSync(registry, "utf8"));
  // MarketplaceV5 executes acceptance. RoyaltiesManager resolves the recipient.
  // For each, Anvil loads runtime code, native balance and account nonce at the fork block.
  return ["MarketplaceV5", "RoyaltiesManager"].flatMap(name =>
    ["eth_getCode", "eth_getBalance", "eth_getTransactionCount"].map(method => ({
      method, params: [amoy[name].toLowerCase(), hex(pins.amoy.block)],
    })));
}

// A supplement cannot inherit the broader list of reads used to prepare a purchase cache.
export async function tradeExtension(input: Read[], read: (query: Read) => Promise<unknown>) {
  const plan = tradeReads();
  if (!isDeepStrictEqual(input, plan)) throw Error("Unexpected trade reads");
  const fetchChecked = async (q: Read) => {
    const value = await read(q);
    checked("amoy", q, value);
    if (q.method === "eth_getCode" && value === "0x") throw Error("Contract missing at the pin");
    return value;
  };
  await fetchChecked({ method: "eth_chainId", params: [] });
  await fetchChecked(header("amoy"));
  const extra: [Read, unknown][] = [];
  for (const q of plan) extra.push([q, await fetchChecked(q)]);
  await fetchChecked(header("amoy"));
  return extra;
}
