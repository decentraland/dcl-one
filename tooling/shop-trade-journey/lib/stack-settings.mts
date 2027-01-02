import { readFileSync } from "node:fs";
import { hex, pins, type Read } from "./stack-cache.mts";

const registry = new URL("../../../services/catalyst/shop/src/evm/addresses.json", import.meta.url);
const { sepolia } = JSON.parse(readFileSync(registry, "utf8"));
// The code that the Estate proxy runs at the pinned block. The address list names another contract as EstateRegistry.
const estateCode = "0xd27b7075917579a3d243e4b6a058cef5c0aac5d5";
const at = (name: string): string => name === "EstateCode" ? estateCode : sepolia[name].toLowerCase();

/** Where the answers go when a check fails. No run loads this file. */
export const refusedSettings = "refused-settings.json";

/** The default Sepolia RPC from wallet.mts. The supplement accepts no other spelling. */
export const settingsEndpoint = "https://rpc.decentraland.org/sepolia";

// The storage that the two proxies read before they forward a call. ZeppelinOS names its two slots by hash.
const implementation = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3";
const admin = "0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b";
const contracts = ["LANDProxy", "LANDRegistry", "EstateProxy", "EstateCode", "DCLRegistrar"];
const pointers = [["LANDProxy", "0x0", "LANDRegistry"], ["EstateProxy", implementation, "EstateCode"]];

/** The public Sepolia state that Settings needs to ask about LAND, Estates and NAMEs. Exactly these 18 reads. */
export function settingsReads(): Read[] {
  const block = hex(pins.sepolia.block);
  return [
    ...contracts.flatMap(name => ["eth_getCode", "eth_getBalance", "eth_getTransactionCount"].map(method => ({ method, params: [at(name), block] }))),
    ...[["LANDProxy", "0x0"], ["EstateProxy", implementation], ["EstateProxy", admin]].map(([name, slot]) =>
      ({ method: "eth_getStorageAt", params: [at(name), slot, block] })),
  ];
}

/** What differs from the contracts we expect, or nothing. Only public contract addresses can appear in it. */
export function settingsProblem(rows: [Read, unknown][]) {
  const value = (method: string, ...params: string[]) => rows.find(([r]) => r.method === method && params.every((p, i) => r.params[i] === p))?.[1];
  for (const name of contracts) if (!/^0x[0-9a-f]{2}/i.test(String(value("eth_getCode", at(name))))) return name + " has no code";
  for (const [proxy, slot, target] of pointers) {
    const found = String(value("eth_getStorageAt", at(proxy), slot));
    if (found !== "0x" + at(target).slice(2).padStart(64, "0")) return proxy + " points to " + found + " and not to " + target;
  }
}
