import { readFileSync } from "node:fs";
import { AMOY_CREDITS_MANAGER, AMOY_TRADE_CONTRACTS, SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_MANA, SEPOLIA_MARKETPLACES, SEPOLIA_NAME_SALES, SEPOLIA_NAMES, SEPOLIA_RENTALS } from "./contracts.mts";
import { hex, pins, type Read } from "./stack-cache.mts";

const registry = new URL("../../../services/catalyst/shop/src/evm/addresses.json", import.meta.url);
const { amoy, sepolia } = JSON.parse(readFileSync(registry, "utf8"));
// The code that the Estate proxy runs at the pinned block. The address list names another contract as EstateRegistry.
const estateCode = "0xd27b7075917579a3d243e4b6a058cef5c0aac5d5";
const at = (name: string): string => name === "EstateCode" ? estateCode : sepolia[name].toLowerCase();

/** Where the answers go when a check fails. No run loads this file. */
export const refusedSettings = "refused-settings.json";

/** Who else Settings asks about on Amoy, beside the Store and the marketplace: whether the account lets each spend its MANA. */
export const otherSpenders: string[] = [...AMOY_TRADE_CONTRACTS.slice(2, 6), AMOY_CREDITS_MANAGER,
  amoy.CreditsManager, amoy["CollectionManager "], amoy.TPRV3];

const [v3, v2] = SEPOLIA_MARKETPLACES, sellers = [v3, v2, sepolia.MarketplaceV3, sepolia.MarketplaceProxy];
/** Every permission that Settings asks about on Sepolia: the contract, the slot of its mapping in the saved code, and to whom. */
export const ethereumPermissions = ([
  [SEPOLIA_MANA, 2, [...sellers, sepolia.ERC721Bid, SEPOLIA_RENTALS, SEPOLIA_NAME_SALES]],
  [SEPOLIA_LAND, 11, [...sellers, SEPOLIA_RENTALS]], [SEPOLIA_ESTATES, 4, [...sellers, SEPOLIA_RENTALS]], [SEPOLIA_NAMES, 4, sellers],
] as [string, number, string[]][]).flatMap(([contract, slot, to]) => to.map(who => [contract, slot, who] as const));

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
