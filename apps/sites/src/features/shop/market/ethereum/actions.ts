// What the store needs of each action an email account may send on Ethereum (`ethereumActions.ts` has what the guard
// checks): how its records are told apart, what the chain says of it, and how it ends. One entry per action.
import type { ShopEthereumRefusal, ShopEthereumStep } from "@dcl/one-ui";
import { keccak256 } from "viem";

import type { EthereumAction, EthereumActionArgs, EthereumActionName, RentedAsset, SalesPermission } from "@shop/market/lib/ethereumActions";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { landCategoryOf } from "@shop/land/contracts";
import { marketplaceForTrade, orderMarketplaces } from "@shop/market/lib/contracts";
import { onChainTrade, type Trade } from "../lib/trades";
import type { ReceiptLog } from "../lib/tx";
import { removedOrder } from "../purchase/ownListing";
import type { VenueState } from "./venue";

/** What an action may read, all at one block. */
export type ActionReads = {
  /** Whether a trade the account signed can still be taken: `ended` with `accepted` once its uses are spent, `over` once nobody can. */
  signed(marketplace: string, trade: OnChainTrade): Promise<VenueState>;
  /** What the Rentals contract says of a LAND: who rents it out, null for nobody, until when, and the index `lessor` signs its listings at. */
  rented(asset: RentedAsset): Promise<{ lessor: string | null; until: bigint; index: bigint; time: bigint }>;
  /** Whether a marketplace, or the Rentals contract, may move every token an account has in a collection. */
  allowed(permission: SalesPermission): Promise<boolean>;
  offer(args: EthereumActionArgs["acceptOffer"]): Promise<OfferReads>;
  /** The order the older marketplace holds for a token, zeros for none, and who holds the token. */
  order(args: EthereumActionArgs["removeOrder"]): Promise<{ id: string; seller: string; expiresAt: bigint; owner: string; time: bigint }>;
  /** Who holds a NAME, and who controls its ENS record. */
  record(token: { contract: string; tokenId: bigint }): Promise<{ owner: string; controller: string }>;
};

/** What an offer's acceptance needs beside the trade itself. `open`: its marketplace takes trades; `parcels`: an Estate holds what the offer was made for. */
export type OfferReads = { open: boolean; owner: string; allowed: boolean; paid: boolean; parcels: boolean; time: bigint };

/** How an action ends once nothing is left to send. */
export type ActionDone = "unlisted" | "taken-back" | "allowed" | "sold" | "record-taken";

type ActionEntry<Args> = {
  /** What tells one from another of its name, lowercase and without a colon at either end: two alike are the same send. */
  key(args: Args): string;
  /** As `venueState`. */
  state(args: Args, reads: ActionReads): Promise<VenueState>;
  /** The causes its state can prove. */
  causes: readonly ShopEthereumRefusal[];
  /** Its step on the screens. */
  step: ShopEthereumStep;
  done: ActionDone;
  /** It takes no MANA, so no purchase changes it: it waits for none, and none waits for it. One that takes a token out still waits for another send of it (`nonceFor`). */
  waitsForNobody: boolean;
  /** The same one can be needed again after it went through, so a settled record of it says nothing: the chain does. */
  again?: true;
  /** It sells, or rents out: the email trading switch must be on too. */
  trades?: true;
};

const ACTIONS: { readonly [N in EthereumActionName]: ActionEntry<EthereumActionArgs[N]> } = {
  unlist: {
    key: ({ marketplace, trade }) => `${marketplace.toLowerCase()}:${keccak256(trade.signature)}`,
    async state({ marketplace, trade }, reads) {
      const state = await reads.signed(marketplace, trade);
      return state.kind === "ended" && state.cause === "accepted" ? { kind: "ended", cause: "bought" } : state;
    },
    causes: ["bought"],
    step: "unlist",
    done: "unlisted",
    waitsForNobody: true,
  },
  removeOrder: {
    key: ({ token, order }) => `${assetKey(token)}:${order.toLowerCase()}`,
    async state(args, reads) {
      const now = await reads.order(args);
      // One order for each token: with another in its place, or none, this one can't be bought any more. Gone with the token, it may
      // have been sold, so it isn't called removed.
      if (now.id.toLowerCase() !== args.order.toLowerCase()) return isSame(now.owner, args.seller) ? { kind: "over" } : { kind: "ended", cause: "moved" };
      if (!isSame(now.seller, args.seller)) return { kind: "unknown" };
      return now.expiresAt <= now.time ? { kind: "ended", cause: "listing-ended" } : { kind: "live" };
    },
    causes: ["moved", "listing-ended"],
    step: "unlist",
    done: "unlisted",
    waitsForNobody: true,
  },
  withdrawRental: {
    // The index makes a later listing's withdrawal another one.
    key: ({ index, expiresAt: _, ...asset }) => `${assetKey(asset)}:${index}`,
    async state(args, reads) {
      const now = await reads.rented(args);
      if (now.index < args.index) return { kind: "unknown" };
      // It ends by itself: the contract still takes it in its last second.
      if (now.index === args.index) return now.time > args.expiresAt ? { kind: "ended", cause: "listing-ended" } : { kind: "live" };
      // Taking a listing moves the index too: a rental that ends later than the one the page read is that.
      return isOwn(now.lessor, args) && now.until > args.until ? { kind: "ended", cause: "rented" } : { kind: "over" };
    },
    causes: ["rented", "listing-ended"],
    step: "unlist",
    done: "unlisted",
    waitsForNobody: true,
  },
  takeBack: {
    // Its end makes a later rental's another one.
    key: (asset) => `${assetKey(asset)}:${asset.until}`,
    async state(args, reads) {
      const now = await reads.rented(args);
      if (!isOwn(now.lessor, args)) return { kind: "over" };
      // Its open listing can be taken again without it leaving the contract.
      if (now.until > args.until) return { kind: "ended", cause: "rented" };
      return now.until === args.until && now.until < now.time ? { kind: "live" } : { kind: "unknown" };
    },
    causes: ["rented"],
    step: "take-back",
    done: "taken-back",
    waitsForNobody: true,
  },
  allowSales: {
    key: ({ collection, marketplace }) => `${collection.toLowerCase()}:${marketplace.toLowerCase()}`,
    state: async (args, reads) => ((await reads.allowed(args)) ? { kind: "over" } : { kind: "live" }),
    causes: [],
    step: "allow",
    done: "allowed",
    waitsForNobody: true,
    // Revoked since, it is given again.
    again: true,
    trades: true,
  },
  allowRentals: {
    key: ({ collection }) => collection.toLowerCase(),
    state: async (args, reads) => ((await reads.allowed({ ...args, marketplace: landCategoryOf(args.collection)!.network.rentals })) ? { kind: "over" } : { kind: "live" }),
    causes: [],
    step: "allow-rentals",
    done: "allowed",
    waitsForNobody: true,
    again: true,
    trades: true,
  },
  acceptOffer: {
    // With its token, so that another send of it is found (`leavingToken`).
    key: ({ marketplace, token, trade }) => `${marketplace.toLowerCase()}:${assetKey(token)}:${keccak256(trade.signature)}`,
    // Never `over`: that the offer was taken doesn't say this account took it. Its own receipt does.
    async state(args, reads) {
      const [signed, now] = await Promise.all([reads.signed(args.marketplace, args.trade), reads.offer(args)]);
      if (signed.kind === "unknown") return signed;
      if (signed.kind !== "live") return { kind: "ended", cause: "offer-ended" };
      if (now.owner !== args.trade.sent[0]!.beneficiary.toLowerCase()) return { kind: "ended", cause: "moved" };
      // A paused marketplace says nothing of the offer itself.
      if (!now.open) return { kind: "ended", cause: null };
      if (!now.parcels) return { kind: "ended", cause: "offer-ended" };
      if (!now.paid) return { kind: "ended", cause: "bidder-short" };
      if (args.trade.checks.effective > now.time) return { kind: "unknown" };
      return now.allowed ? { kind: "live" } : { kind: "unknown", needs: "permission" };
    },
    causes: ["offer-ended", "moved", "bidder-short"],
    step: "accept",
    done: "sold",
    waitsForNobody: true,
    trades: true,
  },
  takeRecord: {
    key: ({ token }) => assetKey(token),
    async state({ owner, token }, reads) {
      const now = await reads.record(token);
      if (!isSame(now.owner, owner)) return { kind: "ended", cause: "moved" };
      return isSame(now.controller, owner) ? { kind: "over" } : { kind: "live" };
    },
    causes: ["moved"],
    step: "take-record",
    done: "record-taken",
    waitsForNobody: true,
    // Handed over since, it is taken again.
    again: true,
  },
};

/** One token, as an action's record names it. */
const assetKey = ({ contract, tokenId }: { contract: string; tokenId: bigint }): string => `${contract.toLowerCase()}:${tokenId}`;
const isSame = (a: string | null, b: string): boolean => a?.toLowerCase() === b.toLowerCase();
const isOwn = (lessor: string | null, args: RentedAsset): boolean => isSame(lessor, args.lessor);

const entryOf = (action: EthereumAction): ActionEntry<EthereumActionArgs[EthereumActionName]> => ACTIONS[action.name] as ActionEntry<EthereumActionArgs[EthereumActionName]>;

/** An action's key, after its chain (`venue.ts`). */
export const actionKey = (action: EthereumAction): string => `action:${action.name}:${entryOf(action).key(action.args)}`;

export const actionState = (action: EthereumAction, reads: ActionReads): Promise<VenueState> => entryOf(action).state(action.args, reads);

export const actionProves = (action: EthereumAction, cause: ShopEthereumRefusal): boolean => entryOf(action).causes.includes(cause);

export const actionStep = (action: EthereumAction): ShopEthereumStep => entryOf(action).step;

export const actionDone = (action: EthereumAction): ActionDone => entryOf(action).done;

export const actionAgain = (action: EthereumAction): boolean => entryOf(action).again === true;

export const actionTrades = (action: EthereumAction): boolean => entryOf(action).trades === true;

/** Whether `key` is of an action that waits for nobody. */
export function isActionAlone(key: string): boolean {
  const name = /^\d+:action:([A-Za-z]+):/.exec(key)?.[1];
  return name !== undefined && Object.hasOwn(ACTIONS, name) && ACTIONS[name as EthereumActionName].waitsForNobody;
}

/** The token and the order that an older listing's removal is for, from its key; null for any other key. */
function orderOf(key: string): { chainId: number; contractAddress: string; tokenId: string; order: string } | null {
  const found = /^(\d+):action:removeOrder:(0x[0-9a-f]{40}):(\d+):(0x[0-9a-f]{64})$/.exec(key);
  return found && { chainId: Number(found[1]), contractAddress: found[2]!, tokenId: found[3]!, order: found[4]! };
}

/** The order of `account`'s that the logs of `key`'s receipt say came down; null when they name none, or `key` removes no order. */
export function orderTakenDown(key: string, account: string, logs: readonly ReceiptLog[]): string | null {
  const of = orderOf(key);
  if (!of) return null;
  for (const book of orderMarketplaces(of.chainId)) {
    const removed = removedOrder(logs, book, account, of);
    if (removed) return removed;
  }
  return null;
}

/** Whether a mined removal took down the order it was for (`own`) or another one of the token; null for any other send. `unsaid`: its receipt named none. */
export function removalOf({ purchase, removed }: { purchase: string; removed?: string }): "own" | "another" | "unsaid" | null {
  const of = orderOf(purchase);
  return of && (removed === undefined ? "unsaid" : removed === of.order ? "own" : "another");
}

/** Taking down `trade`, a listing `account` signed for `token`; null when it is on no marketplace of the book, or its amounts are no numbers. */
export function listingRemoval(trade: Trade, token: { contractAddress: string; tokenId: string }, account: string): EthereumAction | null {
  try {
    const market = marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId });
    if (!market) return null;
    const signed = onChainTrade(trade, account) as unknown as OnChainTrade;
    return { name: "unlist", args: { marketplace: market.address.toLowerCase(), token: { contract: token.contractAddress.toLowerCase(), tokenId: BigInt(token.tokenId) }, trade: signed } };
  } catch {
    return null;
  }
}

/** Taking down `account`'s older listing of `token`: the order `order` of `marketplace`, as it was read. */
export function orderRemoval({ marketplace, order }: { marketplace: string; order: string }, token: { contractAddress: string; tokenId: string }, account: string): EthereumAction {
  return { name: "removeOrder", args: { seller: account.toLowerCase(), marketplace: marketplace.toLowerCase(), token: { contract: token.contractAddress.toLowerCase(), tokenId: BigInt(token.tokenId) }, order: order.toLowerCase() } };
}
