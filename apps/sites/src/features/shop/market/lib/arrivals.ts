// What an account bought here, until its reads have it: they are asked again while a page that shows them is open, and My
// items shows a token seen bought first in its list meanwhile. Only this file joins those rows to the server's.
import { useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useReducer, useRef } from "react";

import type { NftResult } from "@catalyst-api/market/NftResult";
import { sameAddress } from "@shop/model/address";
import { isEthereum, type ChainId } from "@shop/model/chain";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { isMyLand } from "@shop/land/my-land";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { epochMs } from "../../land/format";
import { lookAtReceipt } from "../components/useTxWatch";
import { readContract } from "./rpc";
import { bounded, READ_TIMEOUT_MS } from "./tx";
import { tokenKey } from "../store/cancelledOffers";
import { CONFIRMED_FOR_MS, forgetPurchases, updatePurchase, usePurchases, type Purchase } from "./confirmed-sales";

const FIRST_READ_MS = 3_000;
const LAST_READ_MS = 30_000;
/** A receipt seen before that this many looks in a row don't find: nodes at different blocks can miss one. */
const LOOKS_WITHOUT = 3;
/** Past it, no node is still behind the block of a purchase seen done: another owner is a later one. */
const NODES_AGREE_MS = 2 * 60_000;
/** How long before a purchase was seen done its copies may have been made. */
const MINTED_BEFORE_MS = 10 * 60_000;

/** How many times in a row the server's list has a token before a page that still doesn't show it is taken as right: it is on another page, or behind a filter. */
const LISTS_BEHIND = 3;

type Token = { contractAddress: string; tokenId: string; chainId: number };

const networkOf = (chainId: number) => (isEthereum(chainId as ChainId) ? "ETHEREUM" : "MATIC");

/** Whether the server's list of the account's items has it. Throws when that can't be read. */
async function hasArrived(p: Purchase): Promise<boolean> {
  const { nfts } = shopClient().market;
  if (p.kind === "name") {
    const { data } = await nfts({ owner: p.account, category: "ens", search: p.name, first: 10 });
    return data.some(({ nft }) => nft.name.toLowerCase() === p.name.toLowerCase());
  }
  const its = { owner: p.account, contractAddress: p.contractAddress.toLowerCase(), network: networkOf(p.chainId) } as const;
  if (p.kind === "token") {
    const { data } = await nfts({ ...its, tokenId: p.tokenId, first: 1 });
    return data.some(({ nft }) => tokenKey(nft) === tokenKey(p) && sameAddress(nft.owner, p.account));
  }
  const { data } = await nfts({ ...its, itemId: p.itemId, sortBy: "newest", first: p.copies });
  return data.filter(({ nft }) => nft.chainId === p.chainId && sameAddress(nft.contractAddress, p.contractAddress) && epochMs(nft.createdAt) >= p.at - MINTED_BEFORE_MS).length >= p.copies;
}

const ownerNow = (p: Purchase & Token) =>
  readContract({ chainId: p.chainId as ChainId, address: p.contractAddress, abi: ERC721_ABI, functionName: "ownerOf", args: [BigInt(p.tokenId)] }) as Promise<string>;

/** What a read says within its time; null when it failed, or never answered. */
const said = <T>(read: Promise<T>): Promise<T | null> => bounded(read, READ_TIMEOUT_MS).catch(() => null);

const listsOf = (account: string) => ({
  items: ({ queryKey: [list, owner] }: { queryKey: readonly unknown[] }) => list === "my-assets" && typeof owner === "string" && sameAddress(owner, account),
  land: isMyLand,
});

/** Reads the account's lists again, those on screen now, and throws when one of them can't be. */
async function readLists(qc: QueryClient, account: string): Promise<void> {
  const { items, land } = listsOf(account);
  await Promise.all([items, land].map((predicate) => qc.invalidateQueries({ predicate }, { throwOnError: true })));
}

/** Whether a list on screen shows the token. */
function listed(qc: QueryClient, account: string, p: Purchase): boolean {
  if (p.kind !== "token") return false;
  const { items, land } = listsOf(account);
  return [items, land].some((predicate) =>
    qc.getQueryCache().findAll({ predicate, type: "active" }).some(({ state }) => {
      const page = state.data as { items?: Token[]; results?: NftResult[] } | undefined;
      return [...(page?.items ?? []), ...(page?.results ?? []).map(({ nft }) => nft)].some((token) => tokenKey(token) === tokenKey(p));
    }),
  );
}

/**
 * Asks for what `account` bought here, or for `only` that token, more and more apart, until the server has it. Then its lists
 * are read again, and the purchase is forgotten once what is on screen has it (`onArrived` tells it of a token's page, which
 * reads itself there). After ten minutes it is `late`, and asked for once each time the page opens.
 * A hidden page asks for nothing.
 */
export function useArrivals(account: string | null, only: Token | null = null, onArrived?: () => Promise<boolean>): { purchases: readonly Purchase[]; again(): void } {
  const qc = useQueryClient();
  const all = usePurchases();
  const key = only && tokenKey(only);
  const purchases = useMemo(
    () => all.filter((p) => !!account && sameAddress(p.account, account) && (key === null || (p.kind === "token" && tokenKey(p) === key))),
    [all, account, key],
  );
  const [round, startAgain] = useReducer((n: number) => n + 1, 0);
  const asked = purchases.filter((p) => p.standing !== "failed").map((p) => `${p.id}@${p.at}`).join();
  const latest = useRef({ purchases, onArrived });
  latest.current = { purchases, onArrived };
  // Kept over a change of what is asked: a receipt seen once stays seen.
  const looks = useRef({ receipts: new Map<string, { seen: boolean; without: number }>(), arrived: new Map<string, number>() });
  useEffect(() => {
    if (!account || asked === "") return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const { receipts, arrived: rounds } = looks.current;
    const look = async (p: Purchase): Promise<boolean> => {
      const seenBought = p.kind === "token" && p.hash !== null;
      const [arrived, receipt, owner] = await Promise.all([
        said(hasArrived(p)),
        seenBought ? said(lookAtReceipt(p.chainId as ChainId, p.hash!)) : null,
        seenBought ? said(ownerNow(p)) : null,
      ]);
      if (!live || arrived) return !!arrived;
      const theirs = owner !== null && sameAddress(owner, p.account);
      const { seen, without } = receipts.get(p.id) ?? { seen: false, without: 0 };
      // Its receipt was there and isn't: the network is taking its block back, and until then names the seller again.
      const takenBack = receipt === "waiting" && (seen || p.standing === "undone");
      const elsewhere = owner !== null && !theirs && Date.now() - p.at > NODES_AGREE_MS;
      if (receipt === "reverted" && !theirs) updatePurchase(p.id, { standing: "failed" });
      // Sold or given away since, here or anywhere else: the purchase is over, whatever is known of its receipt.
      else if (elsewhere && !takenBack) forgetPurchases([p.id]);
      else if (theirs || receipt === "confirmed") {
        receipts.set(p.id, { seen: seen || receipt === "confirmed", without: 0 });
        if (theirs || p.standing !== "unchecked") updatePurchase(p.id, { standing: "done" });
      } else if (receipt === "waiting") {
        receipts.set(p.id, { seen, without: without + 1 });
        // One never seen says nothing: a wallet that raised the fee sent it under another hash.
        if (seen && (elsewhere || without + 1 >= LOOKS_WITHOUT) && p.standing === "done") updatePurchase(p.id, { standing: "undone" });
      }
      return false;
    };
    const next = (wait: number) => {
      timer = setTimeout(async () => {
        if (document.hidden) return next(FIRST_READ_MS);
        const open = latest.current.purchases.filter((p) => p.standing !== "failed");
        const found = await Promise.all(open.map(look));
        if (!live) return;
        const arrived = open.filter((_, i) => found[i]);
        if (arrived.length > 0) {
          const [lists, page] = await Promise.all([said(readLists(qc, account).then(() => true)), only ? said(Promise.resolve(latest.current.onArrived?.())) : null]);
          if (!live) return;
          // Not before what is on screen has it: a list or a page that couldn't be read, or is still behind, would lose it.
          const shown = arrived.filter((p) => {
            if (only) return lists && page;
            if (!lists) return false;
            rounds.set(p.id, (rounds.get(p.id) ?? 0) + 1);
            return listed(qc, account, p) || rounds.get(p.id)! >= LISTS_BEHIND;
          });
          if (shown.length > 0) {
            for (const p of shown) rounds.delete(p.id);
            // Those left are asked for again from the start.
            return forgetPurchases(shown.map((p) => p.id));
          }
        }
        for (const p of open) if (Date.now() >= p.until) updatePurchase(p.id, { late: true });
        if (open.some((p) => Date.now() < p.until) || arrived.length > 0) next(Math.min(Math.max(wait, FIRST_READ_MS / 2) * 2, LAST_READ_MS));
      }, wait);
    };
    next(latest.current.purchases.some((p) => p.standing === "unchecked" || Date.now() >= p.until) ? 0 : FIRST_READ_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // `only` by its key: a page hands a new object each time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, asked, round, qc, key]);
  return {
    purchases,
    again: () => {
      for (const p of purchases) if (p.late) updatePurchase(p.id, { late: false, until: Date.now() + CONFIRMED_FOR_MS });
      startAgain();
    },
  };
}

const boughtToken = (account: string, token: Token) => ({
  queryKey: ["private", account.toLowerCase(), "shop", "bought-token", tokenKey(token)],
  queryFn: async ({ signal }: { signal: AbortSignal }): Promise<NftResult> => {
    const query = { contractAddress: token.contractAddress.toLowerCase(), tokenId: token.tokenId, network: networkOf(token.chainId), first: 1 } as const;
    const { data } = await shopClient().market.nfts(query, { signal });
    const found = data.find(({ nft }) => tokenKey(nft) === tokenKey(token));
    if (!found) throw new Error("The server answered another token.");
    return found;
  },
  // Only its name, picture and kind are used, which a sale doesn't change.
  staleTime: Infinity,
});

/** Reads what a bought token looks like while its finished screen shows, so that My items has it at once. */
export const readBoughtToken = (qc: QueryClient, account: string, token: Token): void => void qc.prefetchQuery(boughtToken(account, token));

/** A purchase My items has something to say of. `row`: the token as the server knows it, without its last owner's sale. */
export type Bought = { purchase: Purchase; row: NftResult | null };

/** The tokens among `purchases` that were seen bought, the newest first. */
export function useBought(account: string, purchases: readonly Purchase[]): Bought[] {
  const seen = purchases.filter((p): p is Extract<Purchase, { kind: "token" }> => p.kind === "token" && p.hash !== null).reverse();
  const reads = useQueries({ queries: seen.map((p) => boughtToken(account, p)) });
  return seen.map((purchase, i) => {
    const read = reads[i]?.data ?? null;
    return { purchase, row: read && { ...read, order: null, rental: null } };
  });
}

/** The server's `rows` after the bought ones they don't have: where both have a token, the server's row is the one shown. */
export function withBought<Row>(rows: readonly Row[], bought: readonly Row[], tokenOf: (row: Row) => Token): { row: Row; bought: boolean }[] {
  const has = new Set(rows.map((row) => tokenKey(tokenOf(row))));
  return [...bought.filter((row) => !has.has(tokenKey(tokenOf(row)))).map((row) => ({ row, bought: true })), ...rows.map((row) => ({ row, bought: false }))];
}
