// What an email account buys on Ethereum, from what the item page already holds for a browser wallet: a legacy order
// (an L1 resale, a LAND parcel, an Estate with the fingerprint read on open), a signed trade, or a NAME. Beside them, the
// two things its own offers take, the approval they share and a cancel, a token it gives away, and the actions of `actions.ts`. From each come the
// venue the guard checks (`@shop/market/lib/sendIntent`), the key its records are kept under, and the reads that tell,
// before anything is sent, whether the venue would still sell: a cause is given only on positive evidence.
import { keccak256, parseAbi, type Abi, type Hex } from "viem";

import type { ShopEthereumItem, ShopEthereumRefusal, ShopEthereumStep } from "@dcl/one-ui";
import { withCapHeadroom, type ManaWei } from "@shop/model/money";
import { landNetwork } from "@shop/land/contracts";
import { RENTALS_ABI } from "@shop/land/rentalsAbi";
import { generateECDSASignatureWithValidV } from "@shop/land/rentalTerms";
import type { RentalListing } from "@catalyst-api/market/RentalListing";
import { ASSET_TYPE, ZERO_ADDRESS } from "@shop/market/lib/intentParts";
import { ERC20_ABI, ERC721_ABI, latestOffChainMarketplace, LEGACY_MARKETPLACE, manaToken, marketplaceForTrade } from "@shop/market/lib/contracts";
import { ensRegistryAbi, nameRecordOf, registrarAbi } from "@shop/names/name";
import { actionCall, type EthereumAction, type RentedAsset } from "@shop/market/lib/ethereumActions";
import { estateIn, type GasRules } from "@shop/market/lib/gasLimits";
import { gasLimitsOf, OFFERS_CEILING, orderIdOf, rentAmount, type EthereumChainId, type EthereumPurchaseIntent, type EthereumVenue, type OnChainTrade } from "@shop/market/lib/sendIntent";
import { tradeSignatureKeys } from "@shop/market/lib/signatureKeys";
import { seenThrough } from "@web-core/shop-rpc";
import { onChainTrade, TRADE_ASSET, type Trade } from "../lib/trades";
import { actionKey, actionProves, actionState, actionStep, isActionAlone } from "./actions";
import { blockTime, callAt, codeAt, gasRulesAt, isRevert, onceBlockIsThere, RPC_DEADLINE_MS, type Sleep } from "./chain";
import { DeadlineError, withDeadline } from "./deadline";
import { onChain, type SendRecord } from "./records";

export { tradeSignatureKeys };

/** A legacy order as the item page holds it. `id`: its marketplace's, or only a name the catalog gives it. */
export type LegacyOrderInput = { id?: string | null; contractAddress: string; tokenId: string; price: string; chainId: number; marketplaceAddress?: string | null };

export type EthereumPurchase =
  /** `fingerprint`: an Estate's, read when its dialog opened (`readEstateAsShown`); none for anything else. */
  | { kind: "legacy"; order: LegacyOrderInput; fingerprint?: Hex | null; item: ShopEthereumItem }
  /** `manaQuote`: the node's MANA quote for a USD-pegged trade, as the page holds it. */
  | { kind: "trade"; trade: Trade; manaQuote?: ManaWei | null; item: ShopEthereumItem }
  | { kind: "name"; name: string; item: ShopEthereumItem }
  /**
   * A token's purchase known only from the records this browser keeps of it, by their `key` (`keptPurchase`): its listing
   * is gone, or can't be read. It is followed to its end, never reviewed or sent.
   */
  | { kind: "kept"; key: string; item: ShopEthereumItem }
  /**
   * The approval an offer needs before it is signed. `open`: what the account's other open offers on the newest marketplace
   * take; `price`: this one, 0n to cover the open ones again. It is the same one for the account whatever the offer is for.
   * `token`: what this one is for, asked about before each step is paid; none when it only covers the open ones.
   */
  | { kind: "offer"; chainId: number; open: bigint; price: bigint; token?: { contractAddress: string; tokenId: string }; item: ShopEthereumItem }
  /** Cancels an offer the account signed, on the marketplace it was signed for. */
  | { kind: "cancel"; trade: Trade; item: ShopEthereumItem }
  /**
   * Gives a token of the account's to `to`, for good. `fingerprint`: an Estate's, read with the parcels its screen shows
   * (`readEstateAsShown`); none for anything else, nor for one only followed from its records. Another recipient is another
   * purchase: nothing changes who this one is for.
   */
  | { kind: "transfer"; chainId: number; contractAddress: string; tokenId: string; to: string; fingerprint?: Hex | null; item: ShopEthereumItem }
  /** One of `ethereumActions.ts`, with what its page showed. `token`: what a permission is given for, asked about before it is paid. */
  | { kind: "action"; chainId: number; action: EthereumAction; token?: { contractAddress: string; tokenId: string }; item: ShopEthereumItem }
  /**
   * Rents a LAND or an Estate from its listing, for `days` of its period `index`. `operator`: who may deploy to it meanwhile,
   * the account by default. `fingerprint` and `parcels`: an Estate's, read with the parcels its screen shows
   * (`readEstateAsShown`); none for LAND, nor for one only followed from its records.
   */
  | { kind: "rent"; rental: RentalListing; index: number; days: number; operator?: string; fingerprint?: Hex | null; parcels?: number; item: ShopEthereumItem };

/** The chain a purchase settles on. */
export function purchaseChain(purchase: EthereumPurchase, buildChainId: EthereumChainId): number {
  switch (purchase.kind) {
    case "legacy":
      return purchase.order.chainId;
    case "trade":
      return purchase.trade.chainId;
    case "name":
      return buildChainId;
    case "kept":
      return Number(purchase.key.split(":")[0]);
    case "offer":
      return purchase.chainId;
    case "cancel":
      return purchase.trade.chainId;
    case "transfer":
    case "action":
      return purchase.chainId;
    case "rent":
      return purchase.rental.chainId;
  }
}

/** The one spelling of a purchase's key, from the page's purchase or from the intent's venue. */
const keyOf = {
  legacy: (chain: number, nft: string, tokenId: string) => `${chain}:legacy:${nft.toLowerCase()}:${decimalTokenId(tokenId)}`,
  trade: (chain: number, marketplace: string, signature: Hex) => `${chain}:trade:${marketplace.toLowerCase()}:${keccak256(signature)}`,
  name: (chain: number, name: string) => `${chain}:name:${name.toLowerCase()}`,
  offer: (chain: number, marketplace: string) => `${chain}:offer:${marketplace.toLowerCase()}`,
  cancel: (chain: number, marketplace: string, signature: Hex) => `${chain}:cancel:${marketplace.toLowerCase()}:${keccak256(signature)}`,
  transfer: (chain: number, contract: string, tokenId: string, to: string) => `${chain}:transfer:${tokenOf(contract, tokenId)}:${to.toLowerCase()}`,
  action: (chain: number, action: EthereumAction) => `${chain}:${actionKey(action)}`,
  rent: (chain: number, contract: string, tokenId: string) => `${chain}:rent:${tokenOf(contract, tokenId)}`,
};

/** A rent's key: one per LAND or Estate, whatever listing or period it takes. */
export const rentKey = (chain: number, contract: string, tokenId: string): string => keyOf.rent(chain, contract, tokenId);

/** Whether `purchase` rents a LAND or an Estate: one reviewed here, or one followed from its records alone after a reload. */
export const isRent = (purchase: EthereumPurchase): boolean => purchase.kind === "rent" || (purchase.kind === "kept" && purchase.key.split(":")[1] === "rent");

/**
 * What a rent sends, beyond its LAND: the listing as its lessor signed it, the period and days, the operator and an Estate's
 * fingerprint. Two rents of one LAND share a store (`rentKey`), so one that differs in these is another rent.
 */
export const rentTerms = (purchase: Extract<EthereumPurchase, { kind: "rent" }>): string =>
  JSON.stringify([purchase.rental.id, purchase.rental.signature, purchase.rental.nonces, purchase.index, purchase.days, purchase.operator?.toLowerCase() ?? null, purchase.fingerprint ?? null]);

/** Whether a key is a cancel's, or an action's like it. It takes no MANA, so it waits for no purchase and none waits for it. */
export const waitsForNobody = (key: string): boolean => /^\d+:cancel:/.test(key) || isActionAlone(key);

/** The recipient a transfer's key names; null for any other key. */
const recipientOf = (key: string): string | null => /^\d+:transfer:0x[0-9a-f]{40}:\d+:(0x[0-9a-f]{40})$/.exec(key)?.[1] ?? null;

/** The token a transfer's key is for, whoever it goes to (`<chain>:transfer:<contract>:<id>:`); null for any other key. */
export const transferredToken = (key: string): string | null => /^(\d+:transfer:0x[0-9a-f]{40}:\d+:)0x[0-9a-f]{40}$/.exec(key)?.[1] ?? null;

/** The token a key's send takes out of the account, given or sold to an offer (`<chain>:<contract>:<id>`); null for any other key. */
export function leavingToken(key: string): string | null {
  const found = /^(\d+):(?:transfer|action:acceptOffer:0x[0-9a-f]{40}):(0x[0-9a-f]{40}:\d+):0x[0-9a-f]+$/.exec(key);
  return found && `${found[1]}:${found[2]}`;
}

/** The account's acceptances of any offer for one token in its records, the newest first: a record doesn't say whose offer it was. */
export function acceptancesOf(records: readonly SendRecord[], chainId: number, contract: string, tokenId: string): SendRecord[] {
  const token = `${chainId}:${tokenOf(contract, tokenId)}`;
  return records.filter((r) => /^\d+:action:acceptOffer:/.test(r.purchase) && leavingToken(r.purchase) === token).sort((a, b) => b.sentAt - a.sentAt);
}

/** Whether two purchases both take the same token out of the account: once one is mined, the other reverts. */
export const rivals = (one: string, other: string): boolean => one !== other && leavingToken(one) !== null && leavingToken(one) === leavingToken(other);

/** The account's transfers of one token in its records, each with who it was for. */
export function transfersOf(records: readonly SendRecord[], chainId: number, contract: string, tokenId: string): { record: SendRecord; to: string }[] {
  const all = `${chainId}:transfer:${tokenOf(contract, tokenId)}:`;
  return records.flatMap((record) => {
    const to = record.purchase.startsWith(all) ? recipientOf(record.purchase) : null;
    return to === null ? [] : [{ record, to }];
  });
}

/** The key a purchase's records and state are kept under: the same item bought again is the same purchase. */
export function purchaseKey(purchase: EthereumPurchase, buildChainId: EthereumChainId): string {
  const chain = purchaseChain(purchase, buildChainId);
  switch (purchase.kind) {
    case "legacy":
      return keyOf.legacy(chain, purchase.order.contractAddress, purchase.order.tokenId);
    case "trade":
      return keyOf.trade(chain, purchase.trade.contract, purchase.trade.signature as Hex);
    case "name":
      return keyOf.name(chain, purchase.name);
    case "kept":
      return purchase.key;
    case "offer":
      return keyOf.offer(chain, latestOffChainMarketplace(chain as EthereumChainId).address);
    case "cancel":
      return keyOf.cancel(chain, purchase.trade.contract, purchase.trade.signature as Hex);
    case "transfer":
      return keyOf.transfer(chain, purchase.contractAddress, purchase.tokenId, purchase.to);
    case "action":
      return keyOf.action(chain, purchase.action);
    case "rent":
      return keyOf.rent(chain, purchase.rental.contractAddress, purchase.rental.tokenId);
  }
}

/** A token as a trade's record names it (`SendRecord.token`), in one spelling: the trade's key has only its signature. */
const tokenOf = (contract: string, tokenId: string) => `${contract.toLowerCase()}:${decimalTokenId(tokenId)}`;

/** What a record of `venue`'s purchase says of its token beyond its key. */
export const recordToken = (venue: EthereumVenue): { token?: string } => (venue.kind === "trade" ? { token: tokenOf(venue.nft.contract, venue.nft.tokenId.toString()) } : {});

/** Whether a record is of a purchase of this token on `chainId`, by an order or a trade. */
export function isOfToken(record: SendRecord, chainId: EthereumChainId, contract: string, tokenId: string): boolean {
  return record.purchase === keyOf.legacy(chainId, contract, tokenId) || (record.token === tokenOf(contract, tokenId) && onChain(record, chainId));
}

/** The same key from a confirmed intent, as the sender finds the purchase's records. */
export function intentPurchaseKey({ chainId, venue }: Pick<EthereumPurchaseIntent, "chainId" | "venue">): string {
  switch (venue.kind) {
    case "legacy":
      return keyOf.legacy(chainId, venue.nft, venue.tokenId.toString());
    case "trade":
      return keyOf.trade(chainId, venue.marketplace, venue.trade.signature);
    case "name":
      return keyOf.name(chainId, venue.name);
    case "offer":
      return keyOf.offer(chainId, venue.marketplace);
    case "cancel":
      return keyOf.cancel(chainId, venue.marketplace, venue.trade.signature);
    case "transfer":
      return keyOf.transfer(chainId, venue.contract, venue.tokenId.toString(), venue.to);
    case "action":
      return keyOf.action(chainId, venue.action);
    case "rent":
      return keyOf.rent(chainId, venue.listing.contractAddress, venue.listing.tokenId.toString());
  }
}

/** What a rent's record keeps beyond its key: the listing's signer and nonces, and the time of the block its review read (C5). */
export function recordRent({ venue, clock }: Pick<EthereumPurchaseIntent, "venue" | "clock">): Pick<SendRecord, "signer" | "nonces" | "days" | "pinnedAt"> {
  if (venue.kind !== "rent" || clock === null) return {};
  return { signer: venue.listing.signer.toLowerCase(), nonces: venue.listing.indexes.map((n) => n.toString()), days: venue.days.toString(), pinnedAt: clock.chain.toString() };
}

const RENT_CAUSES: ReadonlySet<ShopEthereumRefusal> = new Set<ShopEthereumRefusal>(["sold", "listing-ended", "estate-empty", "estate-changed", "already-rented", "reserved"]);

const TRANSFER_CAUSES: ReadonlySet<ShopEthereumRefusal> = new Set<ShopEthereumRefusal>(["moved", "cannot-receive", "too-many-tries", "decentraland-contract", "estate-empty", "estate-changed", "record-moved"]);

/** A cause fits its step: a listing's for a purchase, the NAME's for a registration, an acceptance for a cancel, its own for a transfer or an action. */
export function pairedCause(cause: ShopEthereumRefusal | null, venue: EthereumVenue): ShopEthereumRefusal | null {
  if (cause === null) return null;
  if (venue.kind === "name") return cause === "name-taken" ? cause : null;
  if (venue.kind === "cancel") return cause === "accepted" ? cause : null;
  if (venue.kind === "transfer") return TRANSFER_CAUSES.has(cause) ? cause : null;
  if (venue.kind === "action") return actionProves(venue.action, cause) ? cause : null;
  if (venue.kind === "rent") return RENT_CAUSES.has(cause) ? cause : null;
  return cause === "sold" || cause === "listing-ended" || cause === "not-selling" ? cause : null;
}

/**
 * A token id as the purchase key writes it, in decimal with no leading zeros, as the venue's `bigint` prints: the
 * page's spelling and the intent's then name the same purchase. One that is no decimal is kept as given (it has no
 * venue, so nothing is sent for it).
 */
export function decimalTokenId(id: string): string {
  return /^\d+$/.test(id) ? BigInt(id).toString() : id;
}

/** The step names the screens use: a NAME's own step is its registration, a cancel's the cancel, a transfer's the transfer, after a NAME's record. */
export function screenStep(purchase: EthereumPurchase, step: "approve" | "buy"): ShopEthereumStep {
  if (step === "approve") return purchase.kind === "transfer" ? "record" : "approve";
  if (purchase.kind === "action") return actionStep(purchase.action);
  if (isRent(purchase)) return "rent";
  return purchase.kind === "name" ? "register" : purchase.kind === "cancel" || purchase.kind === "transfer" ? purchase.kind : "buy";
}

/** Who takes the MANA once it is allowed, as the approve step names it. */
export function spenderLabel(purchase: EthereumPurchase): string {
  return purchase.kind === "name" ? "the NAMEs contract" : isRent(purchase) ? "the Rentals contract" : "the Marketplace";
}

/** The MANA a USD-pegged trade may take: the node's quote with the cap headroom the browser-wallet path allows. */
export const USD_PEGGED_HEADROOM_PCT = 105;

/** Whether a purchase of this kind buys a token from whoever has it on sale. */
export const sellsToken = (kind: EthereumPurchase["kind"] | EthereumVenue["kind"]): boolean => kind === "legacy" || kind === "trade";

/**
 * The oldest block a purchase may be read at, `floor` for most. A sale is read at none older than any this page saw: a node
 * that lags would tell what the seller allowed before they turned it off.
 */
export const saleFloor = (kind: EthereumPurchase["kind"] | EthereumVenue["kind"], chainId: EthereumChainId, floor: bigint): bigint => {
  const seen = sellsToken(kind) ? seenThrough(chainId) : 0n;
  return seen > floor ? seen : floor;
};

/** Whether what was read at `block` for a purchase of this kind can still be told: no newer block was seen since, for a sale. */
export const readsStand = (kind: EthereumPurchase["kind"] | EthereumVenue["kind"], chainId: EthereumChainId, block: bigint): boolean => saleFloor(kind, chainId, block) === block;

/**
 * The venue the guard checks, or null when the purchase can't be bought from here (another chain, a contract outside
 * the book, a USD-pegged trade without a quote, an Estate without its fingerprint, one known only from its records).
 * Built from the purchase and the account alone: nothing is read.
 */
export function venueOf(purchase: EthereumPurchase, account: string, chainId: EthereumChainId): EthereumVenue | null {
  if (purchaseChain(purchase, chainId) !== chainId) return null;
  switch (purchase.kind) {
    case "legacy": {
      const book = LEGACY_MARKETPLACE[chainId];
      const named = purchase.order.marketplaceAddress?.toLowerCase();
      if (!book || (named && named !== book.address.toLowerCase()) || !/^\d+$/.test(purchase.order.tokenId) || !/^\d+$/.test(purchase.order.price)) return null;
      const estate = purchase.order.contractAddress.toLowerCase() === landNetwork(chainId).estate.toLowerCase();
      const fingerprint = estate ? (purchase.fingerprint ?? null) : null;
      if (estate && fingerprint === null) return null;
      const id = orderIdOf(purchase.order.id);
      return {
        kind: "legacy",
        marketplace: book.address.toLowerCase(),
        nft: purchase.order.contractAddress.toLowerCase(),
        tokenId: BigInt(purchase.order.tokenId),
        price: BigInt(purchase.order.price),
        fingerprint,
        ...(id === null ? {} : { order: { id } }),
      };
    }
    case "trade":
      return tradeVenue(purchase, account, chainId);
    case "name":
      return { kind: "name", controller: landNetwork(chainId).nameController.toLowerCase(), name: purchase.name };
    case "kept":
      return null;
    case "offer": {
      const total = purchase.open + purchase.price;
      if (purchase.open < 0n || purchase.price < 0n || total <= 0n || total > OFFERS_CEILING) return null;
      if (purchase.token && !/^\d+$/.test(purchase.token.tokenId)) return null;
      return {
        kind: "offer",
        marketplace: latestOffChainMarketplace(chainId).address.toLowerCase(),
        open: purchase.open,
        price: purchase.price,
        ...namedToken(purchase.token),
      };
    }
    case "cancel":
      return cancelVenue(purchase.trade, account, chainId);
    case "transfer": {
      if (!/^\d+$/.test(purchase.tokenId)) return null;
      const contract = purchase.contractAddress.toLowerCase();
      const estate = contract === landNetwork(chainId).estate.toLowerCase();
      const fingerprint = estate ? (purchase.fingerprint ?? null) : null;
      if (estate && fingerprint === null) return null;
      // Whether the recipient has a NAME's record already is the chain's to say (`venueState`).
      const record = contract === landNetwork(chainId).nameRegistrar.toLowerCase();
      return { kind: "transfer", contract, tokenId: BigInt(purchase.tokenId), to: purchase.to.toLowerCase(), fingerprint, record };
    }
    case "action":
      if (purchase.token && !/^\d+$/.test(purchase.token.tokenId)) return null;
      return isAllowedAction(purchase.action, account, chainId) ? { kind: "action", action: purchase.action, ...namedToken(purchase.token) } : null;
    case "rent":
      return rentVenue(purchase, account, chainId);
  }
}

/** The token an approval or a permission is for, as its venue carries it. */
const namedToken = (token: { contractAddress: string; tokenId: string } | undefined) => (token ? { token: { contract: token.contractAddress.toLowerCase(), tokenId: BigInt(token.tokenId) } } : {});

/** Whether the guard would let the account send `action`: asked first, so a page never reviews one it would refuse. */
function isAllowedAction(action: EthereumAction, account: string, chainId: EthereumChainId): boolean {
  try {
    actionCall(action, chainId, account.toLowerCase());
    return true;
  } catch {
    return false;
  }
}

/** A rent's venue; null for a listing that isn't LAND's, an Estate without what its screen read, or amounts that are no numbers. */
function rentVenue(purchase: Extract<EthereumPurchase, { kind: "rent" }>, account: string, chainId: EthereumChainId): EthereumVenue | null {
  try {
    const { rental } = purchase;
    const net = landNetwork(chainId);
    const contract = rental.contractAddress.toLowerCase();
    const estate = contract === net.estate.toLowerCase();
    if ((!estate && contract !== net.land.toLowerCase()) || !rental.lessor || rental.nonces.length !== 3) return null;
    // A listing signed for another Rentals contract can't be accepted by this one.
    if (rental.rentalContractAddress.toLowerCase() !== net.rentals.toLowerCase()) return null;
    const fingerprint = estate ? (purchase.fingerprint ?? null) : ZERO_WORD;
    const parcels = estate ? (purchase.parcels ?? 0) : 0;
    if (fingerprint === null || (estate && parcels < 1)) return null;
    const listing = {
      signer: rental.lessor.toLowerCase() as Hex,
      contractAddress: contract as Hex,
      tokenId: BigInt(rental.tokenId),
      expiration: BigInt(Math.trunc(rental.expiration / 1000)),
      indexes: rental.nonces.map((n) => BigInt(n)) as unknown as readonly [bigint, bigint, bigint],
      pricePerDay: rental.periods.map((p) => BigInt(p.pricePerDay)),
      maxDays: rental.periods.map((p) => BigInt(p.maxDays)),
      minDays: rental.periods.map((p) => BigInt(p.minDays)),
      target: (rental.target || ZERO_ADDRESS).toLowerCase() as Hex,
      signature: generateECDSASignatureWithValidV(rental.signature) as Hex,
    };
    const index = BigInt(purchase.index);
    const days = BigInt(purchase.days);
    const price = rentAmount({ listing, index, days });
    if (price === null) return null;
    return { kind: "rent", rentals: net.rentals.toLowerCase(), listing, operator: (purchase.operator ?? account).toLowerCase(), index, days, price, fingerprint, parcels: BigInt(parcels) };
  } catch {
    return null;
  }
}

/** The fingerprint a LAND's rent carries: only an Estate has one. */
const ZERO_WORD = `0x${"00".repeat(32)}` as Hex;

/** A signed trade's venue; null too when its amounts or its token id are no numbers. */
function tradeVenue(purchase: Extract<EthereumPurchase, { kind: "trade" }>, account: string, chainId: EthereumChainId): EthereumVenue | null {
  try {
    const market = marketplaceForTrade({ contract: purchase.trade.contract, chainId });
    const sent = purchase.trade.sent[0];
    const leg = purchase.trade.received[0];
    if (!market || !sent || sent.assetType !== TRADE_ASSET.ERC721 || !leg || !("amount" in leg)) return null;
    let manaCap: bigint;
    if (leg.assetType === TRADE_ASSET.ERC20) manaCap = BigInt(leg.amount);
    else {
      const quote = purchase.manaQuote ?? null;
      const capped = quote === null ? null : withCapHeadroom(quote, USD_PEGGED_HEADROOM_PCT);
      if (capped === null) return null;
      manaCap = capped;
    }
    const trade = onChainTrade(purchase.trade, account) as unknown as OnChainTrade;
    return { kind: "trade", marketplace: market.address.toLowerCase(), nft: { contract: sent.contractAddress.toLowerCase(), tokenId: BigInt(sent.tokenId) }, trade, manaCap };
  } catch {
    return null;
  }
}

/** The cancel of an offer the account signed; null for a trade on no marketplace of the book, or whose amounts are no numbers. */
function cancelVenue(trade: Trade, account: string, chainId: EthereumChainId): EthereumVenue | null {
  try {
    const market = marketplaceForTrade({ contract: trade.contract, chainId });
    return market && { kind: "cancel", marketplace: market.address.toLowerCase(), trade: onChainTrade(trade, account) as unknown as OnChainTrade };
  } catch {
    return null;
  }
}

const ESTATE_REGISTRY_ABI = parseAbi([
  "function verifyFingerprint(uint256 estateId, bytes fingerprint) view returns (bool)",
  "function getEstateSize(uint256 estateId) view returns (uint256)",
]);

/**
 * The most gas each step of `venue` may carry, by what `block` says alone: the rules its chain runs, and how many parcels an
 * Estate it buys or rents has. The page asks it for its review, and the sender again for itself before it signs. Throws when
 * the parcels can't be read.
 */
export async function gasLimitsAt(venue: EthereumVenue, chainId: EthereumChainId, block: bigint, sleep: Sleep): Promise<{ approve: bigint; buy: bigint; rules: GasRules }> {
  const estate = estateIn(venue, chainId);
  const [rules, parcels] = await Promise.all([
    gasRulesAt(chainId, block, sleep),
    estate && (onceBlockIsThere(() => callAt(chainId, block, { address: estate.contract, abi: ESTATE_REGISTRY_ABI, functionName: "getEstateSize", args: [estate.tokenId] }), sleep) as Promise<bigint>),
  ]);
  return { ...gasLimitsOf(venue, rules, parcels), rules };
}

const LEGACY_ORDER_ABI = parseAbi([
  "function orderByAssetId(address nftAddress, uint256 assetId) view returns (bytes32 id, address seller, address nftAddress, uint256 price, uint256 expiresAt)",
]);
const TRADES_STATE_ABI = parseAbi([
  "function paused() view returns (bool)",
  "function cancelledSignatures(bytes32) view returns (bool)",
  "function signatureUses(bytes32) view returns (uint256)",
  "function contractSignatureIndex() view returns (uint256)",
  "function signerSignatureIndex(address) view returns (uint256)",
]);

type ReadAt = (call: { address: string; abi: Abi; functionName: string; args?: readonly unknown[] }) => Promise<unknown>;

/** Who controls the ENS record of the NAME `tokenId` of `registrar`, at the block `at` reads. */
async function nameController(at: ReadAt, registrar: string, tokenId: bigint): Promise<string> {
  const read = (functionName: "registry" | "domainNameHash") => at({ address: registrar, abi: registrarAbi, functionName, args: [] });
  const [registry, domain] = (await Promise.all([read("registry"), read("domainNameHash")])) as readonly [Hex, Hex];
  return ((await at({ address: registry, abi: ensRegistryAbi, functionName: "owner", args: [nameRecordOf(domain, tokenId)] })) as string).toLowerCase();
}

/** Whether `to` controls the ENS record of the NAME `tokenId` of `registrar` at `block`; null when that can't be read. */
export async function recordIsWith(registrar: string, tokenId: bigint, to: string, chainId: EthereumChainId, block: bigint, sleep: Sleep): Promise<boolean | null> {
  const at: ReadAt = (call) => onceBlockIsThere(() => callAt(chainId, block, call as never), sleep);
  try {
    return (await nameController(at, registrar.toLowerCase(), tokenId)) === to.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Whether the venue would still sell at `block`, apart from the allowance: `live`, or `ended` with the cause the reads
 * prove (null when they prove the listing can't be bought but not why), or `unknown` when a read failed. A cause names
 * only what the chain shows: `sold` when a trade's uses are spent, `listing-ended` when the listing is gone, cancelled,
 * expired, repriced or its seller no longer holds the token (or an Estate no longer has the composition reviewed),
 * `name-taken` when the registrar no longer has the NAME, `accepted` when the offer to cancel was. For a transfer: `moved`
 * when the token isn't the account's, `estate-empty` when it is an Estate with no parcels, which its registry moves for
 * nobody, `estate-changed` when its parcels aren't the ones reviewed (the registry would give away whatever it holds).
 * `over`: an offer that can't be accepted any more as it is (cancelled already, or run out), so there is nothing to cancel,
 * or a token its recipient already has. What runs out does by
 * the time of `block`, never by this device's clock: one that runs ahead would end a listing that still sells, or call over
 * an offer that can still be accepted. `time`: that time, for a live trade's intent (`ChainClock`). `given`: for a NAME's
 * transfer, whether its recipient already controls its ENS record. `needs`: every read answered, and all that an offer's acceptance
 * lacks is the marketplace's permission over the collection. `order`: the one a legacy marketplace has for the token.
 */
export type VenueState = { kind: "live"; time?: bigint; given?: boolean; order?: { id: Hex; seller: string } } | { kind: "ended"; cause: ShopEthereumRefusal | null } | { kind: "over" } | { kind: "unknown"; needs?: "permission" };

export async function venueState(venue: EthereumVenue, account: string, chainId: EthereumChainId, block: bigint, sleep: Sleep, opts: RentFacts = {}): Promise<VenueState> {
  // Any of the nodes behind the RPC may answer, and one that lags doesn't have the block yet.
  const at = (call: { address: string; abi: Abi; functionName: string; args?: readonly unknown[] }) => onceBlockIsThere(() => callAt(chainId, block, call as never), sleep);
  const timeOf = () => onceBlockIsThere(() => blockTime(chainId, block), sleep);
  try {
    switch (venue.kind) {
      case "legacy": {
        const [order, time] = await Promise.all([at({ address: venue.marketplace, abi: LEGACY_ORDER_ABI, functionName: "orderByAssetId", args: [venue.nft, venue.tokenId] }), timeOf()]);
        const [id, seller, , price, expiresAt] = order as readonly [Hex, string, string, bigint, bigint];
        if (/^0x0{40}$/i.test(seller) || price !== venue.price || expiresAt <= time) return { kind: "ended", cause: "listing-ended" };
        // Another order took the place of the one reviewed, at the same price.
        if (venue.order && (id.toLowerCase() !== venue.order.id || (venue.order.seller !== undefined && seller.toLowerCase() !== venue.order.seller))) return { kind: "ended", cause: "listing-ended" };
        const live = { kind: "live" as const, order: { id: id.toLowerCase() as Hex, seller: seller.toLowerCase() } };
        const owner = (await at({ address: venue.nft, abi: ERC721_ABI, functionName: "ownerOf", args: [venue.tokenId] })) as string;
        if (owner.toLowerCase() !== seller.toLowerCase()) return { kind: "ended", cause: "listing-ended" };
        if (!(await mayTake({ chainId, block, sleep }, { contract: venue.nft, tokenId: venue.tokenId, owner, operator: venue.marketplace }))) return { kind: "ended", cause: "not-selling" };
        if (venue.fingerprint === null) return live;
        const same = (await at({ address: venue.nft, abi: ESTATE_REGISTRY_ABI, functionName: "verifyFingerprint", args: [venue.tokenId, venue.fingerprint] })) as boolean;
        return same ? live : { kind: "ended", cause: "listing-ended" };
      }
      case "trade": {
        const trade = venue.trade;
        const keys = tradeSignatureKeys(trade, venue.marketplace, chainId);
        const read = (functionName: "paused" | "contractSignatureIndex") => at({ address: venue.marketplace, abi: TRADES_STATE_ABI, functionName });
        const slot = (functionName: "cancelledSignatures" | "signatureUses") =>
          Promise.all(keys.map((key) => at({ address: venue.marketplace, abi: TRADES_STATE_ABI, functionName, args: [key] })));
        // An Estate still holds what its seller signed for: the marketplace refuses it otherwise.
        const whole =
          venue.nft.contract.toLowerCase() === landNetwork(chainId).estate.toLowerCase()
            ? at({ address: venue.nft.contract, abi: ESTATE_REGISTRY_ABI, functionName: "verifyFingerprint", args: [venue.nft.tokenId, trade.sent[0]!.extra] })
            : true;
        const [paused, cancelled, uses, contractIndex, signerIndex, owner, same, time] = (await Promise.all([
          read("paused"),
          slot("cancelledSignatures"),
          slot("signatureUses"),
          read("contractSignatureIndex"),
          at({ address: venue.marketplace, abi: TRADES_STATE_ABI, functionName: "signerSignatureIndex", args: [trade.signer] }),
          at({ address: venue.nft.contract, abi: ERC721_ABI, functionName: "ownerOf", args: [venue.nft.tokenId] }),
          whole,
          timeOf(),
        ])) as readonly [boolean, readonly boolean[], readonly bigint[], bigint, bigint, string, boolean, bigint];
        if (uses.some((used) => used >= trade.checks.uses)) return { kind: "ended", cause: "sold" };
        if (cancelled.some(Boolean) || contractIndex !== trade.checks.contractSignatureIndex || signerIndex !== trade.checks.signerSignatureIndex) {
          return { kind: "ended", cause: "listing-ended" };
        }
        if (trade.checks.expiration <= time || owner.toLowerCase() !== trade.signer.toLowerCase() || !same) return { kind: "ended", cause: "listing-ended" };
        if (!(await mayTake({ chainId, block, sleep }, { contract: venue.nft.contract, tokenId: venue.nft.tokenId, owner, operator: venue.marketplace }))) return { kind: "ended", cause: "not-selling" };
        // A paused venue can't sell now, which says nothing of the listing itself.
        return paused ? { kind: "ended", cause: null } : { kind: "live", time };
      }
      case "name": {
        const registrar = landNetwork(chainId).nameRegistrar;
        const available = (await at({ address: registrar, abi: registrarAbi, functionName: "available", args: [venue.name] })) as boolean;
        return available ? { kind: "live" } : { kind: "ended", cause: "name-taken" };
      }
      // The approval is the account's own, whatever becomes of an offer.
      case "offer":
        return { kind: "live" };
      case "cancel": {
        const { trade, marketplace } = venue;
        const read = (functionName: "contractSignatureIndex" | "signerSignatureIndex", args: readonly unknown[] = []) => at({ address: marketplace, abi: TRADES_STATE_ABI, functionName, args });
        const slot = (functionName: "cancelledSignatures" | "signatureUses") =>
          Promise.all(tradeSignatureKeys(trade, marketplace, chainId).map((key) => at({ address: marketplace, abi: TRADES_STATE_ABI, functionName, args: [key] })));
        const [cancelled, uses, contractIndex, signerIndex, time] = (await Promise.all([
          slot("cancelledSignatures"),
          slot("signatureUses"),
          read("contractSignatureIndex"),
          read("signerSignatureIndex", [trade.signer]),
          timeOf(),
        ])) as readonly [readonly boolean[], readonly bigint[], bigint, bigint, bigint];
        if (uses.some((used) => used >= trade.checks.uses)) return { kind: "ended", cause: "accepted" };
        const gone = cancelled.some(Boolean) || contractIndex !== trade.checks.contractSignatureIndex || signerIndex !== trade.checks.signerSignatureIndex || trade.checks.expiration < time;
        return gone ? { kind: "over" } : { kind: "live" };
      }
      case "rent":
        // Awaited, so a failed read is caught below as an unknown state, as the action's is.
        return await rentState(venue, account, at, timeOf, opts);
      case "transfer": {
        const owner = ((await at({ address: venue.contract, abi: ERC721_ABI, functionName: "ownerOf", args: [venue.tokenId] })) as string).toLowerCase();
        if (owner === venue.to) return { kind: "over" };
        if (owner !== account.toLowerCase()) return { kind: "ended", cause: "moved" };
        if (venue.contract === landNetwork(chainId).nameRegistrar.toLowerCase()) {
          const given = (await nameController(at, venue.contract, venue.tokenId)) === venue.to;
          // Handed over (found so by its review, or by its own first step) and it isn't the recipient's any more: it would stay behind.
          return given || venue.record ? { kind: "live", given } : { kind: "ended", cause: "record-moved" };
        }
        if (venue.fingerprint === null) return { kind: "live" };
        const estate = (functionName: "getEstateSize" | "verifyFingerprint", args: readonly unknown[]) => at({ address: venue.contract, abi: ESTATE_REGISTRY_ABI, functionName, args });
        const [size, same] = (await Promise.all([estate("getEstateSize", [venue.tokenId]), estate("verifyFingerprint", [venue.tokenId, venue.fingerprint])])) as readonly [bigint, boolean];
        if (size === 0n) return { kind: "ended", cause: "estate-empty" };
        return same ? { kind: "live" } : { kind: "ended", cause: "estate-changed" };
      }
      case "action":
        return await actionState(venue.action, {
          signed: (marketplace, trade) => venueState({ kind: "cancel", marketplace, trade }, account, chainId, block, sleep),
          rented: (asset) => rentedAssetAt(asset, chainId, block, sleep),
          order: async ({ marketplace, token }) => {
            const [order, owner, time] = await Promise.all([
              at({ address: marketplace, abi: LEGACY_ORDER_ABI, functionName: "orderByAssetId", args: [token.contract, token.tokenId] }) as Promise<readonly [Hex, string, string, bigint, bigint]>,
              at({ address: token.contract, abi: ERC721_ABI, functionName: "ownerOf", args: [token.tokenId] }) as Promise<string>,
              timeOf(),
            ]);
            return { id: order[0], seller: order[1], expiresAt: order[4], owner, time };
          },
          record: async ({ contract, tokenId }) => {
            const [owner, controller] = await Promise.all([at({ address: contract, abi: ERC721_ABI, functionName: "ownerOf", args: [tokenId] }) as Promise<string>, nameController(at, contract, tokenId)]);
            return { owner, controller };
          },
          allowed: ({ owner, collection, marketplace }) => at({ address: collection, abi: ERC721_ABI, functionName: "isApprovedForAll", args: [owner, marketplace] }) as Promise<boolean>,
          offer: async ({ marketplace, token, price, trade }) => {
            const mana = (functionName: "balanceOf" | "allowance", args: readonly unknown[]) => at({ address: ethereumMana(chainId), abi: ERC20_ABI, functionName, args }) as Promise<bigint>;
            const held = trade.received[0]!.extra;
            const [paused, owner, allowed, balance, allowance, parcels, time] = await Promise.all([
              at({ address: marketplace, abi: TRADES_STATE_ABI, functionName: "paused" }) as Promise<boolean>,
              at({ address: token.contract, abi: ERC721_ABI, functionName: "ownerOf", args: [token.tokenId] }) as Promise<string>,
              at({ address: token.contract, abi: ERC721_ABI, functionName: "isApprovedForAll", args: [account, marketplace] }) as Promise<boolean>,
              mana("balanceOf", [trade.signer]),
              mana("allowance", [trade.signer, marketplace]),
              token.contract === landNetwork(chainId).estate.toLowerCase() ? (at({ address: token.contract, abi: ESTATE_REGISTRY_ABI, functionName: "verifyFingerprint", args: [token.tokenId, held] }) as Promise<boolean>) : true,
              timeOf(),
            ]);
            return { open: !paused, owner: owner.toLowerCase(), allowed, paid: balance >= price && allowance >= price, parcels, time };
          },
        });
    }
  } catch {
    return { kind: "unknown" };
  }
}

/** What the Rentals contract says of a LAND or an Estate at `block`: who rents it out, null for nobody, until when, and the index `lessor` signs its listings at. */
export async function rentedAssetAt({ contract, tokenId, lessor }: Pick<RentedAsset, "contract" | "tokenId" | "lessor">, chainId: EthereumChainId, block: bigint, sleep: Sleep) {
  const read = (functionName: string, args: readonly unknown[]) => onceBlockIsThere(() => callAt(chainId, block, { address: landNetwork(chainId).rentals, abi: RENTALS_ABI, functionName, args } as never), sleep);
  const [held, index, time] = (await Promise.all([read("getRental", [contract, tokenId]), read("getAssetIndex", [contract, tokenId, lessor]), onceBlockIsThere(() => blockTime(chainId, block), sleep)])) as readonly [readonly [string, string, bigint], bigint, bigint];
  return { lessor: held[0].toLowerCase() === ZERO_ADDRESS ? null : held[0].toLowerCase(), until: held[2], index, time };
}

/**
 * What the account's own records say of its last rent of this LAND: who signed the listing, for how many days, and the time of
 * the block the review that sent it read. A reload reviews at a later block, so this is what ties a rental to that attempt.
 */
export type RentFacts = { sent?: { signer: string; days: bigint; since: bigint; assetIndex: bigint } };

/**
 * The newest rent `purchase`'s records sent: a lost one in its place or one that went through. Nothing when it was refused before
 * it went out or turned down by the network, as no rental came of it.
 */
export function rentFactsOf(records: readonly SendRecord[], purchase: string): RentFacts {
  const sent = records.filter((r) => r.purchase === purchase && r.step === "buy" && r.outcome !== "refused");
  const newest = sent.reduce<SendRecord | undefined>((last, r) => (last === undefined || r.sentAt >= last.sentAt ? r : last), undefined);
  if (!newest || newest.outcome === "reverted" || newest.signer === undefined || newest.days === undefined || newest.pinnedAt === undefined || newest.nonces === undefined) return {};
  return { sent: { signer: newest.signer, days: BigInt(newest.days), since: BigInt(newest.pinnedAt), assetIndex: BigInt(newest.nonces[2]!) } };
}

type Read = (call: { address: string; abi: Abi; functionName: string; args?: readonly unknown[] }) => Promise<unknown>;

/**
 * Whether `operator` may take the token from its `owner`: allowed over their whole collection, or over that token. Either
 * read as given settles it at once; a failed read is thrown unless the other one did, as only both read as missing deny it.
 * Both, their retries included, have one deadline: this is read holding the account's send lock.
 */
async function mayTake({ chainId, block, sleep }: { chainId: EthereumChainId; block: bigint; sleep: Sleep }, { contract, tokenId, owner, operator }: { contract: string; tokenId: bigint; owner: string; operator: string }): Promise<boolean> {
  let over = false;
  const read = (functionName: "isApprovedForAll" | "getApproved", args: readonly unknown[]) =>
    onceBlockIsThere(async () => {
      if (over) throw new DeadlineError();
      return callAt(chainId, block, { address: contract, abi: PERMISSION_ABI, functionName, args } as never);
    }, sleep);
  const given = [
    read("isApprovedForAll", [owner, operator]).then((all) => all === true),
    read("getApproved", [tokenId]).then((one) => (one as string).toLowerCase() === operator.toLowerCase()),
  ];
  try {
    return await withDeadline(
      RPC_DEADLINE_MS,
      () =>
        new Promise<boolean>((resolve, reject) => {
          for (const one of given) one.then((yes) => yes && resolve(true)).catch(() => {});
          void Promise.allSettled(given).then((answers) => {
            const failed = answers.find((a) => a.status === "rejected");
            if (failed) reject(failed.reason);
            else resolve(answers.some((a) => a.status === "fulfilled" && a.value));
          });
        }),
    );
  } finally {
    over = true;
  }
}

const PERMISSION_ABI = parseAbi(["function getApproved(uint256) view returns (address)", "function isApprovedForAll(address, address) view returns (bool)"]);

/**
 * A rent, at the pinned block, in this order. `over` first, as our own accept bumps the asset index: the rent the account's
 * records sent went through when the account rents it now from that signer, the signer's asset index moved past the one it
 * signed, and the rental ends `days` after a block between the one that attempt reviewed and this one. The account renting it
 * otherwise is `already-rented`. Then somebody else renting it, a lessor the Rentals contract doesn't hold it for, the nonces,
 * the expiry, whether the contract can take it, and an Estate's size and parcels.
 */
async function rentState(venue: Extract<EthereumVenue, { kind: "rent" }>, account: string, at: Read, timeOf: () => Promise<bigint>, facts: RentFacts): Promise<VenueState> {
  const { listing, rentals } = venue;
  const signer = listing.signer.toLowerCase();
  const me = account.toLowerCase();
  // A listing its lessor made for one account only: the Rentals contract takes it from no other, so it is refused before
  // anything is paid, the approval included.
  if (BigInt(listing.target) !== 0n && listing.target.toLowerCase() !== me) return { kind: "ended", cause: "reserved" };
  const rental = (functionName: string, args: readonly unknown[] = []) => at({ address: rentals, abi: RENTALS_ABI, functionName, args });
  const sent = facts.sent;
  const [held, time, owner, sentIndex] = (await Promise.all([
    rental("getRental", [listing.contractAddress, listing.tokenId]),
    timeOf(),
    at({ address: listing.contractAddress, abi: ERC721_ABI, functionName: "ownerOf", args: [listing.tokenId] }),
    sent ? rental("getAssetIndex", [listing.contractAddress, listing.tokenId, sent.signer]) : null,
  ])) as readonly [readonly [string, string, bigint], bigint, string, bigint | null];
  const [lessor, tenant, end] = [held[0].toLowerCase(), held[1].toLowerCase(), held[2]];
  const length = sent ? sent.days * 86_400n : 0n;
  const ours = sent && sentIndex !== null && sentIndex > sent.assetIndex && lessor === sent.signer && end >= sent.since + length && end <= time + length;
  if (tenant === me && end > time && ours) return { kind: "over" };
  if (tenant === me && end > time) return { kind: "ended", cause: "already-rented" };
  if (BigInt(tenant) !== 0n && end > time) return { kind: "ended", cause: "sold" };
  const contractHolds = owner.toLowerCase() === rentals.toLowerCase();
  if (contractHolds && lessor !== signer) return { kind: "ended", cause: "listing-ended" };
  const [contractIndex, signerIndex, assetIndex] = (await Promise.all([
    rental("getContractIndex"),
    rental("getSignerIndex", [listing.signer]),
    rental("getAssetIndex", [listing.contractAddress, listing.tokenId, listing.signer]),
  ])) as readonly [bigint, bigint, bigint];
  if (contractIndex !== listing.indexes[0] || signerIndex !== listing.indexes[1] || assetIndex !== listing.indexes[2]) return { kind: "ended", cause: "listing-ended" };
  if (listing.expiration <= time) return { kind: "ended", cause: "listing-ended" };
  if (!contractHolds) {
    if (owner.toLowerCase() !== signer) return { kind: "ended", cause: "listing-ended" };
    const [every, approved] = (await Promise.all([
      at({ address: listing.contractAddress, abi: PERMISSION_ABI, functionName: "isApprovedForAll", args: [listing.signer, rentals] }),
      at({ address: listing.contractAddress, abi: PERMISSION_ABI, functionName: "getApproved", args: [listing.tokenId] }),
    ])) as readonly [boolean, string];
    if (!every && approved.toLowerCase() !== rentals.toLowerCase()) return { kind: "ended", cause: "listing-ended" };
  }
  if (venue.parcels > 0n) {
    const estate = (functionName: "getEstateSize" | "verifyFingerprint", args: readonly unknown[]) => at({ address: listing.contractAddress, abi: ESTATE_REGISTRY_ABI, functionName, args });
    const [size, same] = (await Promise.all([estate("getEstateSize", [listing.tokenId]), estate("verifyFingerprint", [listing.tokenId, venue.fingerprint])])) as readonly [bigint, boolean];
    if (size === 0n) return { kind: "ended", cause: "estate-empty" };
    if (size !== venue.parcels || !same) return { kind: "ended", cause: "estate-changed" };
  }
  return { kind: "live", time };
}

/**
 * Why a step couldn't be made ready at `block`, once something it reads failed with `error`: what `venueState` proves, or, for
 * a token still there to give whose call reverted, that the contract at its recipient's address can't take it. A read
 * that failed any other way says nothing of that contract. `live` when neither says.
 */
export async function whyItFailed(error: unknown, venue: EthereumVenue, account: string, chainId: EthereumChainId, block: bigint, sleep: Sleep, facts: RentFacts = {}): Promise<VenueState> {
  const state = await venueState(venue, account, chainId, block, sleep, facts);
  if (state.kind !== "live" || venue.kind !== "transfer" || !isRevert(error)) return state;
  const code = await onceBlockIsThere(() => codeAt(chainId, venue.to, block), sleep).catch(() => null);
  return code === null ? { kind: "unknown" } : code === "0x" ? state : { kind: "ended", cause: "cannot-receive" };
}

/**
 * Whether the venue takes MANA for a price in USD: it converts at the oracle's rate when the purchase is mined and takes
 * no maximum, so the allowance is all that holds it to the cap the review showed.
 */
export const isUsdPegged = (venue: EthereumVenue): boolean => venue.kind === "trade" && venue.trade.received[0]?.assetType === ASSET_TYPE.USD_PEGGED_MANA;

/** The book's MANA token on `chainId`, lowercase. */
export const ethereumMana = (chainId: EthereumChainId): string => manaToken(chainId).address.toLowerCase();
