// What an account bought here, until its reads have it: they are asked again while a page that shows them is open, and My
// items shows a token seen bought first in its list meanwhile. Only this file joins those rows to the server's.
import { useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useReducer, useRef } from "react";

import type { NftResult } from "@catalyst-api/market/NftResult";
import { sameAddress } from "@shop/model/address";
import { isEthereum, type ChainId } from "@shop/model/chain";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { isMyLand } from "@shop/land/my-land";
import { landNetwork } from "@shop/land/contracts";
import { isHeldByRentals, isRentalExecuted, isRentalOpen } from "@shop/land/rentalTerms";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { epochMs } from "../../land/format";
import { lookAtReceipt } from "../components/useTxWatch";
import { readContract } from "./rpc";
import { bounded, READ_TIMEOUT_MS } from "./tx";
import { tokenKey } from "../store/cancelledOffers";
import { ITEMS_PAGE_SIZE } from "@shop/discovery/lib/itemsGrid";
import { decodeTokenId } from "@shop/detail/lib/token-id";
import { mintedTokens, type ChainReader } from "@web-core/shop-rpc";
import { confirmMinted, CONFIRMED_FOR_MS, forgetPurchases, forgetRented, forgetSent, leftHere, purchasesArrived, rentedStands, sentStands, updatePurchase, usePurchases, useRentals, useRented, useSent, type ItemLook, type Purchase, type RentedHere } from "./confirmed-sales";

const FIRST_READ_MS = 3_000;
const LAST_READ_MS = 30_000;
/** A receipt seen before that this many looks in a row don't find: nodes at different blocks can miss one. */
const LOOKS_WITHOUT = 3;
/** Past it, no node is still behind the block of a purchase seen done: another owner is a later one. */
const NODES_AGREE_MS = 2 * 60_000;
/** How long before a purchase was seen done its copies may have been made. */
const MINTED_BEFORE_MS = 10 * 60_000;

type Token = { contractAddress: string; tokenId: string; chainId: number };
/** Whether a token of the server's list was sent away here. */
export type Left = (token: Token) => boolean;
type Goal = Purchase | (Token & { kind: "token"; account: string });

const networkOf = (chainId: number) => (isEthereum(chainId as ChainId) ? "ETHEREUM" : "MATIC");

/** What the server's list of the account's items has of it, with a token's category; null when nothing. Throws when that can't be read. */
async function arrival(p: Goal): Promise<{ category?: string } | null> {
  const { nfts } = shopClient().market;
  if (p.kind === "name") {
    const { data } = await nfts({ owner: p.account, category: "ens", search: p.name, first: 10 });
    return data.some(({ nft }) => nft.name.toLowerCase() === p.name.toLowerCase()) ? {} : null;
  }
  const its = { owner: p.account, contractAddress: p.contractAddress.toLowerCase(), network: networkOf(p.chainId) } as const;
  if (p.kind === "token") {
    const { data } = await nfts({ ...its, tokenId: p.tokenId, first: 1 });
    return data.find(({ nft }) => tokenKey(nft) === tokenKey(p) && sameAddress(nft.owner, p.account))?.nft ?? null;
  }
  const { data } = await nfts({ ...its, itemId: p.itemId, sortBy: "newest", first: p.copies });
  return data.filter(({ nft }) => nft.chainId === p.chainId && sameAddress(nft.contractAddress, p.contractAddress) && epochMs(nft.createdAt) >= (p.since ?? p.at) - MINTED_BEFORE_MS).length >= p.copies ? {} : null;
}

const ownerNow = (p: Token) =>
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

/**
 * Where a token of `category` stands in the first page of the account's list with no filter, the one that shows what was just
 * bought: `shown`; `onAnother`, left out of a full page that has more after it; `behind`, left out of any other. `unseen` when
 * that page isn't on screen, or wasn't read, whatever a filtered list or a later page has.
 */
function inLists(qc: QueryClient, account: string, p: Token, category: string | undefined): "shown" | "behind" | "onAnother" | "unseen" {
  const isLand = category === "parcel" || category === "estate";
  const { items, land } = listsOf(account);
  const its = (query: { queryKey: readonly unknown[] }) => (isLand ? land(query) && query.queryKey[4] === "owned" && sameAddress(String(query.queryKey[1]), account) : items(query) && query.queryKey[2] === category);
  for (const { queryKey, state } of qc.getQueryCache().findAll({ predicate: its, type: "active" })) {
    // The filters and the page are what tells one list's key from another's (myAssetsKey, usePagedList).
    const [status, rarities, subCategory, search, , network] = isLand ? ["all", [], null, "", "", "all"] : (queryKey.slice(3) as [string, string[], unknown, string, string, string]);
    if (status !== "all" || rarities.length > 0 || subCategory || search || network !== "all" || queryKey.at(-1) !== 0) continue;
    const page = state.data as { items?: Token[]; results?: NftResult[]; total: number } | undefined;
    if (!page) continue;
    const tokens: Token[] = page.items ?? (page.results ?? []).map(({ nft }) => nft);
    if (tokens.some((token) => tokenKey(token) === tokenKey(p))) return "shown";
    return tokens.length >= ITEMS_PAGE_SIZE && page.total > tokens.length ? "onAnother" : "behind";
  }
  return "unseen";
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
  const looks = useRef(new Map<string, { seen: boolean; without: number }>());
  useEffect(() => {
    if (!account || asked === "") return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const receipts = looks.current;
    const look = async (p: Purchase): Promise<{ category?: string } | null> => {
      const seenBought = p.kind === "token" && p.hash !== null;
      const [arrived, receipt, owner] = await Promise.all([
        said(arrival(p)),
        seenBought ? said(lookAtReceipt(p.chainId as ChainId, p.hash!)) : null,
        seenBought ? said(ownerNow(p)) : null,
      ]);
      if (!live) return null;
      const theirs = owner !== null && sameAddress(owner, p.account);
      if (p.standing === "sent") {
        // Until it goes through the token is its seller's.
        if (theirs) updatePurchase(p.id, { standing: "done", at: Date.now(), until: Date.now() + CONFIRMED_FOR_MS });
        else if (receipt === "reverted") forgetPurchases([p.id]);
        return null;
      }
      const { seen, without } = receipts.get(p.id) ?? { seen: false, without: 0 };
      // Its receipt was there and isn't: the network is taking its block back, and until then names the seller again.
      const takenBack = receipt === "waiting" && (seen || p.standing === "undone");
      const elsewhere = owner !== null && !theirs && Date.now() - p.at > NODES_AGREE_MS;
      // What the chain says against it comes before a list that may be behind.
      if (receipt === "reverted" && !theirs) {
        updatePurchase(p.id, { standing: "failed" });
        return null;
      }
      // Sold or given away since, here or anywhere else: the purchase is over, whatever is known of its receipt.
      if (elsewhere && !takenBack) {
        forgetPurchases([p.id]);
        return null;
      }
      let undone = p.standing === "undone";
      if (theirs || receipt === "confirmed") {
        undone = false;
        receipts.set(p.id, { seen: seen || receipt === "confirmed", without: 0 });
        // After a reload only its owner says it is still theirs.
        if (theirs || p.standing !== "unchecked") updatePurchase(p.id, { standing: "done" });
      } else if (receipt === "waiting") {
        receipts.set(p.id, { seen, without: without + 1 });
        // One never seen says nothing: a wallet that raised the fee sent it under another hash.
        if (seen && (elsewhere || without + 1 >= LOOKS_WITHOUT) && p.standing === "done") {
          undone = true;
          updatePurchase(p.id, { standing: "undone" });
        }
      }
      // The server may still hold what the network took back.
      return arrived && !elsewhere && !undone ? arrived : null;
    };
    const next = (wait: number) => {
      timer = setTimeout(async () => {
        if (document.hidden) return next(FIRST_READ_MS);
        const open = latest.current.purchases.filter((p) => p.standing !== "failed");
        const found = await Promise.all(open.map(look));
        if (!live) return;
        const arrived = open.filter((_, i) => found[i]);
        const unseen = new Set<Purchase>();
        if (arrived.length > 0) {
          const [lists, page] = await Promise.all([said(readLists(qc, account).then(() => true)), only ? said(Promise.resolve(latest.current.onArrived?.())) : null]);
          if (!live) return;
          // Not before what is on screen has it: a list or a page that couldn't be read, or is still behind, would lose it.
          const over = arrived.filter((p) => {
            if (!lists) return false;
            if (only) return page;
            // No row stands for what isn't a token yet: only the lists have to be read.
            if (p.kind !== "token") return true;
            const at = inLists(qc, account, p, found[open.indexOf(p)]!.category);
            if (at === "unseen") unseen.add(p);
            return at === "shown" || at === "onAnother";
          });
          // Those left are asked for again from the start.
          if (over.length > 0) return purchasesArrived(over);
        }
        for (const p of open.filter((one) => one.standing !== "sent" && Date.now() >= one.until)) {
          // The server has it, and no list on screen lacks it.
          if (unseen.has(p)) purchasesArrived([p]);
          else updatePurchase(p.id, { late: true });
        }
        if (open.some((p) => Date.now() < p.until)) next(Math.min(Math.max(wait, FIRST_READ_MS / 2) * 2, LAST_READ_MS));
      }, wait);
    };
    next(latest.current.purchases.some((p) => p.standing === "unchecked" || p.standing === "sent" || Date.now() >= p.until) ? 0 : FIRST_READ_MS);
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

/** Whether a list on screen still has a token as `account`'s. */
function stillListed(qc: QueryClient, account: string, token: Token): boolean {
  const { items, land } = listsOf(account);
  const lists = qc.getQueryCache().findAll({ type: "active", predicate: (query) => items(query) || (land(query) && query.queryKey[4] === "owned" && sameAddress(String(query.queryKey[1]), account)) });
  return lists.some(({ state }) => {
    const page = state.data as { items?: Token[]; results?: NftResult[] } | undefined;
    return (page?.items ?? page?.results?.map(({ nft }) => nft) ?? []).some((one) => tokenKey(one) === tokenKey(token));
  });
}

/**
 * Whether a token, by what the reads say `account`'s, was seen leaving it here. Its owner is asked for, more and more apart: one
 * that is the account's again is shown again, so one that is hidden is asked for as long as it is. Once the server has let it go the
 * lists are read again and it is forgotten.
 * A page of `only` that token reads itself instead (`reread`), and has no `account` to ask for once it names another owner.
 */
export function useSentAway(account: string | null, only: Token | null = null, reread?: () => Promise<void>): Left {
  const qc = useQueryClient();
  const all = useSent();
  const key = only && tokenKey(only);
  const mine = useMemo(() => all.filter((s) => !!account && sameAddress(s.account, account) && (key === null || tokenKey(s) === key)), [all, account, key]);
  const asked = mine.map((s) => `${tokenKey(s)}@${s.at}`).join();
  const latest = useRef({ mine, reread });
  latest.current = { mine, reread };
  useEffect(() => {
    if (!account || asked === "") return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const next = (wait: number) => {
      timer = setTimeout(async () => {
        if (document.hidden) return next(FIRST_READ_MS);
        const open = latest.current.mine;
        let hidden = false;
        const left = await Promise.all(
          open.map(async (sent) => {
            const [owner, listed] = await Promise.all([said(ownerNow(sent)), key === null ? said(arrival({ kind: "token", ...sent }).then((row) => ({ row }))) : null]);
            if (!live) return false;
            const theirs = owner !== null && sameAddress(owner, account);
            if (owner !== null && !theirs) sentStands(sent);
            // A node still behind its block names the account too.
            else if (theirs && sent.standing === "done" && Date.now() - sent.stood > NODES_AGREE_MS) {
              forgetSent(sent);
              return false;
            }
            hidden ||= sent.standing === "done" || (owner !== null && !theirs);
            return owner !== null && !theirs && !!listed && !listed.row;
          }),
        );
        if (!live) return;
        const gone = open.filter((_, i) => left[i]);
        // Not before what is on screen has let it go too: it would show again.
        if (gone.length > 0 && (await said(readLists(qc, account).then(() => true)))) for (const sent of gone) if (!stillListed(qc, account, sent)) forgetSent(sent);
        if (key !== null) await said(Promise.resolve(latest.current.reread?.()));
        if (live && (hidden || open.some((s) => Date.now() < s.at + CONFIRMED_FOR_MS))) next(Math.min(Math.max(wait, FIRST_READ_MS / 2) * 2, LAST_READ_MS));
      }, wait);
    };
    next(latest.current.mine.some((s) => s.standing === "unchecked") ? 0 : FIRST_READ_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [account, asked, qc, key]);
  return (token) => leftHere(all, token, account);
}

/** Whether a read of the LAND has the rental: the Rentals contract holds it, and the listing it took isn't open any more. */
const hasRental = ({ nft, rental }: NftResult, rented: RentedHere): boolean =>
  isHeldByRentals(nft) && !!rental && (!isRentalOpen(rental) || (rented.listing !== null && rental.id !== rented.listing));

/**
 * The LAND as it is once rented: with the Rentals contract, off sale, and its listing taken by the account. One that contract
 * held already may be a rental extended, whose days follow an end this read doesn't have: no end is told then.
 */
function asRented(read: NftResult, rented: RentedHere): NftResult {
  const { nft, rental } = read;
  const taken = !isHeldByRentals(nft) && isRentalOpen(rental) && (rented.listing === null || rental!.id === rented.listing);
  const its = taken ? { ...rental!, status: "executed" as const, tenant: rented.account, startedAt: rented.sentAt, rentedDays: rented.days } : isRentalExecuted(rental) && sameAddress(rental!.tenant, rented.account) ? rental : null;
  return { nft: { ...nft, owner: landNetwork(nft.chainId).rentals, activeOrderId: null, openRentalId: null }, order: null, rental: its };
}

/**
 * A LAND's page with what `account` rented of it here, while its reads don't have it. It is read again (`reread`) more and more
 * apart until they do. Past `until` only the chain says that it still stands: that the Rentals contract holds the LAND. A hidden
 * page asks for nothing.
 */
export function useRentedHere(read: NftResult | null, account: string | null, reread: () => Promise<void>): NftResult | null {
  const rented = useRented(read?.nft ?? null, account);
  const arrived = !!read && !!rented && hasRental(read, rented);
  const latest = useRef(reread);
  latest.current = reread;
  useEffect(() => {
    if (!rented) return;
    if (arrived) return forgetRented(rented);
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const next = (wait: number) => {
      timer = setTimeout(async () => {
        if (document.hidden) return next(FIRST_READ_MS);
        if (Date.now() < rented.until) await said(latest.current());
        else {
          const owner = await said(ownerNow(rented));
          if (!live) return;
          return owner !== null && isHeldByRentals({ chainId: rented.chainId, owner }) ? rentedStands(rented) : forgetRented(rented);
        }
        if (live) next(Math.min(Math.max(wait, FIRST_READ_MS / 2) * 2, LAST_READ_MS, Math.max(rented.until - Date.now(), 0)));
      }, wait);
    };
    next(rented.standing === "unchecked" ? 0 : FIRST_READ_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [rented, arrived]);
  return useMemo(() => (read && rented?.standing === "done" && !arrived ? asRented(read, rented) : read), [read, rented, arrived]);
}

/**
 * Whether `account` rented a LAND here that `listed`, those its list says it rents now, doesn't have yet (null: not read). The
 * list is read again (`reread`) more and more apart until it has it, or the rental isn't waited for any more. A hidden page asks
 * for nothing.
 */
export function useRentalsArriving(account: string, listed: readonly Token[] | null, reread: () => Promise<unknown>): boolean {
  const all = useRentals();
  const [, waitedOut] = useReducer((n: number) => n + 1, 0);
  const waited = listed ? all.filter((r) => sameAddress(r.account, account) && Date.now() < r.until && !listed.some((land) => tokenKey(land) === tokenKey(r))) : [];
  const asked = waited.map((r) => `${tokenKey(r)}@${r.until}`).join();
  const until = Math.max(0, ...waited.map((r) => r.until));
  const latest = useRef(reread);
  latest.current = reread;
  useEffect(() => {
    if (asked === "") return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const next = (wait: number) => {
      timer = setTimeout(async () => {
        if (Date.now() >= until) return waitedOut();
        if (document.hidden) return next(FIRST_READ_MS);
        await said(latest.current());
        if (live) next(Math.min(wait * 2, LAST_READ_MS, Math.max(until - Date.now(), 0)));
      }, wait);
    };
    next(FIRST_READ_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [asked, until]);
  return asked !== "";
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

/** What a purchase of new copies bought, and how its item looks; null when nobody knows. */
export type Copies = { contractAddress: string; itemId: string; look: ItemLook | null };

/** An item's look, from what the page sold it as. */
export const lookOf = (shown: { name: string; thumbnail?: string; category?: string; rarity?: string; urn?: string }): ItemLook | null =>
  shown.category === "wearable" || shown.category === "emote"
    ? { name: shown.name, image: shown.thumbnail ?? "", category: shown.category, ...(shown.rarity ? { rarity: shown.rarity } : {}), ...(shown.urn ? { urn: shown.urn } : {}) }
    : null;

/** Between reads of a receipt already seen: the node that answers may not have its block yet. */
const RECEIPT_WAITS_MS = [0, 1_000, 3_000, 9_000];

/**
 * Finds which tokens the transaction `hash`, sent by this page and seen confirmed, made for `account`, so that My items shows
 * them before the server has them. A receipt that can't be read leaves the copies waited for as they were (`confirmBought`).
 */
export async function findMinted(reader: ChainReader, bought: readonly Copies[], hash: string, account: string, chainId: number): Promise<void> {
  for (const wait of RECEIPT_WAITS_MS) {
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const receipt = await said(reader.receipt(chainId, hash));
    if (!receipt) continue;
    if (receipt.status !== "success") return;
    for (const { contractAddress, itemId, look } of bought) {
      const tokens = mintedTokens(receipt, { contract: contractAddress, to: account }).filter((token) => decodeTokenId(token).itemId === itemId);
      if (look && tokens.length > 0) confirmMinted({ contractAddress, itemId }, tokens, hash, look, account, chainId);
    }
    return;
  }
}

/** A copy made here as the server will list it. */
export function mintedRow(p: Token & { account: string; at: number; item: ItemLook }): NftResult {
  const { itemId, issuedId } = decodeTokenId(p.tokenId);
  const { name, image, category, rarity, urn } = p.item;
  return {
    nft: { id: `${p.contractAddress}-${p.tokenId}`, contractAddress: p.contractAddress, tokenId: p.tokenId, itemId, issuedId, name, image, category, urn, chainId: p.chainId, network: networkOf(p.chainId), owner: p.account, createdAt: p.at, updatedAt: p.at, soldAt: 0, url: "", activeOrderId: null, openRentalId: null, data: { [category]: { rarity } } as unknown as NftResult["nft"]["data"] },
    order: null,
    rental: null,
  };
}

/** Reads what a bought token looks like while its finished screen shows, so that My items has it at once. */
export const readBoughtToken = (qc: QueryClient, account: string, token: Token): void => void qc.prefetchQuery(boughtToken(account, token));

/** A purchase My items has something to say of. `row`: the token as the server knows it, without its last owner's sale. */
export type Bought = { purchase: Purchase; row: NftResult | null };

/** The tokens among `purchases` that were seen bought, the newest first. */
export function useBought(account: string, purchases: readonly Purchase[]): Bought[] {
  const seen = purchases.filter((p): p is Extract<Purchase, { kind: "token" }> => p.kind === "token" && p.hash !== null).reverse();
  const reads = useQueries({ queries: seen.map((p) => ({ ...boughtToken(account, p), enabled: !p.item })) });
  return seen.map((purchase, i) => {
    if (purchase.item) return { purchase, row: mintedRow({ ...purchase, item: purchase.item }) };
    const read = reads[i]?.data ?? null;
    return { purchase, row: read && { ...read, order: null, rental: null } };
  });
}

/**
 * The server's `rows` after the bought ones they don't have, without those that `left` the account: where both have a token,
 * the server's row is the one shown.
 */
export function withBought<Row>(rows: readonly Row[], bought: readonly Row[], tokenOf: (row: Row) => Token, left: Left): { row: Row; bought: boolean }[] {
  const has = new Set(rows.map((row) => tokenKey(tokenOf(row))));
  return [...bought.filter((row) => !has.has(tokenKey(tokenOf(row)))).map((row) => ({ row, bought: true })), ...rows.filter((row) => !left(tokenOf(row))).map((row) => ({ row, bought: false }))];
}
