import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { checked, header, hex, pins, type Read } from "./stack-cache.mts";

// The default Amoy RPC from wallet.mts, without a trailing slash.
// Accept only the reviewed spelling. A credential in any part of the URL changes the digest.
export function tradeEndpoint(line: string) {
  if (createHash("sha256").update(line).digest("base64") !== "8LXK2PZzMlPYInpSvzJj2Yovos83NLIljnn0N3r0ht4=")
    throw Error("Unrecognized trade endpoint");
}

const names = ["MarketplaceV5", "RoyaltiesManager"];
const methods = [
  ["eth_getCode", "contract code"], ["eth_getBalance", "balance"], ["eth_getTransactionCount", "nonce"],
] as const;

// The ordinary accept path reads both locks. The local guard checks the index,
// recipients and rates before signing. Neither asset uses a USD price.
const marketSlots = [
  [3, "contractSignatureIndex"], [7, "paused"], [8, "reentrancy guard"],
  [12, "feeCollector"], [13, "feeRate"], [16, "royaltiesManager"], [17, "royaltiesRate"],
] as const;

function tradePlan(slots: boolean) {
  const registry = new URL("../../../services/catalyst/shop/src/evm/addresses.json", import.meta.url);
  const { amoy } = JSON.parse(readFileSync(registry, "utf8"));
  if (slots) return marketSlots.map(([slot, label]) => ({
    step: "MarketplaceV5 " + label,
    query: { method: "eth_getStorageAt", params: [amoy.MarketplaceV5.toLowerCase(), hex(slot), hex(pins.amoy.block)] },
  }));
  // MarketplaceV5 executes acceptance. RoyaltiesManager resolves the recipient.
  // For each, Anvil loads runtime code, native balance and account nonce at the fork block.
  return names.flatMap(name =>
    methods.map(([method, label]) => ({
      step: name + " " + label,
      query: { method, params: [amoy[name].toLowerCase(), hex(pins.amoy.block)] },
    })));
}

export function tradeReads(slots = false): Read[] {
  return tradePlan(slots).map(row => row.query);
}

// A supplement cannot inherit the broader list of reads used to prepare a purchase cache.
export async function tradeExtension(input: Read[], read: (query: Read, step: string) => Promise<unknown>, slots = false) {
  const plan = tradePlan(slots);
  if (!isDeepStrictEqual(input, plan.map(row => row.query))) throw Error("Unexpected trade reads");
  const fetchChecked = async (q: Read, step: string) => {
    const value = await read(q, step);
    checked("amoy", q, value);
    if (q.method === "eth_getCode" && value === "0x") throw Error("Contract missing at the pin");
    return value;
  };
  await fetchChecked({ method: "eth_chainId", params: [] }, "chain ID");
  await fetchChecked(header("amoy"), "block header");
  const extra: [Read, unknown][] = [];
  for (const { query, step } of plan) extra.push([query, await fetchChecked(query, step)]);
  await fetchChecked(header("amoy"), "header recheck");
  return extra;
}
