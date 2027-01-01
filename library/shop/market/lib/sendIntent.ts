// What an email account confirmed when it buys on Ethereum from its own address, for the in-app wallet that asks it
// nothing to send that and nothing else (`intentProvider.ts`'s bound sender). The account pays the price in Ethereum
// MANA and the network fee in its own ETH: MANA's `approve` of the venue when the allowance is short, then the purchase
// itself. Ethereum's MANA refuses to change an allowance that isn't zero to another that isn't, so an allowance that is
// set but short is first reset to zero (`approve(spender, 0)`), in its own transaction before the approve.
//
// The venues, each at the chain's book address:
//  - a legacy on-chain order (an L1 resale, a LAND parcel, an Estate): the legacy marketplace's `executeOrder`, or
//    `safeExecuteOrder` with the fingerprint read for an Estate;
//  - a signed trade: one of Decentraland's Ethereum marketplaces' `accept([trade])`;
//  - a NAME: the controller's `register(name, account)` at its fixed price.
//
// Two more things are sent the same way, for the account's own offers (bids it signs, `signingIntent.ts`):
//  - the approval they share: MANA's `approve` of the newest marketplace for every open offer and the new one, and
//    nothing after it, so no call to the marketplace is ever one of its steps;
//  - a cancel: `cancelSignature([trade])` on the marketplace the offer was signed for, with one trade of this account's
//    that gives MANA. It takes no MANA and no approve.
//
// And one that rents a LAND or an Estate for some days: the Rentals contract's `acceptListing` with a lessor's signed listing,
// after MANA's approve of exactly the days' price. The listing's expiry is held against the chain's clock, as a trade's dates are.
//
// And one that gives a token away, for good: a transfer, the token's own `safeTransferFrom(account, to, tokenId)` with no
// data. The plain `transferFrom` is never sent: it also goes to a contract that can't hold the token, where it is lost. It
// takes no MANA and no approve. A NAME has an ENS record, which a transfer leaves with the sender, so the registrar hands it
// over first (`reclaim(tokenId, to)`), unless the recipient already controls it.
//
// Anything else an account does there is an `action`, from the closed table of `ethereumActions.ts`: one call to a contract of
// the book, with no MANA and no approve.
//
// What is checked does not rest on the intent alone. The allowance is the venue's own amount (the order's price, the
// trade's MANA leg or the cap shown for a USD-pegged one, the NAME's price; for offers, the sum the screen showed, which
// nothing here can work out, bounded), and a trade must have the shape a resale
// has whatever its signature says: exactly the reviewed NFT for exactly one MANA payment, signed by someone else, on a
// book marketplace, started and not expired. Every transaction is then compared, byte for byte, with the one call its step
// may make. The checks are pure: no reads. A trade's dates are held against the chain's clock as the review read it
// (`clock`); this device's comes in as a parameter, only to count the time since.

import { encodeFunctionData, type Hex } from "viem";

import { isBurnAddress } from "../../model/address";
import { CHAIN } from "../../model/chain";
import { createShopContracts } from "../../checkout/chain/contracts";
import { LAND_NETWORKS, landNetwork } from "../../land/contracts";
import { controllerAbi } from "../../names/mana";
import { NAME_PRICE_WEI, registrarAbi, validateName } from "../../names/name";
import { actionCall, actionContract, actionGasLimit, type EthereumAction } from "./ethereumActions";
import { RENTALS_ABI } from "../../land/rentalsAbi";
import { COLLECTION_DISCOUNT_COUPON, COUPON_MANAGERS, deployedOffChainMarketplaces, ERC20_ABI, ERC721_ABI, LEGACY_BID, latestOffChainMarketplace, LEGACY_MARKETPLACE, LEGACY_MARKETPLACE_ABI, MANA_TOKEN, manaToken, MARKETPLACE_ABI } from "./contracts";
import { APPROVE_GAS_LIMIT, buyGasLimit, CANCEL_GAS_LIMIT, estateIn, nameGasLimit, RECORD_GAS_LIMIT, rentGasLimit, rentParcelsLimit, TRANSACTION_GAS_LIMIT, TRANSFER_GAS_LIMIT, type GasRules } from "./gasLimits";
import { ADDRESS, ASSET_TYPE, HEX, lower, mismatch, WORD, ZERO_ADDRESS } from "./intentParts";
import { isSendable } from "./sendable";

/** The chains an email account sends on: Ethereum, and Sepolia on a test build. */
export type EthereumChainId = typeof CHAIN.ETHEREUM | typeof CHAIN.SEPOLIA;

/** The most tip a send may offer, per gas: a bound on the account's ETH, not on who can take it. */
export const MAX_PRIORITY_FEE_PER_GAS = 3_000_000_000n;

/**
 * The most tip a transfer may offer, per gas, a rent, or an offer's acceptance: one that takes the place of a lost send of the same
 * token has to offer an eighth more than it did (`feeFloor` in the sender), and more than one may be lost.
 */
export const MAX_TRANSFER_PRIORITY_FEE_PER_GAS = 2n * MAX_PRIORITY_FEE_PER_GAS;

/** The most tip a send of `venue` may offer, per gas. */
export const maxPriorityFee = (venue: EthereumVenue): bigint =>
  venue.kind === "transfer" || venue.kind === "rent" || (venue.kind === "action" && venue.action.name === "acceptOffer") ? MAX_TRANSFER_PRIORITY_FEE_PER_GAS : MAX_PRIORITY_FEE_PER_GAS;

/** The most MANA offers may be approved for in all: one billion. No set of offers comes near it. */
export const OFFERS_CEILING = 10n ** 27n;

/** One asset of a trade as `accept` takes it. */
export type OnChainTradeAsset = { assetType: bigint; contractAddress: Hex; value: bigint; beneficiary: Hex; extra: Hex };

/** A trade as `accept` takes it, with the buyer as the beneficiary of what it sends. */
export type OnChainTrade = {
  signer: Hex;
  signature: Hex;
  checks: {
    uses: bigint;
    expiration: bigint;
    effective: bigint;
    salt: Hex;
    contractSignatureIndex: bigint;
    signerSignatureIndex: bigint;
    allowedRoot: Hex;
    allowedProof: readonly Hex[];
    externalChecks: readonly { contractAddress: Hex; selector: Hex; value: Hex; required: boolean }[];
  };
  sent: readonly OnChainTradeAsset[];
  received: readonly OnChainTradeAsset[];
};

export type EthereumVenue =
  /** A legacy order. `fingerprint`: an Estate's, read when the account confirmed; null for anything else. */
  /** `order`: the one the review found on the marketplace, which every step has to find there still; the page's `id` alone before it. */
  | { kind: "legacy"; marketplace: string; nft: string; tokenId: bigint; price: bigint; fingerprint: Hex | null; order?: { id: Hex; seller?: string } }
  /** A signed trade. `manaCap`: its MANA leg, or for a USD-pegged one the most MANA the review showed it may take. */
  | { kind: "trade"; marketplace: string; nft: { contract: string; tokenId: bigint }; trade: OnChainTrade; manaCap: bigint }
  | { kind: "name"; controller: string; name: string }
  /**
   * The approval offers need. `open`: what the account's other open offers take; `price`: the new one, 0n for none.
   * `token`: what the new one is for, which no call of the approval names; none when it only covers the open ones.
   */
  | { kind: "offer"; marketplace: string; open: bigint; price: bigint; token?: { contract: string; tokenId: bigint } }
  /** An offer of the account's, cancelled on the marketplace it was signed for. */
  | { kind: "cancel"; marketplace: string; trade: OnChainTrade }
  /**
   * A token of the account's, given to `to`. `fingerprint`: an Estate's, as its screen showed it; null for anything else.
   * `record`: a NAME's ENS record goes to `to` first, in a step of its own; false for anything else, and for a NAME whose
   * record is theirs already.
   */
  | { kind: "transfer"; contract: string; tokenId: bigint; to: string; fingerprint: Hex | null; record: boolean }
  /**
   * What `ethereumActions.ts` lists, by name, with what its review showed. `token`: what a permission is given for, which its
   * call doesn't name; none for an action whose call says what it moves.
   */
  | { kind: "action"; action: EthereumAction; token?: { contract: string; tokenId: bigint } }
  /**
   * A LAND or an Estate rented from a lessor's signed `listing`, for `days` of its period `index`, with `operator` allowed to
   * deploy to it meanwhile. `price`: the MANA the review showed, which is the period's price per day times `days`.
   * `fingerprint` and `parcels`: an Estate's, as read at the review's block; the zero word and 0 for LAND.
   */
  | { kind: "rent"; rentals: string; listing: OnChainListing; operator: string; index: bigint; days: bigint; price: bigint; fingerprint: Hex; parcels: bigint };

/** A rental listing as `acceptListing` takes it. `expiration` in seconds. */
export type OnChainListing = {
  signer: Hex;
  contractAddress: Hex;
  tokenId: bigint;
  expiration: bigint;
  indexes: readonly [bigint, bigint, bigint];
  pricePerDay: readonly bigint[];
  maxDays: readonly bigint[];
  minDays: readonly bigint[];
  target: Hex;
  signature: Hex;
};

/** What a rent's MANA is: its period's price per day times the days; null for one that is no period of the listing. */
export function rentAmount({ listing, index, days }: Pick<Extract<EthereumVenue, { kind: "rent" }>, "listing" | "index" | "days">): bigint | null {
  const perDay = index >= 0n && index < BigInt(listing.pricePerDay.length) ? listing.pricePerDay[Number(index)] : undefined;
  return perDay === undefined ? null : perDay * days;
}

/** Whether `venue` hands a NAME's ENS record over before the NAME. */
export const handsRecord = (venue: EthereumVenue): venue is Extract<EthereumVenue, { kind: "transfer" }> => venue.kind === "transfer" && venue.record;

/** Whether `venue` ends in a call of its own (the step `buy`): all but the approval alone. */
export const hasCall = (venue: EthereumVenue): boolean => venue.kind !== "offer";

/**
 * The most gas each step of `venue` may carry on a chain that runs `rules` (`approve`: the reset's too, and a NAME's record's).
 * `parcels`: how many the Estate it buys or rents has (`estateIn`), as read from the chain; null for anything else.
 */
export function gasLimitsOf(venue: EthereumVenue, rules: GasRules, parcels: bigint | null): { approve: bigint; buy: bigint } {
  const approve = (handsRecord(venue) ? RECORD_GAS_LIMIT : APPROVE_GAS_LIMIT)[rules];
  switch (venue.kind) {
    case "legacy":
    case "trade":
      return { approve, buy: buyGasLimit(venue.kind, parcels, rules) };
    case "name":
      return { approve, buy: nameGasLimit(rules) };
    case "offer":
      return { approve, buy: 0n };
    case "cancel":
      return { approve, buy: CANCEL_GAS_LIMIT[rules] };
    case "transfer":
      return { approve, buy: TRANSFER_GAS_LIMIT[rules] };
    case "action":
      return { approve, buy: actionGasLimit(venue.action, rules) };
    case "rent":
      // None at all for more parcels than one transaction can check.
      return { approve, buy: (parcels ?? 0n) > rentParcelsLimit(rules) ? 0n : rentGasLimit(parcels ?? 0n, rules) };
  }
}

/**
 * The most gas `venue` could carry whatever its chain runs and however many parcels an Estate it buys has: what can be told
 * without a read. The sender reads both, and holds each step to `gasLimitsOf`.
 */
const mostGasOf = (venue: EthereumVenue, chainId: EthereumChainId): { approve: bigint; buy: bigint } => {
  if (venue.kind !== "rent") return gasLimitsOf(venue, "amsterdam", estateIn(venue, chainId) === null ? null : TRANSACTION_GAS_LIMIT);
  const buy = rentGasLimit(venue.parcels, "amsterdam");
  return { approve: APPROVE_GAS_LIMIT.amsterdam, buy: buy < TRANSACTION_GAS_LIMIT ? buy : TRANSACTION_GAS_LIMIT };
};

export type EthereumPurchaseIntent = {
  kind: "ethereumPurchase";
  /** The account that sends, lowercase. */
  account: string;
  chainId: EthereumChainId;
  venue: EthereumVenue;
  /**
   * MANA's approve of the venue, when the allowance was short; null when it already covered the price. `reset`: the
   * allowance was set but short, so it is first reset to zero.
   */
  approve: { token: string; spender: string; amount: bigint; reset: boolean } | null;
  /**
   * The most the account confirmed paying the network: per gas, and the gas of each step (the reset's is the approve's, and
   * `approve` is a NAME's record's).
   * `buy`: the venue's call, 0n when it has none.
   */
  fee: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; gas: { approve: bigint | null; buy: bigint } };
  /** A signed trade's, whose dates are checked here; null for any other venue. */
  clock: ChainClock | null;
};

/** The chain's clock as a review read it. `chain`: when its block was made, in seconds; `device`: this device's clock then, in ms. */
export type ChainClock = { chain: bigint; device: number };

/**
 * The chain's time once this device's clock says `nowMs`, in seconds: the block's, plus what went by since. A device whose
 * clock is wrong still counts that right. Never before the block's, should its clock be set back meanwhile.
 */
export const chainTime = ({ chain, device }: ChainClock, nowMs: number): bigint => chain + BigInt(Math.max(0, Math.floor((nowMs - device) / 1000)));

/**
 * `buy`: the venue's own call: a purchase, a cancel, a transfer or an action. `approve`: what has to be done before it, the MANA's
 * approve or, for a NAME given away, handing over its record. The names are the records' (`records.ts`), which an older
 * page reads too.
 */
export type SendStep = "reset" | "approve" | "buy";

/** An `eth_sendTransaction` request as a step makes it, read into numbers. The nonce is the sender's to choose. */
export type SendRequest = {
  chainId: number;
  from: string;
  to: string;
  data: Hex;
  value: bigint;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
};

const SEND_FIELDS = ["chainId", "from", "to", "data", "value", "gas", "maxFeePerGas", "maxPriorityFeePerGas"] as const;
const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/;

/** An `eth_sendTransaction` object with exactly the fields a step sends, as hex quantities; anything else is refused. */
export function readSendRequest(value: unknown): SendRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) mismatch("fields");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== SEND_FIELDS.length || !SEND_FIELDS.every((key) => keys.includes(key))) mismatch("fields");
  const quantity = (field: (typeof SEND_FIELDS)[number]): bigint => {
    const raw = record[field];
    if (typeof raw !== "string" || !QUANTITY.test(raw)) mismatch("fields");
    return BigInt(raw);
  };
  const address = (field: "from" | "to"): string => {
    const raw = record[field];
    if (typeof raw !== "string" || !ADDRESS.test(raw)) mismatch("fields");
    return raw.toLowerCase();
  };
  const data = record.data;
  if (typeof data !== "string" || !HEX.test(data) || data.length < 10) mismatch("fields");
  const chainId = quantity("chainId");
  if (chainId > BigInt(Number.MAX_SAFE_INTEGER)) mismatch("chain");
  return {
    chainId: Number(chainId),
    from: address("from"),
    to: address("to"),
    data: data.toLowerCase() as Hex,
    value: quantity("value"),
    gas: quantity("gas"),
    maxFeePerGas: quantity("maxFeePerGas"),
    maxPriorityFeePerGas: quantity("maxPriorityFeePerGas"),
  };
}

/** The request a step sends, as hex quantities: what `readSendRequest` reads back. */
export function sendRequestParams(tx: SendRequest): Record<(typeof SEND_FIELDS)[number], string> {
  const hex = (value: bigint | number) => `0x${value.toString(16)}`;
  return {
    chainId: hex(tx.chainId),
    from: tx.from,
    to: tx.to,
    data: tx.data,
    value: hex(tx.value),
    gas: hex(tx.gas),
    maxFeePerGas: hex(tx.maxFeePerGas),
    maxPriorityFeePerGas: hex(tx.maxPriorityFeePerGas),
  };
}

export const isEthereumChain = (chainId: number): chainId is EthereumChainId => chainId === CHAIN.ETHEREUM || chainId === CHAIN.SEPOLIA;
const sameAddress = (value: unknown, expected: string) => typeof value === "string" && ADDRESS.test(value) && value.toLowerCase() === expected.toLowerCase();

/** The contract the venue's own call goes to, and the spender its approve names: the book's address. */
export function venueContract({ venue }: Pick<EthereumPurchaseIntent, "venue">): string {
  if (venue.kind === "action") return actionContract(venue.action);
  return (venue.kind === "name" ? venue.controller : venue.kind === "transfer" ? venue.contract : venue.kind === "rent" ? venue.rentals : venue.marketplace).toLowerCase();
}

/** The MANA the venue itself takes, whatever the intent's approve says: the allowance may be exactly this. */
export function venueManaAmount(venue: EthereumVenue): bigint {
  switch (venue.kind) {
    case "legacy":
      return venue.price;
    case "trade": {
      const leg = venue.trade.received[0];
      if (!leg) mismatch("received");
      return leg.assetType === ASSET_TYPE.ERC20 ? leg.value : venue.manaCap;
    }
    case "name":
      return NAME_PRICE_WEI;
    case "offer":
      return venue.open + venue.price;
    case "cancel":
    case "transfer":
    case "action":
      return 0n;
    case "rent":
      return venue.price;
  }
}

/** Whether `contract` can be what is bought or bid for: never MANA, a venue, the NAMEs' controller or the account itself. */
export function isTokenContract(contract: string, chainId: EthereumChainId, account: string): boolean {
  const land = landNetwork(chainId);
  const legacy = LEGACY_MARKETPLACE[chainId];
  const others = [manaToken(chainId).address, land.nameController, account, ZERO_ADDRESS, ...(legacy ? [legacy.address] : []), ...deployedOffChainMarketplaces(chainId).map((m) => m.address)];
  return ADDRESS.test(contract) && !others.some((address) => address.toLowerCase() === contract.toLowerCase());
}

function checkOffer(venue: Extract<EthereumVenue, { kind: "offer" }>, chainId: EthereumChainId): void {
  if (!sameAddress(venue.marketplace, latestOffChainMarketplace(chainId).address)) mismatch("venue");
  const total = venue.open + venue.price;
  if (venue.open < 0n || venue.price < 0n || total <= 0n || total > OFFERS_CEILING) mismatch("intent");
}

function checkCancel(venue: Extract<EthereumVenue, { kind: "cancel" }>, chainId: EthereumChainId, account: string): void {
  // Any the book has: an offer stays on the marketplace it was signed for when a newer one is deployed.
  if (!deployedOffChainMarketplaces(chainId).some((m) => m.address === lower(venue.marketplace))) mismatch("venue");
  const { trade } = venue;
  if (!sameAddress(trade.signer, account)) mismatch("from");
  if (!HEX.test(trade.signature) || trade.signature.length < 4) mismatch("message");
  // An offer gives MANA for one token: no listing is cancelled from here. One priced in USD is charged in MANA whatever
  // address it was signed with, and cancelling gives nothing, so it is cancelled as it was signed.
  const [gives, ...more] = trade.sent;
  if (!gives || more.length > 0) mismatch("sent");
  if (gives.assetType !== ASSET_TYPE.USD_PEGGED_MANA && (gives.assetType !== ASSET_TYPE.ERC20 || !sameAddress(gives.contractAddress, manaToken(chainId).address))) mismatch("sent");
  if (trade.received.length !== 1 || trade.received[0]!.assetType !== ASSET_TYPE.ERC721) mismatch("received");
}

const { chainContracts } = createShopContracts(() => null);

/**
 * Decentraland's contracts, on every chain. One that is only on another chain has no code on this one, so nothing refuses a
 * token sent to its address here, and nobody can move it from there.
 */
const BOOK: ReadonlySet<string> = new Set(
  [
    ...Object.values(LAND_NETWORKS).flatMap((net) => [net.land, net.estate, net.rentals, net.nameRegistrar, net.nameController]),
    ...Object.values(CHAIN).flatMap((chain) => {
      const checkout = chainContracts(chain);
      const here = [MANA_TOKEN[chain], LEGACY_MARKETPLACE[chain], LEGACY_BID[chain], COUPON_MANAGERS.v3[chain], COUPON_MANAGERS.v2[chain], COLLECTION_DISCOUNT_COUPON[chain], checkout?.creditsManager, checkout?.collectionStore];
      return [...here, ...deployedOffChainMarketplaces(chain)].flatMap((found) => (found ? [found.address] : []));
    }),
  ].map((address) => address.toLowerCase()),
);

/** Whether `to` is a contract of the book or of a wearable, on any chain: a token given to one stays there. */
export function isRefusedContract(to: string): boolean {
  const address = to.toLowerCase();
  return BOOK.has(address) || isSendable(address, CHAIN.ETHEREUM);
}

/** Whether a token may be given to `to`, lowercase: never to nobody, back to the account, or to a contract of the book or of a wearable. */
function isRecipient(to: string, account: string): boolean {
  return ADDRESS.test(to) && to === to.toLowerCase() && !isBurnAddress(to) && to !== account.toLowerCase() && !isRefusedContract(to);
}

/**
 * Whether `operator`, lowercase, may be named for a LAND the account rents: the account itself, or an address a token may be
 * given to. Nothing of value goes to an operator, so refusing what is known to be lost is enough here; the page warns of a
 * contract.
 */
export function isOperator(operator: string, account: string): boolean {
  return operator === account.toLowerCase() || isRecipient(operator, account);
}

function checkTransfer(venue: Extract<EthereumVenue, { kind: "transfer" }>, chainId: EthereumChainId, account: string): void {
  if (!ADDRESS.test(venue.contract) || !isSendable(venue.contract, chainId)) mismatch("contract");
  if (venue.tokenId < 0n || venue.tokenId >= 2n ** 256n) mismatch("intent");
  if (!isRecipient(venue.to, account)) mismatch("to");
  // An Estate is given away only with the parcels the account reviewed; nothing else carries a fingerprint.
  if (sameAddress(venue.contract, landNetwork(chainId).estate) !== (venue.fingerprint !== null)) mismatch("intent");
  if (venue.fingerprint !== null && !WORD.test(venue.fingerprint)) mismatch("intent");
  if (typeof venue.record !== "boolean" || (venue.record && !sameAddress(venue.contract, landNetwork(chainId).nameRegistrar))) mismatch("intent");
}

const UINT256_MAX = 2n ** 256n - 1n;

function checkRent(venue: Extract<EthereumVenue, { kind: "rent" }>, chainId: EthereumChainId, account: string, now: bigint): void {
  const land = landNetwork(chainId);
  if (!sameAddress(venue.rentals, land.rentals)) mismatch("venue");
  const { listing } = venue;
  const estate = sameAddress(listing.contractAddress, land.estate);
  if (!estate && !sameAddress(listing.contractAddress, land.land)) mismatch("contract");
  if (!ADDRESS.test(listing.signer) || sameAddress(listing.signer, account)) mismatch("from");
  if (!(BigInt(listing.target) === 0n || sameAddress(listing.target, account))) mismatch("intent");
  if (listing.tokenId < 0n || listing.tokenId > UINT256_MAX) mismatch("intent");
  const periods = listing.pricePerDay.length;
  if (periods < 1 || periods > 16 || listing.maxDays.length !== periods || listing.minDays.length !== periods || listing.indexes.length !== 3) mismatch("intent");
  if (venue.index < 0n || venue.index >= BigInt(periods)) mismatch("intent");
  const i = Number(venue.index);
  if (venue.days < listing.minDays[i]! || venue.days > listing.maxDays[i]! || venue.days < 1n) mismatch("intent");
  // One amount for what the review showed, what is approved and what the contract takes.
  const amount = rentAmount(venue);
  if (amount === null || amount > UINT256_MAX || amount !== venue.price) mismatch("approve");
  // In seconds, as the listing is signed and sent, against the chain's time as the review read it.
  if (listing.expiration <= now || listing.expiration > 10n ** 11n) mismatch("intent");
  if (!HEX.test(listing.signature) || listing.signature.length < 4) mismatch("message");
  if (!isOperator(venue.operator, account)) mismatch("to");
  if (estate) {
    if (!WORD.test(venue.fingerprint) || BigInt(venue.fingerprint) === 0n || venue.parcels < 1n || venue.parcels > rentParcelsLimit("osaka")) mismatch("intent");
  } else if (BigInt(venue.fingerprint) !== 0n || venue.parcels !== 0n || !WORD.test(venue.fingerprint)) mismatch("intent");
}

/** The ID a marketplace gave its order, in lowercase; null for anything else a page may call it by. */
export const orderIdOf = (id: string | null | undefined): Hex | null => (id && WORD.test(id) && BigInt(id) !== 0n ? (id.toLowerCase() as Hex) : null);

function checkLegacy(venue: Extract<EthereumVenue, { kind: "legacy" }>, chainId: EthereumChainId, account: string): void {
  const book = LEGACY_MARKETPLACE[chainId];
  if (!book || !sameAddress(venue.marketplace, book.address)) mismatch("venue");
  if (!isTokenContract(venue.nft, chainId, account)) mismatch("contract");
  const land = landNetwork(chainId);
  const nft = venue.nft.toLowerCase();
  if (venue.tokenId < 0n || venue.price <= 0n) mismatch("intent");
  // Another order may take its place at the same price: only the one reviewed is bought.
  if (!venue.order || orderIdOf(venue.order.id) === null || !venue.order.seller || !ADDRESS.test(venue.order.seller)) mismatch("intent");
  // An Estate is bought only against the composition the account reviewed; nothing else carries a fingerprint.
  const estate = nft === land.estate.toLowerCase();
  if (estate !== (venue.fingerprint !== null)) mismatch("intent");
  if (venue.fingerprint !== null && !WORD.test(venue.fingerprint)) mismatch("intent");
}

function checkTradeShape(venue: Extract<EthereumVenue, { kind: "trade" }>, chainId: EthereumChainId, account: string, time: bigint): void {
  const market = deployedOffChainMarketplaces(chainId).find((m) => m.address === lower(venue.marketplace));
  if (!market) mismatch("venue");
  const trade = venue.trade;
  if (!ADDRESS.test(trade.signer) || trade.signer.toLowerCase() === account) mismatch("from");
  if (!HEX.test(trade.signature) || trade.signature.length < 4) mismatch("message");
  if (trade.checks.expiration <= time) mismatch("expiration");
  if (trade.checks.effective > time) mismatch("checks");
  // Exactly the reviewed NFT, sent to the account (or to whoever accepts, unset).
  if (trade.sent.length !== 1) mismatch("sent");
  const sent = trade.sent[0]!;
  if (sent.assetType !== ASSET_TYPE.ERC721 || !sameAddress(sent.contractAddress, venue.nft.contract) || sent.value !== venue.nft.tokenId) mismatch("sent");
  if (!(sameAddress(sent.beneficiary, account) || sameAddress(sent.beneficiary, ZERO_ADDRESS))) mismatch("sent");
  // An Estate is signed for with the fingerprint of what it holds, which the marketplace checks when it hands it over. One
  // signed without it can't be bought.
  if (sameAddress(sent.contractAddress, landNetwork(chainId).estate) && sent.extra === "0x") mismatch("sent");
  // Exactly one MANA payment, never an NFT or an item that would pull the account's own token.
  if (trade.received.length !== 1) mismatch("received");
  const received = trade.received[0]!;
  if (received.assetType !== ASSET_TYPE.ERC20 && received.assetType !== ASSET_TYPE.USD_PEGGED_MANA) mismatch("received");
  if (!sameAddress(received.contractAddress, manaToken(chainId).address) || received.value <= 0n) mismatch("received");
  if (sameAddress(received.beneficiary, account)) mismatch("received");
  if (venue.manaCap <= 0n || (received.assetType === ASSET_TYPE.ERC20 && venue.manaCap !== received.value)) mismatch("received");
}

function checkName(venue: Extract<EthereumVenue, { kind: "name" }>, chainId: EthereumChainId): void {
  if (!sameAddress(venue.controller, landNetwork(chainId).nameController)) mismatch("venue");
  if (!validateName(venue.name).ok) mismatch("intent");
}

/**
 * Throws `IntentMismatchError` unless `intent` is one this build may send: its own Ethereum chain, a book venue of the
 * right shape, an allowance of exactly the venue's amount to that venue, and fee terms within the bounds. A confirmation
 * point runs it before it confirms; the bound sender runs it again before each step. `nowMs`: this device's clock.
 */
export function checkEthereumPurchaseIntent(intent: EthereumPurchaseIntent, buildChainId: number, nowMs: number): void {
  if (intent.kind !== "ethereumPurchase") mismatch("kind");
  if (!isEthereumChain(intent.chainId) || intent.chainId !== buildChainId) mismatch("chain");
  if (!ADDRESS.test(intent.account) || intent.account !== intent.account.toLowerCase()) mismatch("intent");
  const { venue, clock } = intent;
  if (venue.kind !== "trade" && venue.kind !== "rent" && clock !== null) mismatch("intent");
  if (venue.kind === "legacy") checkLegacy(venue, intent.chainId, intent.account);
  else if (venue.kind === "trade") checkTradeShape(venue, intent.chainId, intent.account, clock === null ? mismatch("intent") : chainTime(clock, nowMs));
  else if (venue.kind === "name") checkName(venue, intent.chainId);
  else if (venue.kind === "offer") checkOffer(venue, intent.chainId);
  else if (venue.kind === "cancel") checkCancel(venue, intent.chainId, intent.account);
  else if (venue.kind === "transfer") checkTransfer(venue, intent.chainId, intent.account);
  else if (venue.kind === "action") actionCall(venue.action, intent.chainId, intent.account);
  else if (venue.kind === "rent") checkRent(venue, intent.chainId, intent.account, clock === null ? mismatch("intent") : chainTime(clock, nowMs));
  else mismatch("venue");
  const approve = intent.approve;
  // The approval alone sends nothing without one, and a cancel, a transfer or an action takes no MANA.
  if ((venue.kind === "offer" && approve === null) || ((venue.kind === "cancel" || venue.kind === "transfer" || venue.kind === "action") && approve !== null)) mismatch("approve");
  if (approve !== null) {
    if (!sameAddress(approve.token, manaToken(intent.chainId).address)) mismatch("approve");
    if (!sameAddress(approve.spender, venueContract(intent))) mismatch("approve");
    if (approve.amount !== venueManaAmount(venue)) mismatch("approve");
    if (typeof approve.reset !== "boolean") mismatch("approve");
  }
  const fee = intent.fee;
  if (fee.maxFeePerGas <= 0n || fee.maxPriorityFeePerGas < 0n || fee.maxPriorityFeePerGas > fee.maxFeePerGas) mismatch("fee");
  if (fee.maxPriorityFeePerGas > maxPriorityFee(venue)) mismatch("fee");
  const most = mostGasOf(venue, intent.chainId);
  if (fee.gas.buy > most.buy || (fee.gas.approve !== null && fee.gas.approve > most.approve)) mismatch("fee");
  if (hasCall(venue) ? fee.gas.buy <= 0n : fee.gas.buy !== 0n) mismatch("fee");
  if ((approve === null && !handsRecord(venue)) !== (fee.gas.approve === null) || (fee.gas.approve !== null && fee.gas.approve <= 0n)) mismatch("fee");
}

/** The one call of the venue's own step, encoded; refused for a venue that has none. */
export function venueCallData(intent: EthereumPurchaseIntent): Hex {
  const venue = intent.venue;
  switch (venue.kind) {
    case "legacy":
      return venue.fingerprint === null
        ? encodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, functionName: "executeOrder", args: [venue.nft as Hex, venue.tokenId, venue.price] })
        : encodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, functionName: "safeExecuteOrder", args: [venue.nft as Hex, venue.tokenId, venue.price, venue.fingerprint] });
    case "trade":
      return encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[venue.trade]] } as never);
    case "name":
      return encodeFunctionData({ abi: controllerAbi, functionName: "register", args: [venue.name, intent.account as Hex] });
    case "cancel":
      return encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[venue.trade]] } as never);
    case "transfer":
      return encodeFunctionData({ abi: ERC721_ABI, functionName: "safeTransferFrom", args: [intent.account as Hex, venue.to as Hex, venue.tokenId] });
    case "action":
      return actionCall(venue.action, intent.chainId, intent.account).data;
    case "rent":
      return encodeFunctionData({ abi: RENTALS_ABI, functionName: "acceptListing", args: [venue.listing, venue.operator as Hex, venue.index, venue.days, venue.fingerprint] } as never);
    case "offer":
      return mismatch("step");
  }
}

/** The one call the approve step may make, encoded; null when the intent takes no approve. */
export function approveCallData(intent: EthereumPurchaseIntent): Hex | null {
  if (intent.approve === null) return null;
  return encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [intent.approve.spender as Hex, intent.approve.amount] });
}

/** The one call the reset step may make (the venue's allowance to zero), encoded; null when the intent takes none. */
export function resetCallData(intent: EthereumPurchaseIntent): Hex | null {
  if (intent.approve === null || !intent.approve.reset) return null;
  return encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [intent.approve.spender as Hex, 0n] });
}

/** The one call that hands a NAME's ENS record to the NAME's recipient, encoded; null when the intent hands none. */
export function recordCallData({ venue }: Pick<EthereumPurchaseIntent, "venue">): Hex | null {
  return handsRecord(venue) ? encodeFunctionData({ abi: registrarAbi, functionName: "reclaim", args: [venue.tokenId, venue.to as Hex] }) : null;
}

/** The steps an intent takes, in order. */
export function stepsOf({ approve, venue }: Pick<EthereumPurchaseIntent, "approve" | "venue">): SendStep[] {
  return [...(approve?.reset ? ["reset" as const] : []), ...(approve || handsRecord(venue) ? ["approve" as const] : []), ...(hasCall(venue) ? ["buy" as const] : [])];
}

/** The contract and the one call of a step of `intent`; null for a step it doesn't take. */
export function stepCall(intent: EthereumPurchaseIntent, step: SendStep): { to: string; data: Hex } | null {
  if (step === "buy") return hasCall(intent.venue) ? { to: venueContract(intent), data: venueCallData(intent) } : null;
  const record = step === "approve" ? recordCallData(intent) : null;
  if (record !== null) return { to: venueContract(intent), data: record };
  const data = step === "reset" ? resetCallData(intent) : approveCallData(intent);
  return data === null ? null : { to: intent.approve!.token.toLowerCase(), data };
}

/**
 * The step `tx` is, once it is exactly that step's one call under `intent`: from the account, on its chain, to the
 * step's contract with no value, its calldata byte for byte, and gas and fees within what was confirmed for it. The
 * steps go in order, each once: the reset when the intent takes one, the approve or a NAME's record, the purchase. `spent` holds the steps
 * already sent. Throws `IntentMismatchError` otherwise.
 */
export function checkSendIntent(intent: EthereumPurchaseIntent, tx: SendRequest, spent: ReadonlySet<SendStep>, buildChainId: number, nowMs: number): SendStep {
  checkEthereumPurchaseIntent(intent, buildChainId, nowMs);
  if (tx.chainId !== intent.chainId) mismatch("chain");
  if (tx.from.toLowerCase() !== intent.account) mismatch("from");
  if (tx.value !== 0n) mismatch("value");
  const to = tx.to.toLowerCase();
  let step: SendStep;
  let expected: Hex | null;
  let gas: bigint | null;
  if (intent.approve !== null && to === intent.approve.token.toLowerCase()) {
    // The reset first, when the intent takes one; then the approve.
    step = intent.approve.reset && !spent.has("reset") ? "reset" : "approve";
    expected = step === "reset" ? resetCallData(intent) : approveCallData(intent);
    gas = intent.fee.gas.approve;
  } else if (hasCall(intent.venue) && to === venueContract(intent)) {
    // A NAME's record goes to the same contract as the NAME, so it is the one before.
    step = handsRecord(intent.venue) && !spent.has("approve") ? "approve" : "buy";
    expected = stepCall(intent, step)?.data ?? null;
    gas = step === "buy" ? intent.fee.gas.buy : intent.fee.gas.approve;
  } else {
    mismatch("to");
  }
  if (spent.has(step)) mismatch("step");
  const order = stepsOf(intent);
  if (order.slice(0, order.indexOf(step)).some((before) => !spent.has(before))) mismatch("step");
  if (expected === null || tx.data.toLowerCase() !== expected.toLowerCase()) mismatch("call");
  if (gas === null || tx.gas <= 0n || tx.gas > gas) mismatch("fee");
  if (tx.maxFeePerGas <= 0n || tx.maxFeePerGas > intent.fee.maxFeePerGas) mismatch("fee");
  if (tx.maxPriorityFeePerGas > tx.maxFeePerGas || tx.maxPriorityFeePerGas > intent.fee.maxPriorityFeePerGas) mismatch("fee");
  return step;
}
