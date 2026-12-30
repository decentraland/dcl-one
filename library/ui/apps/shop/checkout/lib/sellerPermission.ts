// Whether a listed token can be sold right now: its seller holds it and lets the marketplace of the listing move it. The
// marketplace takes the token from the seller as it takes the buyer's MANA, and refuses the sale without that permission. The
// seller may turn it off, and on again, without touching the listing.

import { ERC721_ABI } from "@shop/market/lib/contracts";
import { sameAddress } from "@shop/model/address";
import { noteHead, seenThrough } from "@web-core/shop-rpc";
import { decodeFunctionResult, encodeFunctionData, isAddress, zeroAddress, type Hex } from "viem";

/**
 * `on`: it can be sold. `off`: its seller holds it, and the marketplace may not move it. `moved`: somebody else holds it.
 * `unread`: the chain didn't say in time, which is never taken for a yes.
 */
export type SellerPermission = "on" | "off" | "moved" | "unread";

/** A token of a listing. `operator`: the contract that takes it from `seller`, the one the listing names. */
export type ListedToken = { contractAddress: string; tokenId: string; seller: string; operator: string };

/** The reads it takes, both of one chain (`@web-core/shop-rpc` `ChainReader`). A reader without them leaves it unread. */
export type PermissionReader<Chain extends number = number> = {
  blockNumber?(chainId: Chain, signal?: AbortSignal): Promise<bigint>;
  callAt?(chainId: Chain, to: string, data: Hex, block: bigint, signal?: AbortSignal): Promise<Hex>;
};

/** How long one check has, all its reads and tries together. */
const CHECK_MS = 6_000;
/** A node may not have the block another one named yet: it is read again, this many times in all. */
const TRIES = 3;
const GAP_MS = 500;
/** How many times a node behind the newest block seen is passed over: about as many as fit in `CHECK_MS`. */
const STALE_TRIES = 12;
/** How many tokens of a bundle are read at a time. */
const AT_ONCE = 4;

const DIGITS = /^\d+$/;
const known = (token: ListedToken) =>
  [token.contractAddress, token.seller, token.operator].every((address) => isAddress(address, { strict: false }) && !sameAddress(address, zeroAddress)) && DIGITS.test(token.tokenId);

/** What stops a sale of several tokens: one that can't be sold stops them all, whatever is unread of the others. */
function together(answers: readonly SellerPermission[]): SellerPermission {
  for (const stop of ["moved", "off", "unread"] as const) if (answers.includes(stop)) return stop;
  return "on";
}

/**
 * Whether every one of `tokens` can be sold, as of one block that is no older than any this page saw, in an earlier check or
 * try too: a node that lags would tell a permission from before it was turned off.
 * Either permission will do, the seller's over the whole collection or over that token, and only both read as missing say
 * that it is off. No answer is kept: the next check reads the chain again. `tokens` may itself be read as of that block, for
 * an order kept on chain, which says who sells it: "moved" when the one reviewed isn't there any more.
 */
export async function readSellerPermission<Chain extends number>(
  chainId: Chain,
  tokens: readonly ListedToken[] | ((callAt: (to: string, data: Hex) => Promise<Hex>) => Promise<readonly ListedToken[] | "moved">),
  reader: PermissionReader<Chain>,
  { ms = CHECK_MS, sleep = (gap: number) => new Promise<void>((resolve) => setTimeout(resolve, gap)) }: { ms?: number; sleep?: (gap: number) => Promise<void> } = {},
): Promise<SellerPermission> {
  const sellable = (listed: readonly ListedToken[]) => listed.length > 0 && listed.every(known);
  if (!reader.blockNumber || !reader.callAt || (typeof tokens !== "function" && !sellable(tokens))) return "unread";
  const over = new AbortController();
  const timer = setTimeout(() => over.abort(), ms);
  const late = new Promise<null>((resolve) => over.signal.addEventListener("abort", () => resolve(null), { once: true }));
  /** The answer, or null when it fails or comes after the deadline: then it says nothing. */
  const said = <T>(read: Promise<T>): Promise<T | null> => Promise.race([read.catch(() => null), late]);
  const once = (listed: readonly ListedToken[]) => [...new Map(listed.map((t) => [[t.contractAddress, BigInt(t.tokenId), t.seller, t.operator].join(":").toLowerCase(), t])).values()];

  const read = async (token: ListedToken, block: bigint): Promise<SellerPermission> => {
    const ask = async (functionName: "ownerOf" | "getApproved" | "isApprovedForAll", args: readonly unknown[]) => {
      const data = encodeFunctionData({ abi: ERC721_ABI, functionName, args } as never);
      return decodeFunctionResult({ abi: ERC721_ABI, functionName, data: await reader.callAt!(chainId, token.contractAddress, data, block, over.signal) } as never) as unknown;
    };
    const id = BigInt(token.tokenId);
    const [owner, all, one] = await Promise.all([said(ask("ownerOf", [id])), said(ask("isApprovedForAll", [token.seller.toLowerCase(), token.operator.toLowerCase()])), said(ask("getApproved", [id]))]);
    // A permission is its owner's: another owner's, or one the seller left on after the token went, sells nothing.
    if (typeof owner !== "string") return "unread";
    if (!sameAddress(owner, token.seller)) return "moved";
    if (all === true || (typeof one === "string" && sameAddress(one, token.operator))) return "on";
    return all === false && typeof one === "string" ? "off" : "unread";
  };

  try {
    let answer: SellerPermission = "unread";
    for (let tries = 0, stale = 0; tries < TRIES && stale < STALE_TRIES && answer === "unread" && !over.signal.aborted; ) {
      if (tries + stale > 0) await Promise.race([sleep(GAP_MS), late]);
      const block = await said(reader.blockNumber(chainId, over.signal));
      if (block !== null && block < seenThrough(chainId)) {
        stale++;
        continue;
      }
      tries++;
      if (block === null) continue;
      noteHead(chainId, block);
      const listed = typeof tokens === "function" ? await said(tokens((to, data) => reader.callAt!(chainId, to, data, block, over.signal))) : tokens;
      if (listed === "moved") return "moved";
      if (!listed || !sellable(listed)) continue;
      const unique = once(listed);
      const answers: SellerPermission[] = [];
      for (let from = 0; from < unique.length && !over.signal.aborted; from += AT_ONCE) answers.push(...(await Promise.all(unique.slice(from, from + AT_ONCE).map((token) => read(token, block)))));
      answer = answers.length === unique.length ? together(answers) : together([...answers, "unread"]);
      // A newer block was seen while these were read: what they allowed may be over.
      if (answer === "on" && block < seenThrough(chainId)) answer = "unread";
    }
    return answer;
  } finally {
    clearTimeout(timer);
  }
}
