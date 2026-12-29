// from: marketplace@f3956826:webapp/src/modules/rental/{utils,sagas,types,actions}.ts,
// webapp/src/modules/vendor/decentraland/rentals/{api,utils}.ts
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.
// LAND and estate rentals: UPSERT_RENTAL (sign a listing and post it), CLAIM_ASSET (take the LAND back
// after a rental), REMOVE_RENTAL (bump the asset nonce so the signed listing dies on-chain) and
// ACCEPT_RENTAL_LISTING (rent: MANA allowance, then `acceptListing`). Rentals are MANA only (SHOP.md):
// nothing here touches credits, quotes a credit price or offers a top-up. The sagas became plain async
// functions over the wallet seam; the signatures server is reached through the one Shop client
// (`/shop-api/v1/rentals-listings`, legacy `/signatures-api/v1/...`).

import {
  DAY_MS,
  daysByPeriod,
  generateECDSASignatureWithValidV,
  pricePerRent,
  RENTAL_MIN_PRICE_MANA,
  type PeriodOption,
  type RentalStatus,
  isHeldByRentals,
} from "@shop/land/rentalTerms";
import { unwrapRentalResponse } from "@shop/land/rentalListings";
import { sameAddress } from "@shop/model/address";
import { mulMana, parseManaWei, parseTypedMana, typedManaProblem, type ManaWei } from "@shop/model/money";
import { assertReviewLive, liveWhile, ReviewEndedError, type ReviewToken } from "@shop/model/review";
import { parseUnits, type Hex } from "viem";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { bounded, READ_TIMEOUT_MS } from "@web-core/bounded";
import type { RentalListing } from "@catalyst-api/market/RentalListing";
import { type ShopClient } from "@shop/api/shop";
import { askingFor, requireChain } from "@shop/checkout/chain/wallet-network";
import { AllowanceClearedError } from "@shop/market/lib/allowance";
import { fetchNftResult } from "@shop/land/api";
import { landCategoryOf, landNetwork, RENTALS_DOMAIN } from "@shop/land/contracts";
import { readEstateAsShown, ZERO_FINGERPRINT } from "@shop/land/estate";
import {
  encodeCall,
  ensureAllowance,
  erc721Abi,
  readContract,
  rpcReader,
  sendTransaction,
  waitForReceipt,
  walletReader,
  type ApprovalStage,
  type ChainReader,
} from "@dcl/one-ui/apps/shop/land/evm";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import type { ChainId } from "@shop/model/chain";
import { RENTALS_ABI } from "@shop/land/rentalsAbi";
import type { TxLook } from "../market/components/useTxWatch";
import { lookAt } from "../market/purchase/lookAtPurchase";
import { refuseReported, ReportedTokenError, sellsReported } from "../market/lib/reported";
import { readContract as readMarketContract } from "../market/lib/rpc";
import { walletAccount, WalletAccountChangedError } from "../market/lib/tx";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export const rentalsAbi = RENTALS_ABI;

/**
 * How a rental sent for `days` went: the Rentals contract has the tenant on that LAND until about then, which an earlier
 * rental of theirs wouldn't reach.
 */
export const lookAtRental = (rental: RentalListing, hash: string, tenant: string, days: number): Promise<TxLook> =>
  lookAt(rental.chainId as ChainId, hash, async (block) => {
    const args = [rental.contractAddress as Hex, BigInt(rental.tokenId)];
    const [, current, end] = (await readMarketContract({ chainId: rental.chainId as ChainId, address: landNetwork(rental.chainId).rentals, abi: rentalsAbi, functionName: "getRental", args, block })) as [string, string, bigint];
    return sameAddress(current, tenant) && Number(end) * 1000 > Date.now() + (days - 1) * DAY_MS;
  });

export { generateECDSASignatureWithValidV };

// ---- the signatures server, through the one Shop client ----

export async function refreshRentalListing(id: string, opts: { client?: ShopClient } = {}): Promise<RentalListing> {
  const client = opts.client ?? shopClient();
  return unwrapRentalResponse<RentalListing>(await client.rentals.update<unknown>(id, undefined));
}

export type RentalListingCreation = {
  network: "ETHEREUM";
  chainId: number;
  /** Epoch ms. */
  expiration: number;
  contractAddress: string;
  tokenId: string;
  nonces: string[];
  periods: { minDays: number; maxDays: number; pricePerDay: string }[];
  rentalContractAddress: string;
  signature: string;
  target: string;
};

// ---- chain reads ----

/** [contract, signer, asset] nonces the listing signs over (upstream `getNonces`). */
export async function readRentalNonces(reader: ChainReader, asset: { contractAddress: string; tokenId: string }, signer: string): Promise<[string, string, string]> {
  const rentals = landNetwork(reader.chainId).rentals;
  const [contract, signerIndex, assetIndex] = await Promise.all([
    readContract<bigint>(reader, rentals, rentalsAbi, "getContractIndex", []),
    readContract<bigint>(reader, rentals, rentalsAbi, "getSignerIndex", [signer]),
    readContract<bigint>(reader, rentals, rentalsAbi, "getAssetIndex", [asset.contractAddress, BigInt(asset.tokenId), signer]),
  ]);
  return [contract.toString(), signerIndex.toString(), assetIndex.toString()];
}

/** The EIP-712 listing a lessor signs; the signatures server and the Rentals contract verify it. */
export function rentalTypedData(
  chainId: number,
  listing: { signer: string; contractAddress: string; tokenId: string; expiration: number; nonces: readonly string[]; periods: RentalListingCreation["periods"] },
) {
  return {
    domain: { ...RENTALS_DOMAIN, chainId, verifyingContract: landNetwork(chainId).rentals },
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      Listing: [
        { name: "signer", type: "address" },
        { name: "contractAddress", type: "address" },
        { name: "tokenId", type: "uint256" },
        { name: "expiration", type: "uint256" },
        { name: "indexes", type: "uint256[3]" },
        { name: "pricePerDay", type: "uint256[]" },
        { name: "maxDays", type: "uint256[]" },
        { name: "minDays", type: "uint256[]" },
        { name: "target", type: "address" },
      ],
    },
    primaryType: "Listing" as const,
    message: {
      signer: listing.signer.toLowerCase(),
      contractAddress: listing.contractAddress.toLowerCase(),
      tokenId: listing.tokenId,
      expiration: Math.trunc(listing.expiration / 1000).toString(),
      indexes: [...listing.nonces],
      pricePerDay: listing.periods.map((p) => p.pricePerDay),
      maxDays: listing.periods.map((p) => String(p.maxDays)),
      minDays: listing.periods.map((p) => String(p.minDays)),
      target: ZERO_ADDRESS,
    },
  };
}

// ---- actions ----

export type RentalAssetRef = { chainId: number; contractAddress: string; tokenId: string; openRentalId?: string | null };

export type UpsertRentalInput = {
  provider: Eip1193Provider;
  account: string;
  asset: RentalAssetRef;
  /** MANA per day as typed, e.g. "12.5". */
  pricePerDay: string;
  periods: readonly PeriodOption[];
  /** Epoch ms. */
  expiresAt: number;
  client?: ShopClient;
  reader?: ChainReader;
  /** The confirmation the listing is signed for (`@shop/model/review`): read before the wallet is asked and before posting. */
  review: ReviewToken;
};

export class RentalInputError extends Error {
  override name = "RentalInputError";
}

/** The LAND can't be rented as it is now, whatever the tenant picks: trying again as it stands ends the same way. */
export class RentalUnavailableError extends RentalInputError {
  override name = "RentalUnavailableError";
}

/** The periods a listing publishes: one fixed-length period per chosen option, all at one price. */
export function listingPeriods(pricePerDay: string, periods: readonly PeriodOption[]): RentalListingCreation["periods"] {
  const problem = typedManaProblem(pricePerDay);
  if (problem) throw new RentalInputError(problem);
  // Zero is no amount yet: it falls under the minimum.
  const wei = parseTypedMana(pricePerDay) ?? 0n;
  if (wei < parseUnits(String(RENTAL_MIN_PRICE_MANA), 18)) throw new RentalInputError("The price per day cannot be less than 1 MANA");
  if (periods.length === 0) throw new RentalInputError("Choose at least one rent period");
  // The tenant pays the days all at once: that total has to fit the contract too.
  if (mulMana(wei as ManaWei, Math.max(...periods.map((p) => daysByPeriod[p]))) === null) throw new RentalInputError("This amount is too large.");
  return [...periods]
    .sort((a, b) => daysByPeriod[a] - daysByPeriod[b])
    .map((p) => ({ minDays: daysByPeriod[p], maxDays: daysByPeriod[p], pricePerDay: wei.toString() }));
}

/** UPSERT_RENTAL_REQUEST: read the nonces, sign the listing in the wallet, post it signed. */
export async function upsertRental(input: UpsertRentalInput): Promise<RentalListing> {
  const { provider, asset } = input;
  if (!landCategoryOf(asset.contractAddress)) throw new RentalInputError("Only LAND and estates can be rented");
  if (input.expiresAt <= Date.now()) throw new RentalInputError("Invalid date");
  const periods = listingPeriods(input.pricePerDay, input.periods);
  await requireChain(provider, asset.chainId);
  const reader = input.reader ?? walletReader(provider, asset.chainId);
  const nonces = await readRentalNonces(reader, asset, input.account);
  // The listing is the account's that confirmed it: on another one the wallet is asked nothing.
  if ((await bounded(walletAccount(provider), READ_TIMEOUT_MS)) !== input.account.toLowerCase()) throw new WalletAccountChangedError();
  const creation = await signRental({ provider, account: input.account, asset, periods, expiresAt: input.expiresAt, nonces, review: input.review });
  return postRental(creation, input);
}

/** Signs a listing with the wallet, as the signatures server takes it. The confirmation is read before and after it is asked. */
export async function signRental({ provider, account, asset, periods, expiresAt, nonces, review }: Pick<UpsertRentalInput, "provider" | "account" | "asset" | "expiresAt" | "review"> & Pick<RentalListingCreation, "periods" | "nonces">): Promise<RentalListingCreation> {
  const typed = rentalTypedData(asset.chainId, { signer: account, contractAddress: asset.contractAddress, tokenId: asset.tokenId, expiration: expiresAt, nonces, periods });
  assertReviewLive(review);
  const raw = await provider.request(askingFor({ method: "eth_signTypedData_v4", params: [account, JSON.stringify(typed)] }, { review }));
  if (typeof raw !== "string" || !raw.startsWith("0x")) throw new Error("The wallet returned no signature.");
  // The wallet's wait: the confirmation may have ended while it asked.
  assertReviewLive(review);
  return {
    network: "ETHEREUM",
    chainId: asset.chainId,
    expiration: expiresAt,
    contractAddress: asset.contractAddress.toLowerCase(),
    tokenId: asset.tokenId,
    nonces,
    periods,
    rentalContractAddress: landNetwork(asset.chainId).rentals,
    signature: generateECDSASignatureWithValidV(raw),
    target: ZERO_ADDRESS,
  };
}

/** Hands a signed listing to the server, once. The confirmation is read again after the request is signed, right before it is sent (the Shop client). */
export async function postRental(creation: RentalListingCreation, { client, review }: Pick<UpsertRentalInput, "client" | "review">): Promise<RentalListing> {
  return unwrapRentalResponse<RentalListing>(await (client ?? shopClient()).rentals.create<unknown>(creation, { review }));
}

export type RentalTxStage = ApprovalStage | "awaiting-confirmation" | "confirming" | "indexing";

type TxInput = {
  provider: Eip1193Provider;
  /** The confirmation this is for (`@shop/model/review`): read right before each wallet action. */
  review: ReviewToken;
  account: string;
  asset: RentalAssetRef;
  client?: ShopClient;
  onStage?(stage: RentalTxStage, txHash?: string): void;
  onSubmitted?(txHash: string): void;
  poll?: { retries?: number; delayMs?: number };
  wait?: Parameters<typeof waitForReceipt>[2];
};

type PollOptions = { client?: ShopClient; retries?: number; delayMs?: number };

/** Looks until there is an answer (bounded, as upstream's MAX_REFRESH_SIGNATURES_RETRIES), and says it never showed as `status` past that. */
async function poll(status: RentalStatus, opts: PollOptions, look: () => Promise<RentalListing | null>): Promise<RentalListing> {
  for (let i = 0; i < (opts.retries ?? 60); i++) {
    await new Promise((resolve) => setTimeout(resolve, opts.delayMs ?? 5000));
    // The server may not have seen the block yet: keep polling within the bound.
    const found = await look().catch(() => null);
    if (found) return found;
  }
  throw new RentalIndexLagError(status);
}

/** Polls the listing until it reaches `status`. */
export async function waitUntilRentalChangesStatus(rentalId: string, status: RentalStatus, opts: PollOptions = {}): Promise<RentalListing> {
  return poll(status, opts, async () => {
    const listing = await refreshRentalListing(rentalId, { client: opts.client });
    return listing.status === status ? listing : null;
  });
}

/** Polls a listing taken down until it isn't open: `cancelled`, or `executed` when somebody rented it right before. */
export async function waitUntilRentalCloses(rentalId: string, opts: PollOptions = {}): Promise<RentalListing> {
  return poll("cancelled", opts, async () => {
    const listing = await refreshRentalListing(rentalId, { client: opts.client });
    return listing.status === "open" ? null : listing;
  });
}

/**
 * Polls until a LAND claimed back shows so: it left the Rentals contract and its ended rental is `claimed`. The node reads
 * the two apart, so either can come first. One listed again before it was claimed keeps that listing open, so there only
 * the LAND is looked at.
 */
export async function waitUntilClaimed(rental: RentalListing, asset: RentalAssetRef, opts: PollOptions = {}): Promise<RentalListing> {
  let claimed: RentalListing | null = null;
  return poll("claimed", opts, async () => {
    if (rental.status === "executed" && !claimed) {
      const listing = await refreshRentalListing(rental.id, { client: opts.client });
      if (listing.status !== "claimed") return null;
      claimed = listing;
    }
    const now = await fetchNftResult(asset.contractAddress, asset.tokenId, { client: opts.client ?? shopClient() });
    return now && !isHeldByRentals(now.nft) ? (claimed ?? now.rental ?? rental) : null;
  });
}

/** The transaction confirmed but the rentals index has not caught up within the wait. */
export class RentalIndexLagError extends Error {
  override name = "RentalIndexLagError";
  constructor(readonly status: RentalStatus) {
    super(`The rental did not show as ${status} in time. The transaction confirmed; the listing will update shortly.`);
  }
}

/** The removal confirmed, but somebody had rented the LAND right before it. */
export class RentedFirstError extends Error {
  override name = "RentedFirstError";
  constructor() {
    super("Someone rented this LAND right before its listing was removed. You can claim it back once that rental ends.");
  }
}

async function send(input: TxInput, data: Hex): Promise<string> {
  const rentals = landNetwork(input.asset.chainId).rentals;
  if (await sellsReported({ chainId: input.asset.chainId, to: rentals, data })) throw new ReportedTokenError();
  input.onStage?.("awaiting-confirmation");
  // Its chain and account reads are bounded: a wallet that stops answering, such as a sleeping WalletConnect session, ends
  // the send with nothing asked.
  const hash = await sendTransaction(input.provider, { chainId: input.asset.chainId, from: input.account, to: rentals, data, review: input.review, readTimeoutMs: input.wait?.readTimeoutMs ?? READ_TIMEOUT_MS });
  input.onSubmitted?.(hash);
  input.onStage?.("confirming", hash);
  await waitForReceipt(input.provider, hash, input.wait);
  return hash;
}

/** CLAIM_ASSET_REQUEST: take the LAND back from the Rentals contract. */
export async function claimAsset(input: TxInput & { rental: RentalListing }): Promise<{ txHash: string; rental: RentalListing }> {
  const { asset } = input;
  const hash = await send(input, encodeCall(rentalsAbi, "claim", [[asset.contractAddress], [BigInt(asset.tokenId)]]));
  input.onStage?.("indexing", hash);
  const rental = await waitUntilClaimed(input.rental, asset, { client: input.client, ...input.poll });
  return { txHash: hash, rental };
}

/** REMOVE_RENTAL_REQUEST: bump the asset nonce so the signed listing can no longer be accepted. */
export async function removeRental(input: TxInput): Promise<{ txHash: string; rental: RentalListing }> {
  const { asset } = input;
  if (!asset.openRentalId) throw new Error("The provided NFT does not have an open rental");
  const hash = await send(input, encodeCall(rentalsAbi, "bumpAssetIndex", [asset.contractAddress, BigInt(asset.tokenId)]));
  input.onStage?.("indexing", hash);
  const rental = await waitUntilRentalCloses(asset.openRentalId, { client: input.client, ...input.poll });
  if (rental.status === "executed") throw new RentedFirstError();
  return { txHash: hash, rental };
}

export type AcceptRentalInput = TxInput & {
  rental: RentalListing;
  periodIndex: number;
  /** Who gets the LAND's operator permission for the rental; the tenant by default. */
  operator: string;
  reader?: ChainReader;
  /** The MANA the buyer agreed to on screen; the rent is refused if the listing asks for more. */
  agreedWei: bigint;
  /** An Estate's parcels as the page shows them: it is rented only while it holds these. */
  parcels?: readonly { x: number; y: number }[];
  /** The clock the listing's expiry is read against; tests set it. */
  now?: () => number;
  /**
   * Stops once the reads and the MANA approval, when one is needed, are done, right before the rental would be asked for:
   * the tenant presses Rent for it, which calls this again (`acceptRentalListing` reads everything again then).
   */
  stopBeforeRent?: boolean;
  /**
   * Sends the rental alone: an allowance that no longer covers it throws `AllowanceShortError`, with no approval asked for,
   * as the tenant pressed Rent for the rental and not for another approval.
   */
  rentOnly?: boolean;
  /**
   * The MANA approval of this rent went through in an earlier call (one that stopped before the rental): what stops the
   * rental then says that the authorization stays.
   */
  approvedBefore?: boolean;
  /** This call's own MANA approval confirmed: whatever stops the rental after it, the authorization stays. */
  onApproved?(): void;
};

/** Where `stopBeforeRent` stopped: the approval this call sent and saw confirm, or null when the allowance already covered it. */
export type RentReady = { stopped: true; approval: string | null };

/** The tuple `acceptListing` takes, from a listing as the signatures server stores it. */
export function listingTuple(rental: RentalListing) {
  return {
    signer: rental.lessor ?? ZERO_ADDRESS,
    contractAddress: rental.contractAddress,
    tokenId: BigInt(rental.tokenId),
    expiration: BigInt(Math.trunc(rental.expiration / 1000)),
    indexes: rental.nonces.map((n) => BigInt(n)) as unknown as readonly [bigint, bigint, bigint],
    pricePerDay: rental.periods.map((p) => BigInt(p.pricePerDay)),
    maxDays: rental.periods.map((p) => BigInt(p.maxDays)),
    minDays: rental.periods.map((p) => BigInt(p.minDays)),
    target: ZERO_ADDRESS,
    signature: generateECDSASignatureWithValidV(rental.signature) as Hex,
  };
}

/** What a LAND says that the Rentals contract can't take: its owner never let it, took it back, or isn't the lessor any more. */
export const NOT_TAKEN = "The Rentals contract can't take this LAND from its owner, so it can't be rented right now.";

/** What stopped a rental whose MANA approval had already confirmed also says. */
export const AUTHORIZATION_STAYS = "The rental wasn't sent, and your MANA authorization stays.";

/** What a listing that expired before a wallet step says. */
export const LISTING_EXPIRED = "This listing expired, so it can't be rented any more.";

/** What a listing says once its lessor cancelled it, or the Rentals contract no longer takes its signature. */
export const LISTING_ENDED = "This listing isn't valid any more, so it can't be rented.";

/** Whether the Rentals contract still takes the listing's signature: the nonces it signed are the ones the contract holds now. */
async function stillSigned(reader: ChainReader, rental: RentalListing): Promise<boolean> {
  if (rental.nonces.length !== 3) return false;
  const held = await readRentalNonces(reader, rental, rental.lessor ?? ZERO_ADDRESS);
  return held.every((n, i) => BigInt(n) === BigInt(rental.nonces[i]!));
}

/**
 * Whether the Rentals contract can take the listing's LAND: it holds it already, or the lessor still owns it and lets the
 * contract move it. Without that the rental reverts, after the tenant paid for a MANA approval.
 */
export async function rentalsCanTake(reader: ChainReader, rental: RentalListing, signal?: AbortSignal): Promise<boolean> {
  const { rentals } = landNetwork(rental.chainId);
  const token = BigInt(rental.tokenId);
  const read = <T>(functionName: string, args: readonly unknown[]) => readContract<T>(reader, rental.contractAddress, erc721Abi, functionName, args, signal);
  const [owner, approved, every] = await Promise.all([
    read<string>("ownerOf", [token]),
    read<string>("getApproved", [token]),
    read<boolean>("isApprovedForAll", [rental.lessor ?? ZERO_ADDRESS, rentals]),
  ]);
  return sameAddress(owner, rentals) || (sameAddress(owner, rental.lessor) && (every || sameAddress(approved, rentals)));
}

/**
 * ACCEPT_RENTAL_LISTING_REQUEST: rent a LAND or an estate for one of its periods, paying MANA on
 * Ethereum. Asks for a MANA allowance to the Rentals contract only when the current one is short,
 * binds an estate rental to the registry's fingerprint of the parcels the page shows, and waits for the
 * index to show the rental as executed. A listing for another LAND is refused first of all. One its lessor cancelled, one
 * whose LAND the Rentals contract can't take, or an Estate with other parcels, or none, is refused before the allowance is
 * asked for, again right before each approval prompt, as the approval may wait behind another one, and again after it, as
 * it can take minutes. The listing must not have expired at any wallet step either, and then nothing more is asked for.
 * With `stopBeforeRent` it stops after that last read, with no rental asked for; with `rentOnly` it asks for no approval.
 */
export async function acceptRentalListing(input: AcceptRentalInput & { stopBeforeRent: true }): Promise<RentReady>;
export async function acceptRentalListing(input: AcceptRentalInput & { stopBeforeRent?: false }): Promise<{ txHash: string; rental: RentalListing }>;
export async function acceptRentalListing(input: AcceptRentalInput): Promise<{ txHash: string; rental: RentalListing } | RentReady> {
  const { provider, asset, rental } = input;
  if (!asset.openRentalId) throw new Error("The provided NFT does not have an open rental");
  const period = rental.periods[input.periodIndex];
  if (!period) throw new RentalInputError("Select a rental period");
  const cost = pricePerRent(period);
  if (cost > input.agreedWei) throw new RentalInputError("The rental price changed. Review it before renting.");
  if (parseManaWei(cost) === null) throw new RentalInputError("This LAND can't be rented: its price is too large.");
  const network = landNetwork(asset.chainId);
  const category = landCategoryOf(asset.contractAddress);
  if (!category) throw new RentalInputError("Only LAND and estates can be rented");
  // The checks below read the asset and the contract rents what the listing says: both have to be the same LAND.
  if (rental.chainId !== asset.chainId || !sameAddress(rental.contractAddress, asset.contractAddress) || BigInt(rental.tokenId) !== BigInt(asset.tokenId))
    throw new RentalUnavailableError("This listing is for another LAND. Reload the page to see it as it is now. Nothing was sent.");
  await requireChain(provider, asset.chainId);
  const reader = input.reader ?? rpcReader(asset.chainId);
  const rentable = async (unsent: string): Promise<Hex> => {
    const [signed, takes] = await Promise.all([stillSigned(reader, rental), rentalsCanTake(reader, rental)]);
    if (!signed) throw new RentalUnavailableError(`${LISTING_ENDED} ${unsent}`);
    if (!takes) throw new RentalUnavailableError(`${NOT_TAKEN} ${unsent}`);
    if (category.category !== "estate") return ZERO_FINGERPRINT;
    const parcels = input.parcels ?? [];
    if (parcels.length === 0) throw new RentalUnavailableError(`This Estate has no parcels, so there is no land to rent. ${unsent}`);
    const held = await readEstateAsShown(reader, asset.contractAddress, asset.tokenId, parcels);
    if (!held.asShown) throw new RentalUnavailableError(`This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now. ${unsent}`);
    return held.fingerprint;
  };
  const now = input.now ?? Date.now;
  const listed = () => now() < rental.expiration;
  // Read right before each wallet prompt, as the review is.
  const review = liveWhile(input.review, listed);
  // The listing's own expiry, not the tenant closing the review.
  const lapsed = (e: unknown) => e instanceof ReviewEndedError && input.review.live() && !listed();
  const expired = (e: unknown, unsent: string) => {
    if (lapsed(e)) return new RentalUnavailableError(`${LISTING_EXPIRED} ${unsent}`);
    // An approval that the expiry stopped after its clearing still says so itself; it holds the expiry, not a review's end.
    if (e instanceof AllowanceClearedError && lapsed(e.cause)) return new AllowanceClearedError(new RentalUnavailableError(`${LISTING_EXPIRED} Nothing was sent.`));
    return e;
  };
  const stays = AUTHORIZATION_STAYS;
  // Nothing sent yet by this call, but an earlier one's approval stays.
  const before = input.approvedBefore ? stays : "Nothing was sent.";
  await rentable(before);
  // The approval is one decision at a time, but not the spending after it: two rentals at once may both find the allowance
  // covers them, and the second's acceptListing reverts once the first spent it.
  const approval = await ensureAllowance(provider, {
    chainId: asset.chainId,
    token: network.mana,
    owner: input.account,
    spender: network.rentals,
    required: cost,
    reader: input.reader,
    onStage: input.onStage,
    wait: input.wait,
    review,
    beforePrompt: async () => {
      await Promise.all([rentable(before), refuseReported(asset)]);
    },
    askNone: input.rentOnly,
  }).catch((e: unknown) => {
    // An approval that stopped after clearing an earlier one says so itself (AllowanceClearedError).
    throw expired(e, before);
  });
  if (approval) input.onApproved?.();
  const unsent = approval || input.approvedBefore ? stays : "The rental wasn't sent.";
  const fingerprint = await rentable(unsent);
  if (input.stopBeforeRent) {
    // A listing that expired while its approval confirmed can't be rented: it says so now, not once Rent is pressed.
    if (!listed()) throw new RentalUnavailableError(`${LISTING_EXPIRED} ${unsent}`);
    return { stopped: true, approval };
  }
  const data = encodeCall(rentalsAbi, "acceptListing", [listingTuple(rental), input.operator, BigInt(input.periodIndex), BigInt(period.maxDays), fingerprint]);
  const hash = await send({ ...input, review }, data).catch((e: unknown) => {
    throw expired(e, unsent);
  });
  input.onStage?.("indexing", hash);
  const updated = await waitUntilRentalChangesStatus(asset.openRentalId, "executed", { client: input.client, ...input.poll });
  return { txHash: hash, rental: updated };
}
