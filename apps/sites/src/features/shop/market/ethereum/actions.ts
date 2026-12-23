// What the store needs of each action an email account may send on Ethereum (`ethereumActions.ts` has what the guard
// checks): how its records are told apart, what the chain says of it, and how it ends. One entry per action.
import type { ShopEthereumRefusal, ShopEthereumStep } from "@dcl/one-ui";
import { keccak256 } from "viem";

import type { EthereumAction, EthereumActionArgs, EthereumActionName } from "@shop/market/lib/ethereumActions";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { marketplaceForTrade } from "@shop/market/lib/contracts";
import { onChainTrade, type Trade } from "../lib/trades";
import type { VenueState } from "./venue";

/** What an action may read, all at one block. */
export type ActionReads = {
  /** Whether a trade the account signed can still be taken: `ended` with `accepted` once its uses are spent, `over` once nobody can. */
  signed(marketplace: string, trade: OnChainTrade): Promise<VenueState>;
};

/** How an action ends once nothing is left to send. */
export type ActionDone = "unlisted";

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
};

const ACTIONS: { readonly [N in EthereumActionName]: ActionEntry<EthereumActionArgs[N]> } = {
  removeListing: {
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
};

const entryOf = (action: EthereumAction): ActionEntry<EthereumActionArgs[EthereumActionName]> => ACTIONS[action.name];

/** An action's key, after its chain (`venue.ts`). */
export const actionKey = (action: EthereumAction): string => `action:${action.name}:${entryOf(action).key(action.args)}`;

export const actionState = (action: EthereumAction, reads: ActionReads): Promise<VenueState> => entryOf(action).state(action.args, reads);

export const actionProves = (action: EthereumAction, cause: ShopEthereumRefusal): boolean => entryOf(action).causes.includes(cause);

export const actionStep = (action: EthereumAction): ShopEthereumStep => entryOf(action).step;

export const actionDone = (action: EthereumAction): ActionDone => entryOf(action).done;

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
    return { name: "removeListing", args: { marketplace: market.address.toLowerCase(), token: { contract: token.contractAddress.toLowerCase(), tokenId: BigInt(token.tokenId) }, trade: signed } };
  } catch {
    return null;
  }
}
