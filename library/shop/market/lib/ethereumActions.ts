// What an email account may do on Ethereum beside buying, making offers and giving tokens away: one entry per action. An
// entry says which contract of the book its one call goes to, what it refuses, and the call, encoded. The bound sender
// (`sendIntent.ts`) reads the entry and compares the transaction with it byte for byte, so an action that isn't here can't
// be sent, and none can name an address or calldata of its own.
//
// The checks are pure: no reads. Whether an action still makes sense on chain is asked by the page before it confirms.

import { encodeFunctionData, toFunctionSelector, type Hex } from "viem";

import { landCategoryOf, landNetwork } from "../../land/contracts";
import { RENTALS_ABI } from "../../land/rentalsAbi";
import { registrarAbi } from "../../names/name";
import { deployedOffChainMarketplaces, latestOffChainMarketplace, ERC721_ABI, LEGACY_MARKETPLACE_ABI, manaToken, MARKETPLACE_ABI, orderMarketplaces } from "./contracts";
import { ACCEPT_GAS_LIMIT, CANCEL_GAS_LIMIT, RECORD_GAS_LIMIT, type GasLimit, type GasRules } from "./gasLimits";
import { ADDRESS, ASSET_TYPE, HEX, isContractSignature, mismatch, WORD, ZERO_ADDRESS } from "./intentParts";
import { soldCollections } from "./sendable";
import type { EthereumChainId, OnChainTrade } from "./sendIntent";

/** What each action is given. */
export type EthereumActionArgs = {
  /** A listing of the account's own `token`, taken down on the marketplace it was signed for. `trade`: as reviewed. */
  unlist: { marketplace: string; token: { contract: string; tokenId: bigint }; trade: OnChainTrade };
  /**
   * An older listing of the account's own `token`: an order the older marketplace keeps on chain, one for each token. `order`: the
   * id of the one reviewed, which its call doesn't name; its state tells it from a newer one.
   */
  removeOrder: { seller: string; marketplace: string; token: { contract: string; tokenId: bigint }; order: string };
  /**
   * A LAND's or an Estate's rental listings withdrawn: every one the account signed for it at `index`, the asset's index in
   * the Rentals contract. `until`: when its last rental ends or ended, as read with it (0 for none), which tells one taken since.
   * `expiresAt`: when the listing ends by itself, in seconds: after it, nothing is paid to end it.
   */
  withdrawRental: RentedAsset & { index: bigint; expiresAt: bigint };
  /** A LAND or an Estate taken back from the Rentals contract, once its rental, which ended at `until`, is over. */
  takeBack: RentedAsset;
  /** `marketplace` let move every token `owner` has in `collection`, until it is revoked: what a sale there needs first. */
  allowSales: SalesPermission;
  /** The Rentals contract let move every LAND, or every Estate, `owner` has, until it is revoked: what renting one out needs first. */
  allowRentals: RentalsPermission;
  /** The account's `token` given for an offer signed on `marketplace`, for `price`. `trade`: as reviewed, paid to the account. */
  acceptOffer: { marketplace: string; token: { contract: string; tokenId: bigint }; price: bigint; trade: OnChainTrade };
  /**
   * The ENS record of a NAME that `owner` holds, taken over by it: who controls the record decides where the NAME points, and
   * buying the NAME doesn't hand it over.
   */
  takeRecord: { owner: string; token: { contract: string; tokenId: bigint } };
};

export type SalesPermission = { owner: string; collection: string; marketplace: string };
export type RentalsPermission = Omit<SalesPermission, "marketplace">;

/** `lessor`: the account it is rented by, which its call doesn't name. `until` in seconds. */
export type RentedAsset = { lessor: string; contract: string; tokenId: bigint; until: bigint };

export type EthereumActionName = keyof EthereumActionArgs;

/** An action with what it was given, as an intent carries it. */
export type EthereumAction = { [N in EthereumActionName]: { name: N; args: EthereumActionArgs[N] } }[EthereumActionName];

export type EthereumActionEntry<Args> = {
  /** The contracts of the book its call may go to on `chainId`, lowercase. */
  contracts: (chainId: EthereumChainId) => readonly string[];
  /** The one of them that `args` name. The sender refuses any that `contracts` doesn't have. */
  contract: (args: Args) => string;
  /** The selector of its call. */
  selector: Hex;
  /** No action sends ETH. */
  value: 0n;
  /** The most gas the call may take. */
  gasLimit: GasLimit;
  /** Throws `IntentMismatchError` for anything its screen couldn't have shown. */
  check: (args: Args, chainId: EthereumChainId, account: string) => void;
  /** The one call it makes. */
  call: (args: Args) => Hex;
};

const same = (value: unknown, expected: string): boolean => typeof value === "string" && ADDRESS.test(value) && value.toLowerCase() === expected.toLowerCase();

/**
 * Takes a listing down. Only one of the account's own that gives exactly the reviewed token for one MANA price: an offer,
 * which gives MANA, is cancelled by its own venue. One that ran out may still be taken down: it does no harm.
 */
const unlist: EthereumActionEntry<EthereumActionArgs["unlist"]> = {
  contracts: (chainId) => deployedOffChainMarketplaces(chainId).map(({ address }) => address.toLowerCase()),
  contract: ({ marketplace }) => marketplace.toLowerCase(),
  selector: toFunctionSelector(MARKETPLACE_ABI.find((item) => item.type === "function" && item.name === "cancelSignature") as never),
  value: 0n,
  gasLimit: CANCEL_GAS_LIMIT,
  check({ token, trade }, chainId, account) {
    if (!same(trade.signer, account)) mismatch("from");
    if (!HEX.test(trade.signature) || trade.signature.length < 4) mismatch("message");
    const [gives, ...more] = trade.sent;
    if (!gives || more.length > 0 || gives.assetType !== ASSET_TYPE.ERC721 || !same(gives.contractAddress, token.contract) || gives.value !== token.tokenId) mismatch("sent");
    const [takes, ...others] = trade.received;
    if (!takes || others.length > 0 || (takes.assetType !== ASSET_TYPE.ERC20 && takes.assetType !== ASSET_TYPE.USD_PEGGED_MANA) || !same(takes.contractAddress, manaToken(chainId).address)) mismatch("received");
  },
  call: ({ trade }) => encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[trade]] } as never),
};

/** Takes an older listing down. The marketplace takes it from its seller alone, whoever holds the token. */
const removeOrder: EthereumActionEntry<EthereumActionArgs["removeOrder"]> = {
  contracts: orderMarketplaces,
  contract: ({ marketplace }) => marketplace.toLowerCase(),
  selector: toFunctionSelector("cancelOrder(address,uint256)"),
  value: 0n,
  // At most 61,001 as mainnet estimates it, and 99,258 under Amsterdam (`actions.fork.test.ts`).
  gasLimit: { osaka: 150_000n, amsterdam: 150_000n },
  check({ seller, token, order }, _chainId, account) {
    if (!same(seller, account)) mismatch("from");
    if (!ADDRESS.test(token.contract)) mismatch("contract");
    if (token.tokenId < 0n || token.tokenId > MAX_UINT || !WORD.test(order) || BigInt(order) === 0n) mismatch("intent");
  },
  call: ({ token }) => encodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, functionName: "cancelOrder", args: [token.contract as Hex, token.tokenId] }),
};

const selectorOf = (functionName: string): Hex => toFunctionSelector(RENTALS_ABI.find((item) => item.name === functionName) as never);
const rentals = (chainId: EthereumChainId): string => landNetwork(chainId).rentals.toLowerCase();
const MAX_UINT = (1n << 256n) - 1n;

/** Refuses what isn't the account's own LAND or Estate on `chainId`. */
function checkRented({ lessor, contract, tokenId, until }: RentedAsset, chainId: EthereumChainId, account: string): void {
  if (!same(lessor, account)) mismatch("from");
  const { land, estate } = landNetwork(chainId);
  if (!same(contract, land) && !same(contract, estate)) mismatch("venue");
  if (tokenId < 0n || tokenId > MAX_UINT || until < 0n) mismatch("intent");
}

/** The Rentals contract is the only one there is on a chain, so its two calls name it by the asset's chain. */
const onRentals = { contracts: (chainId: EthereumChainId) => [rentals(chainId)], contract: ({ contract }: RentedAsset) => rentalsOf(contract), value: 0n } as const;

/** The Rentals contract of the chain `contract` is LAND or an Estate of; the zero address for anything else, which no book has. */
function rentalsOf(contract: string): string {
  return landCategoryOf(contract)?.network.rentals.toLowerCase() ?? ZERO_ADDRESS;
}

const withdrawRental: EthereumActionEntry<EthereumActionArgs["withdrawRental"]> = {
  ...onRentals,
  selector: selectorOf("bumpAssetIndex"),
  // Estimated at 54,792, and at 141,323 under Amsterdam (`lessor.fork.test.ts`).
  gasLimit: { osaka: 120_000n, amsterdam: 180_000n },
  check(args, chainId, account) {
    checkRented(args, chainId, account);
    if (args.index < 0n || args.expiresAt <= 0n) mismatch("intent");
  },
  call: ({ contract, tokenId }) => encodeFunctionData({ abi: RENTALS_ABI, functionName: "bumpAssetIndex", args: [contract as Hex, tokenId] }),
};

/** Nobody but its lessor can take it back, and only once its rental ended: the page asks the chain, and the contract holds it. */
const takeBack: EthereumActionEntry<EthereumActionArgs["takeBack"]> = {
  ...onRentals,
  selector: selectorOf("claim"),
  // Estimated there at 189,620 for an Estate, and under Amsterdam at 445,768 for a parcel and 564,003 for an Estate.
  gasLimit: { osaka: 300_000n, amsterdam: 710_000n },
  check(args, chainId, account) {
    checkRented(args, chainId, account);
    if (args.until === 0n) mismatch("intent");
  },
  call: ({ contract, tokenId }) => encodeFunctionData({ abi: RENTALS_ABI, functionName: "claim", args: [[contract as Hex], [tokenId]] }),
};

const marketplaces = (chainId: EthereumChainId): readonly string[] => deployedOffChainMarketplaces(chainId).map(({ address }) => address.toLowerCase());

/** It goes to the collection, so the marketplace it lets in is held to the book here. */
const allowSales: EthereumActionEntry<EthereumActionArgs["allowSales"]> = {
  contracts: soldCollections,
  contract: ({ collection }) => collection.toLowerCase(),
  selector: toFunctionSelector("setApprovalForAll(address,bool)"),
  value: 0n,
  // At most 63,247 over the 43 collections there, and 147,343 under Amsterdam: LAND's.
  gasLimit: { osaka: 120_000n, amsterdam: 185_000n },
  check({ owner, marketplace }, chainId, account) {
    if (!same(owner, account)) mismatch("from");
    // Only the newest: the older ones are paused, and no offer on them reaches this.
    if (!same(marketplace, latestOffChainMarketplace(chainId).address)) mismatch("approve");
  },
  call: ({ marketplace }) => encodeFunctionData({ abi: ERC721_ABI, functionName: "setApprovalForAll", args: [marketplace as Hex, true] }),
};

/**
 * Exactly the reviewed token for exactly the reviewed MANA, paid to the account. Who signed the
 * offer and its dates aren't read here: the page recovers its signer, and the store holds its dates against the block.
 */
const acceptOffer: EthereumActionEntry<EthereumActionArgs["acceptOffer"]> = {
  contracts: marketplaces,
  contract: ({ marketplace }) => marketplace.toLowerCase(),
  selector: toFunctionSelector(MARKETPLACE_ABI.find((item) => item.type === "function" && item.name === "accept") as never),
  value: 0n,
  // Room for the largest Estates, whose parcels the marketplace checks one by one (`accept.fork.test.ts`).
  gasLimit: ACCEPT_GAS_LIMIT,
  check({ token, price, trade }, chainId, account) {
    if (!ADDRESS.test(trade.signer) || same(trade.signer, account)) mismatch("from");
    if (!isContractSignature(trade.signature)) mismatch("message");
    if (trade.checks.externalChecks.length > 0) mismatch("externalChecks");
    if (BigInt(trade.checks.allowedRoot) !== 0n || trade.checks.allowedProof.length > 0) mismatch("allowedRoot");
    if (trade.checks.uses !== 1n) mismatch("uses");
    if (!soldCollections(chainId).includes(token.contract.toLowerCase())) mismatch("contract");
    const [pays, ...more] = trade.sent;
    if (!pays || more.length > 0 || pays.assetType !== ASSET_TYPE.ERC20 || !same(pays.contractAddress, manaToken(chainId).address) || pays.value <= 0n || pays.value !== price || !same(pays.beneficiary, account)) mismatch("sent");
    const [takes, ...others] = trade.received;
    if (!takes || others.length > 0 || takes.assetType !== ASSET_TYPE.ERC721 || !same(takes.contractAddress, token.contract) || takes.value !== token.tokenId) mismatch("received");
    // With nobody named, the marketplace gives it to who signed.
    if (!same(takes.beneficiary, trade.signer) && !same(takes.beneficiary, ZERO_ADDRESS)) mismatch("received");
  },
  call: ({ trade }) => encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[trade]] } as never),
};

/** It names no operator: the Rentals contract is the only one there is on its LAND's chain. */
const allowRentals: EthereumActionEntry<EthereumActionArgs["allowRentals"]> = {
  contracts(chainId) {
    const { land, estate } = landNetwork(chainId);
    return [land.toLowerCase(), estate.toLowerCase()];
  },
  contract: ({ collection }) => collection.toLowerCase(),
  selector: allowSales.selector,
  value: 0n,
  gasLimit: allowSales.gasLimit,
  check({ owner }, _chainId, account) {
    if (!same(owner, account)) mismatch("from");
  },
  call: ({ collection }) => encodeFunctionData({ abi: ERC721_ABI, functionName: "setApprovalForAll", args: [rentalsOf(collection) as Hex, true] }),
};

/** The NAMEs' own contract gives a NAME's record to whoever its owner names: here, only to that owner. */
const takeRecord: EthereumActionEntry<EthereumActionArgs["takeRecord"]> = {
  contracts: (chainId) => [landNetwork(chainId).nameRegistrar.toLowerCase()],
  contract: ({ token }) => token.contract.toLowerCase(),
  selector: toFunctionSelector("reclaim(uint256,address)"),
  value: 0n,
  // A purchase confirms this for it, as the call can't be estimated before the NAME is the account's.
  gasLimit: RECORD_GAS_LIMIT,
  check({ owner, token }, _chainId, account) {
    if (!same(owner, account)) mismatch("from");
    if (token.tokenId < 0n || token.tokenId > MAX_UINT) mismatch("intent");
  },
  call: ({ owner, token }) => encodeFunctionData({ abi: registrarAbi, functionName: "reclaim", args: [token.tokenId, owner as Hex] }),
};

/** Every action, by name. */
export const ETHEREUM_ACTIONS: { readonly [N in EthereumActionName]: EthereumActionEntry<EthereumActionArgs[N]> } = Object.freeze({ unlist, removeOrder, withdrawRental, takeBack, allowSales, allowRentals, acceptOffer, takeRecord });

function entryOf(action: EthereumAction): EthereumActionEntry<EthereumActionArgs[EthereumActionName]> {
  if (!Object.hasOwn(ETHEREUM_ACTIONS, action.name)) mismatch("venue");
  // The name picks both the entry and its args; the union of entries can't say so.
  return ETHEREUM_ACTIONS[action.name] as EthereumActionEntry<EthereumActionArgs[EthereumActionName]>;
}

/** The contract `action` names, lowercase. Only `actionCall` says whether it may go there. */
export const actionContract = (action: EthereumAction): string => entryOf(action).contract(action.args);

/** The most gas `action` may take. */
export const actionGasLimit = (action: EthereumAction, rules: GasRules): bigint => entryOf(action).gasLimit[rules];

/**
 * The one transaction `action` may send: its contract, its calldata and its value. Throws `IntentMismatchError` for an
 * action that isn't in the table, one its entry refuses, or one for a contract the book doesn't have on `chainId`.
 */
export function actionCall(action: EthereumAction, chainId: EthereumChainId, account: string): { to: string; data: Hex; value: 0n } {
  const entry = entryOf(action);
  const to = entry.contract(action.args);
  if (!entry.contracts(chainId).includes(to)) mismatch("venue");
  entry.check(action.args, chainId, account);
  const data = entry.call(action.args);
  if (data.slice(0, 10) !== entry.selector) mismatch("call");
  return { to, data, value: entry.value };
}
