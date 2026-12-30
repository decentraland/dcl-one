// What an account bought here, until its reads have it: they are asked again while a page that shows them is open, and My
// items shows a token seen bought first in its list meanwhile. Only this file joins those rows to the server's.
import { useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useReducer, useRef } from "react";

import type { NftResult } from "@catalyst-api/market/NftResult";
import { sameAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { fetchNftResult } from "@shop/land/api";
import { isMyLand } from "@shop/land/my-land";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { epochMs } from "../../land/format";
import { lookAtReceipt } from "../components/useTxWatch";
import { readContract } from "./rpc";
import { CONFIRMED_FOR_MS, forgetPurchases, updatePurchase, usePurchases, type Purchase } from "./confirmed-sales";

const FIRST_READ_MS = 3_000;
const LAST_READ_MS = 30_000;
/** A receipt seen before that this many looks in a row don't find: nodes at different blocks can miss one. */
const LOOKS_WITHOUT = 3;
/** Past it, no node is still behind the block of a purchase seen done: another owner is a later one. */
const NODES_AGREE_MS = 2 * 60_000;
/** How long before a purchase was seen done its copies may have been made. */
const MINTED_BEFORE_MS = 10 * 60_000;

type Token = { contractAddress: string; tokenId: string };

/** Whether the server's list of the account's items has it. Throws when that can't be read. */
async function hasArrived(p: Purchase): Promise<boolean> {
  const { nfts } = shopClient().market;
  if (p.kind === "token") {
    const { data } = await nfts({ owner: p.account, contractAddress: p.contractAddress.toLowerCase(), tokenId: p.tokenId, first: 1 });
    return data.some(({ nft }) => nft.chainId === p.chainId && nft.tokenId === p.tokenId && sameAddress(nft.owner, p.account));
  }
  if (p.kind === "name") {
    const { data } = await nfts({ owner: p.account, category: "ens", search: p.name, first: 10 });
    return data.some(({ nft }) => nft.name.toLowerCase() === p.name.toLowerCase());
  }
  const { data } = await nfts({ owner: p.account, contractAddress: p.contractAddress.toLowerCase(), itemId: p.itemId, sortBy: "newest", first: p.copies });
  return data.filter(({ nft }) => epochMs(nft.createdAt) >= p.at - MINTED_BEFORE_MS).length >= p.copies;
}

const ownerNow = (p: Purchase & Token) =>
  readContract({ chainId: p.chainId as ChainId, address: p.contractAddress, abi: ERC721_ABI, functionName: "ownerOf", args: [BigInt(p.tokenId)] }) as Promise<string>;

/** Reads the account's lists again, those on screen now, and throws when one of them can't be. */
async function readLists(qc: QueryClient, account: string): Promise<void> {
  const mine = ({ queryKey: [list, owner] }: { queryKey: readonly unknown[] }) => list === "my-assets" && typeof owner === "string" && sameAddress(owner, account);
  await Promise.all([qc.invalidateQueries({ predicate: mine }, { throwOnError: true }), qc.invalidateQueries({ predicate: isMyLand }, { throwOnError: true })]);
}

/**
 * Asks for what `account` bought here, or for `only` that token, more and more apart, until the server has it. Then its lists
 * are read again and the purchase is forgotten. After ten minutes it is `late`, and asked for once each time the page opens.
 * A hidden page asks for nothing.
 */
export function useArrivals(account: string | null, only: Token | null = null, onArrived?: () => Promise<unknown> | void): { purchases: readonly Purchase[]; again(): void } {
  const qc = useQueryClient();
  const all = usePurchases();
  const key = only && `${only.contractAddress.toLowerCase()}-${only.tokenId}`;
  const purchases = useMemo(
    () => all.filter((p) => !!account && sameAddress(p.account, account) && (key === null || (p.kind === "token" && `${p.contractAddress.toLowerCase()}-${p.tokenId}` === key))),
    [all, account, key],
  );
  const [round, startAgain] = useReducer((n: number) => n + 1, 0);
  const asked = purchases.filter((p) => p.standing !== "failed").map((p) => `${p.id}@${p.at}`).join();
  const latest = useRef({ purchases, onArrived });
  latest.current = { purchases, onArrived };
  useEffect(() => {
    if (!account || asked === "") return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const receipts = new Map<string, { seen: boolean; without: number }>();
    const look = async (p: Purchase): Promise<boolean> => {
      const seenBought = p.kind === "token" && p.hash !== null;
      const [arrived, receipt, owner] = await Promise.all([
        hasArrived(p).catch(() => false),
        seenBought ? lookAtReceipt(p.chainId as ChainId, p.hash!).catch(() => null) : null,
        seenBought ? ownerNow(p).catch(() => null) : null,
      ]);
      if (!live || arrived) return arrived;
      const theirs = owner !== null && sameAddress(owner, p.account);
      if (receipt === "reverted" && !theirs) updatePurchase(p.id, { standing: "failed" });
      else if (theirs || receipt === "confirmed") {
        receipts.set(p.id, { seen: receipt === "confirmed" || !!receipts.get(p.id)?.seen, without: 0 });
        // Sold or given away since, here or anywhere else: the purchase is over.
        if (owner !== null && !theirs && Date.now() - p.at > NODES_AGREE_MS) forgetPurchases([p.id]);
        else if (theirs || p.standing !== "unchecked") updatePurchase(p.id, { standing: "done" });
      } else if (receipt === "waiting") {
        const { seen, without } = receipts.get(p.id) ?? { seen: false, without: 0 };
        receipts.set(p.id, { seen, without: without + 1 });
        // One never seen says nothing: a wallet that raised the fee sent it under another hash.
        if (seen && without + 1 >= LOOKS_WITHOUT && p.standing === "done") updatePurchase(p.id, { standing: "undone" });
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
        let read = true;
        if (arrived.length > 0) {
          read = await Promise.all([readLists(qc, account), latest.current.onArrived?.()]).then(() => true, () => false);
          if (!live) return;
          // Not before the lists have it: a list that couldn't be read would lose the row.
          if (read) return forgetPurchases(arrived.map((p) => p.id));
        }
        for (const p of open) if (Date.now() >= p.until) updatePurchase(p.id, { late: true });
        if (open.some((p) => Date.now() < p.until) || !read) next(Math.min(Math.max(wait, FIRST_READ_MS / 2) * 2, LAST_READ_MS));
      }, wait);
    };
    next(latest.current.purchases.some((p) => p.standing === "unchecked" || Date.now() >= p.until) ? 0 : FIRST_READ_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [account, asked, round, qc]);
  return {
    purchases,
    again: () => {
      for (const p of purchases) if (p.late) updatePurchase(p.id, { late: false, until: Date.now() + CONFIRMED_FOR_MS });
      startAgain();
    },
  };
}

const boughtTokenKey = (account: string, { contractAddress, tokenId }: Token) => ["private", account.toLowerCase(), "shop", "bought-token", contractAddress.toLowerCase(), tokenId];
const boughtToken = (account: string, token: Token) => ({
  queryKey: boughtTokenKey(account, token),
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchNftResult(token.contractAddress, token.tokenId, { client: shopClient(), signal }),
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
    const answer = reads[i]?.data;
    // The same address and number can be another chain's token.
    const read = answer?.nft.chainId === purchase.chainId ? answer : null;
    return { purchase, row: read && { ...read, order: null, rental: null } };
  });
}

const rowKey = ({ chainId, contractAddress, tokenId }: Token & { chainId: number }) => `${chainId}|${contractAddress.toLowerCase()}|${tokenId}`;

/** The server's `rows` after the bought ones they don't have: where both have a token, the server's row is the one shown. */
export function withBought<Row>(rows: readonly Row[], bought: readonly Row[], tokenOf: (row: Row) => Token & { chainId: number }): { row: Row; bought: boolean }[] {
  const has = new Set(rows.map((row) => rowKey(tokenOf(row))));
  return [...bought.filter((row) => !has.has(rowKey(tokenOf(row)))).map((row) => ({ row, bought: true })), ...rows.map((row) => ({ row, bought: false }))];
}
