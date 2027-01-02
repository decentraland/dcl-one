import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { toFunctionSelector } from "viem";
import { polygonAmoy } from "viem/chains";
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

type Supplement = boolean | "pages";
type Entry = { step: string; query: Read; verify?: (value: string) => void };

// MockAggregator.sol at d68cea253655, solc 0.8.20, Paris, optimizer 200 runs.
// Both fingerprints cover the complete deployed runtime including compiler metadata.
const runtimes = {
  MockAggregatorManaUsd: { bytes: 948, sha256: "Rtqb66V7mXRbsl0vvNX8sPF0oi4RDPLeBp6aknmw+/o=" },
  Multicall3: { bytes: 3808, sha256: "J1bXxSuu6FystQT27h33qtaAmsjZSkoRHXaZH5DTbW4=" },
};

export function checkTradeRuntime(name: keyof typeof runtimes, bytes: number, sha256: string) {
  const expected = runtimes[name];
  if (bytes !== expected.bytes || sha256 !== expected.sha256) throw Error("Unexpected contract runtime");
}

function runtime(name: keyof typeof runtimes) {
  return (value: string) => {
    const code = Buffer.from(value.slice(2), "hex");
    checkTradeRuntime(name, code.length, createHash("sha256").update(code).digest("base64"));
  };
}

function tradePlan(slots: Supplement): Entry[] {
  const registry = new URL("../../../services/catalyst/shop/src/evm/addresses.json", import.meta.url);
  const { amoy } = JSON.parse(readFileSync(registry, "utf8"));
  const height = hex(pins.amoy.block);
  const storage = (name: string, n: number, field: string, verify?: Entry["verify"]): Entry => ({
    step: name + " " + field, verify,
    query: { method: "eth_getStorageAt", params: [amoy[name].toLowerCase(), hex(n), height] },
  });
  const account = (name: string, address: string, verify?: Entry["verify"]) =>
    methods.map(([method, label]) => ({
      step: name + " " + label, verify: method === "eth_getCode" ? verify : undefined,
      query: { method, params: [address.toLowerCase(), height] },
    }));
  if (slots === "pages") {
    const feed = "MockAggregatorManaUsd";
    return [
      storage("MarketplaceV5", 14, "manaUsdAggregator", value => {
        if (value !== "0x" + amoy[feed].slice(2).toLowerCase().padStart(64, "0")) throw Error("Unexpected feed address");
      }),
      ...account(feed, amoy[feed], runtime(feed)),
      storage(feed, 3, "decimalsResult"), storage(feed, 1, "answer"), storage(feed, 2, "updatedAtOffset"),
      ...account("Multicall3", polygonAmoy.contracts.multicall3.address, runtime("Multicall3")),
    ];
  }
  if (slots) return marketSlots.map(([slot, label]) => storage("MarketplaceV5", slot, label));
  return names.flatMap(name => account(name, amoy[name]));
}

export function tradeReads(slots: Supplement = false): Read[] {
  return tradePlan(slots).map(row => row.query);
}

// A supplement cannot inherit the broader list of reads used to prepare a purchase cache.
export async function tradeExtension(input: Read[], read: (query: Read, step: string) => Promise<unknown>, slots: Supplement = false) {
  const plan = tradePlan(slots);
  if (!isDeepStrictEqual(input, plan.map(row => row.query))) throw Error("Unexpected trade reads");
  const fetchChecked = async (q: Read, step: string) => {
    const value = await read(q, step);
    checked("amoy", q, value);
    if (q.method === "eth_getCode" && value === "0x") throw Error("Contract missing at the pin");
    return value;
  };
  await fetchChecked({ method: "eth_chainId", params: [] }, "chain ID");
  const first = await fetchChecked(header("amoy"), "block header");
  const extra: [Read, unknown][] = [];
  for (const { query, step, verify } of plan) {
    const value = await fetchChecked(query, step);
    verify?.(value as string);
    extra.push([query, value]);
  }
  if (!isDeepStrictEqual(first, await fetchChecked(header("amoy"), "header recheck"))) throw Error("Header changed");
  return extra;
}

/** How old the marketplace lets the MANA price in dollars be. Only a sale priced in dollars needs it. */
const toleranceSlot = "0xf";
function toleranceRead(): Read {
  const registry = new URL("../../../services/catalyst/shop/src/evm/addresses.json", import.meta.url);
  const market = JSON.parse(readFileSync(registry, "utf8")).amoy.MarketplaceV5.toLowerCase();
  return { method: "eth_getStorageAt", params: [market, toleranceSlot, hex(pins.amoy.block)] };
}
export const toleranceReads = () => [toleranceRead()];
export const refusedTolerance = "refused-tolerance.json";

/** `rows`: the chain, the block and the value, in that order. */
export function toleranceProblem(rows: [Read, unknown][]) {
  if (rows.length !== 3) return "the list is incomplete";
  // The marketplace subtracts it from the block's time, and reverts when it is the larger.
  if (BigInt(String(rows[2]![1])) > BigInt((rows[1]![1] as { timestamp: string }).timestamp)) return "the tolerance is above the block's time";
}

/** The slot comes from its place in the storage. The deployed code has to read the same value, or the run doesn't start. */
export async function proveTolerance(read: (method: string, params: unknown[]) => Promise<unknown>) {
  const { params: [market] } = toleranceRead();
  const saved = await read("eth_getStorageAt", [market, toleranceSlot, "latest"]);
  const told = await read("eth_call", [{ to: market, data: toFunctionSelector("manaUsdAggregatorTolerance()") }, "latest"]);
  if (typeof told !== "string" || !/^0x[0-9a-f]{64}$/.test(told) || typeof saved !== "string" || BigInt(told) !== BigInt(saved))
    throw Error("Unexpected price tolerance");
}
