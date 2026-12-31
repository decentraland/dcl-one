// What an Ethereum purchase shows in USD next to its price and its fee: MANA/USD from the marketplace's own aggregator
// (the checkout's reference rate) and ETH/USD from Chainlink's ETH/USD feed, read on Ethereum mainnet even on a test
// build. Both are for display only: a rate that can't be read, or isn't fresh, hides the line instead of guessing.
import { useQuery } from "@tanstack/react-query";

import type { ShopEthereumUsd, ShopUsdRate } from "@dcl/one-ui";
import { manaRateQueryOptions } from "@dcl/one-ui/apps/shop/checkout/lib/mana-rate";
import { AGGREGATOR_ABI } from "@shop/checkout/chain/abi";
import { CHAIN, type ChainId } from "@shop/model/chain";
import { manaUsdRate } from "@shop/model/money";
import { readContract, rpc } from "../lib/rpc";

/** Chainlink's ETH/USD feed on Ethereum mainnet. */
export const ETH_USD_FEED = "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419";
/** The feed's heartbeat: an older round is stale. */
export const ETH_USD_MAX_AGE_SECONDS = 3_600;
/** A round dated past the clock by more than this means the clock is off: not trusted. */
const MAX_CLOCK_SKEW_SECONDS = 300;

/**
 * Chainlink's POL/USD feed on Polygon (its description still says MATIC). It answers about every half minute, a little
 * past its documented heartbeat, so a round counts as stale only once several are missing.
 */
export const POL_USD_FEED = "0xAB594600376Ec9fD91F8e885dADF0CE036862dE0";
export const POL_USD_MAX_AGE_SECONDS = 300;

type UsdFeed = { chainId: ChainId; address: string; maxAgeSeconds: number };
const ETH_USD: UsdFeed = { chainId: CHAIN.ETHEREUM, address: ETH_USD_FEED, maxAgeSeconds: ETH_USD_MAX_AGE_SECONDS };
const POL_USD: UsdFeed = { chainId: CHAIN.POLYGON, address: POL_USD_FEED, maxAgeSeconds: POL_USD_MAX_AGE_SECONDS };

/** ETH/USD now, or null when the round isn't positive, complete and fresh. */
export const readEthUsdRate = (nowMs?: number): Promise<ShopUsdRate | null> => readUsdRate(ETH_USD, nowMs);
/** POL/USD now, by the same rules. */
export const readPolUsdRate = (nowMs?: number): Promise<ShopUsdRate | null> => readUsdRate(POL_USD, nowMs);

async function readUsdRate(feed: UsdFeed, nowMs: number = Date.now()): Promise<ShopUsdRate | null> {
  try {
    const [decimals, round] = await Promise.all([
      readContract({ chainId: feed.chainId, address: feed.address, abi: AGGREGATOR_ABI, functionName: "decimals" }),
      readContract({ chainId: feed.chainId, address: feed.address, abi: AGGREGATOR_ABI, functionName: "latestRoundData" }),
    ]);
    const [roundId, answer, , updatedAt, answeredInRound] = round as readonly [bigint, bigint, bigint, bigint, bigint];
    const age = Math.floor(nowMs / 1000) - Number(updatedAt);
    if (answer <= 0n || answeredInRound < roundId || updatedAt <= 0n || age > feed.maxAgeSeconds || age < -MAX_CLOCK_SKEW_SECONDS) return null;
    return manaUsdRate(answer, Number(decimals));
  } catch {
    return null;
  }
}

/** The account's ETH on `chainId`, or null when it can't be read. */
export async function readEthBalance(chainId: number, account: string): Promise<bigint | null> {
  try {
    const raw = await rpc(chainId as never, "eth_getBalance", [account, "latest"]);
    return typeof raw === "string" && /^0x[0-9a-fA-F]+$/.test(raw) ? BigInt(raw) : null;
  } catch {
    return null;
  }
}

const RATE_STALE_MS = 60_000;

/** The queries' keys: the rate is everyone's, a balance is its account's, removed with it on a sign-out. */
export const ethereumKeys = {
  ethUsdRate: ["shop-eth-usd-rate"] as const,
  polUsdRate: ["shop-pol-usd-rate"] as const,
  balance: (account: string, chainId: number) => ["private", account.toLowerCase(), "shop", "eth-balance", chainId] as const,
};

/**
 * ETH/USD for a network fee's USD figure, or null while it isn't known. Read again every minute while it is shown, so a
 * dialog left open stops showing a rate once the feed's round is older than its heartbeat (`readEthUsdRate` answers null).
 */
export function useEthUsd(enabled: boolean): ShopUsdRate | null {
  const eth = useQuery({ queryKey: ethereumKeys.ethUsdRate, queryFn: () => readEthUsdRate(), enabled, staleTime: RATE_STALE_MS, refetchInterval: RATE_STALE_MS, retry: false });
  return eth.data ?? null;
}

/** POL/USD for a network fee on `chainId`, as `useEthUsd` reads ETH/USD. A test network's POL has no price. */
export function usePolUsd(enabled: boolean, chainId: number): ShopUsdRate | null {
  const pol = useQuery({ queryKey: ethereumKeys.polUsdRate, queryFn: () => readPolUsdRate(), enabled: enabled && chainId === CHAIN.POLYGON, staleTime: RATE_STALE_MS, refetchInterval: RATE_STALE_MS, retry: false });
  return chainId === CHAIN.POLYGON ? (pol.data ?? null) : null;
}

/** MANA/USD and ETH/USD for a purchase's screens. */
export function useEthereumUsd(enabled: boolean): ShopEthereumUsd {
  const mana = useQuery({ ...manaRateQueryOptions({ chainId: CHAIN.ETHEREUM }), enabled, staleTime: RATE_STALE_MS, retry: false });
  const eth = useEthUsd(enabled);
  return { mana: mana.data ?? null, eth };
}

/** The account's ETH and its USD rate, as the purchase's checks read them (Account › Wallets' ETH card). */
export function useEthBalance(account: string | null, chainId: number): { balance: bigint | null | "checking"; usd: ShopUsdRate | null } {
  const balance = useQuery({ queryKey: ethereumKeys.balance(account ?? "", chainId), queryFn: () => readEthBalance(chainId, account!), enabled: account !== null, staleTime: 15_000, retry: false });
  const usd = useQuery({ queryKey: ethereumKeys.ethUsdRate, queryFn: () => readEthUsdRate(), enabled: account !== null, staleTime: RATE_STALE_MS, retry: false });
  return { balance: account === null ? null : balance.isPending ? "checking" : (balance.data ?? null), usd: usd.data ?? null };
}
