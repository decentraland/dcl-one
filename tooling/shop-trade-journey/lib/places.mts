// The two testnets where a deployed site settles: wearables and emotes on Amoy, and LAND, Estates and NAMEs on Sepolia. A
// run belongs to one of them, and pays, reads and checks everything there.
import type { Chain, Hex } from "viem";
import { polygonAmoy, sepolia } from "viem/chains";
import { AMOY_CREDITS_MANAGER, AMOY_MANA, AMOY_TRADE_CONTRACTS, SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_MANA, SEPOLIA_MARKETPLACES, SEPOLIA_MASKS, SEPOLIA_NAME_SALES, SEPOLIA_NAMES, SEPOLIA_RENTALS } from "./contracts.mts";

export type Place = {
  chain: Chain;
  name: "Amoy" | "Sepolia";
  /** What gas is paid in. */
  coin: "POL" | "ETH";
  mana: Hex;
  /** Where the Shop signs a new listing or offer, and the name that contract signs under. */
  marketplace: Hex;
  signsAs: string;
  /** What the site calls that chain. */
  network: "MATIC" | "ETHEREUM";
  /** The addresses its RPC has for the page: the Shop asks more than one host for the same chain. */
  rpc: RegExp;
  /** What a wallet may let spend its MANA, or move its tokens. */
  spenders: readonly Hex[];
  /** The Shop's own collections there. Those of a run come on top. */
  collections: readonly Hex[];
  explorer: string;
};

export const AMOY: Place = {
  chain: polygonAmoy, name: "Amoy", coin: "POL",
  mana: AMOY_MANA, marketplace: AMOY_TRADE_CONTRACTS[1] as Hex, signsAs: "DecentralandMarketplacePolygon", network: "MATIC", rpc: /\/amoy$/,
  spenders: [...(AMOY_TRADE_CONTRACTS.slice(1) as Hex[]), AMOY_CREDITS_MANAGER],
  collections: [],
  explorer: "https://amoy.polygonscan.com",
};
export const SEPOLIA: Place = {
  chain: sepolia, name: "Sepolia", coin: "ETH",
  mana: SEPOLIA_MANA, marketplace: SEPOLIA_MARKETPLACES[0], signsAs: "DecentralandMarketplaceEthereum", network: "ETHEREUM", rpc: /\/sepolia$|^https:\/\/ethereum-sepolia-rpc\.publicnode\.com\//,
  spenders: [...SEPOLIA_MARKETPLACES, SEPOLIA_RENTALS, SEPOLIA_NAME_SALES],
  collections: [SEPOLIA_LAND, SEPOLIA_ESTATES, SEPOLIA_NAMES],
  explorer: "https://sepolia.etherscan.io",
};
const PLACES = [AMOY, SEPOLIA];
export const placeOf = (chainId: number | undefined): Place => {
  const place = PLACES.find((p) => p.chain.id === chainId);
  if (!place) throw new Error(`chain ${chainId} is not a testnet these runs may use`);
  return place;
};
/** Every contract that a wallet may send a transaction to there, with the run's own `collections`. */
export const contractsAt = (p: Place, collections: readonly string[] = []): string[] => [p.mana, ...p.spenders, ...p.collections, ...collections];
/** The contracts that A and B may send transactions to on each testnet, in a run about `item`. Paid mask cases restore their own collection permission.
 * `more`: those of a creator, for its own wallet. */
export const allowedTo = (item: string, gas: boolean, more: readonly string[] = [], masks = false): Record<number, string[]> => ({ [AMOY.chain.id]: contractsAt(AMOY, [item, ...more]), [SEPOLIA.chain.id]: contractsAt(SEPOLIA, gas && !masks ? [] : [SEPOLIA_MASKS]) });
/** Whether each of its tokens is one of a kind, and a copy of no item. */
export const isUnique = (contract: string): boolean => [...SEPOLIA.collections, SEPOLIA_MASKS].some((c) => c === contract.toLowerCase());
