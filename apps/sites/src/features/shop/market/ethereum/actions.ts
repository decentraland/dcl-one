// What the store needs of each action an email account may send on Ethereum (`ethereumActions.ts` has what the guard
// checks): how its records are told apart, what the chain says of it, and how it ends. One entry per action.
import type { ShopEthereumRefusal, ShopEthereumStep } from "@dcl/one-ui";
import { keccak256 } from "viem";

import type { EthereumAction, EthereumActionArgs, EthereumActionName, SalesPermission } from "@shop/market/lib/ethereumActions";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { marketplaceForTrade } from "@shop/market/lib/contracts";
import { onChainTrade, type Trade } from "../lib/trades";
import type { SendRecord } from "./records";
import type { VenueState } from "./venue";

/** What an action may read, all at one block. */
export type ActionReads = {
  /** Whether a trade the account signed can still be taken: `ended` with `accepted` once its uses are spent, `over` once nobody can. */
  signed(marketplace: string, trade: OnChainTrade): Promise<VenueState>;
  /** Whether a marketplace may move every token an account has in a collection. */
  allowed(permission: SalesPermission): Promise<boolean>;
  offer(args: EthereumActionArgs["acceptOffer"]): Promise<OfferReads>;
};

/** What an offer's acceptance needs beside the trade itself. `open`: its marketplace takes trades; `parcels`: an Estate holds what the offer was made for. */
export type OfferReads = { open: boolean; owner: string; allowed: boolean; paid: boolean; parcels: boolean; time: bigint };

/** How an action ends once nothing is left to send. */
export type ActionDone = "unlisted" | "allowed" | "sold";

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
  /** It takes no MANA and nothing the account sent before changes it: it waits for nothing, and nothing waits for it. */
  waitsForNobody: boolean;
  /** The same one can be needed again after it went through, so a settled record of it says nothing: the chain does. */
  again?: true;
  /** It sells: the email trading switch must be on too. */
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
  acceptOffer: {
    // With its token, so that another offer's on the same one is found (`acceptancesOf`).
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
};

/** One token, as an action's record names it. */
const assetKey = ({ contract, tokenId }: { contract: string; tokenId: bigint }): string => `${contract.toLowerCase()}:${tokenId}`;

const entryOf = (action: EthereumAction): ActionEntry<EthereumActionArgs[EthereumActionName]> => ACTIONS[action.name] as ActionEntry<EthereumActionArgs[EthereumActionName]>;

/** An action's key, after its chain (`venue.ts`). */
export const actionKey = (action: EthereumAction): string => `action:${action.name}:${entryOf(action).key(action.args)}`;

export const actionState = (action: EthereumAction, reads: ActionReads): Promise<VenueState> => entryOf(action).state(action.args, reads);

export const actionProves = (action: EthereumAction, cause: ShopEthereumRefusal): boolean => entryOf(action).causes.includes(cause);

export const actionStep = (action: EthereumAction): ShopEthereumStep => entryOf(action).step;

export const actionDone = (action: EthereumAction): ActionDone => entryOf(action).done;

export const actionAgain = (action: EthereumAction): boolean => entryOf(action).again === true;

export const actionTrades = (action: EthereumAction): boolean => entryOf(action).trades === true;

/** The records of the acceptances of any offer on a token. */
export const acceptancesOf = (records: readonly SendRecord[], chainId: number, token: { contract: string; tokenId: bigint }): SendRecord[] =>
  records.filter(({ purchase }) => purchase.startsWith(`${chainId}:action:acceptOffer:`) && purchase.includes(`:${assetKey(token)}:`));

/** Whether `key` is of an action that waits for nobody. */
export function isActionAlone(key: string): boolean {
  const name = /^\d+:action:([A-Za-z]+):/.exec(key)?.[1];
  return name !== undefined && Object.hasOwn(ACTIONS, name) && ACTIONS[name as EthereumActionName].waitsForNobody;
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
