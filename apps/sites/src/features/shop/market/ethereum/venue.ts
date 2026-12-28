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
import { ASSET_TYPE, ZERO_ADDRESS } from "@shop/market/lib/intentParts";
import { ERC20_ABI, ERC721_ABI, latestOffChainMarketplace, LEGACY_MARKETPLACE, manaToken, marketplaceForTrade } from "@shop/market/lib/contracts";
import { ensRegistryAbi, nameRecordOf, registrarAbi } from "@shop/names/name";
import { actionCall, type EthereumAction, type RentedAsset } from "@shop/market/lib/ethereumActions";
import { OFFERS_CEILING, type EthereumChainId, type EthereumPurchaseIntent, type EthereumVenue, type OnChainTrade } from "@shop/market/lib/sendIntent";
import { tradeSignatureKeys } from "../lib/tradeSignatureKeys";
import { onChainTrade, TRADE_ASSET, type Trade } from "../lib/trades";
import { actionKey, actionProves, actionState, actionStep, isActionAlone } from "./actions";
import { blockTime, callAt, codeAt, isRevert, onceBlockIsThere, type Sleep } from "./chain";
import { onChain, type SendRecord } from "./records";

export { tradeSignatureKeys };

/** A legacy order as the item page holds it. */
export type LegacyOrderInput = { contractAddress: string; tokenId: string; price: string; chainId: number; marketplaceAddress?: string | null };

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
  | { kind: "action"; chainId: number; action: EthereumAction; token?: { contractAddress: string; tokenId: string }; item: ShopEthereumItem };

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
};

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
  }
}

const TRANSFER_CAUSES: ReadonlySet<ShopEthereumRefusal> = new Set<ShopEthereumRefusal>(["moved", "cannot-receive", "too-many-tries", "decentraland-contract", "estate-empty", "estate-changed", "record-moved"]);

/** A cause fits its step: a listing's for a purchase, the NAME's for a registration, an acceptance for a cancel, its own for a transfer or an action. */
export function pairedCause(cause: ShopEthereumRefusal | null, venue: EthereumVenue): ShopEthereumRefusal | null {
  if (cause === null) return null;
  if (venue.kind === "name") return cause === "name-taken" ? cause : null;
  if (venue.kind === "cancel") return cause === "accepted" ? cause : null;
  if (venue.kind === "transfer") return TRANSFER_CAUSES.has(cause) ? cause : null;
  if (venue.kind === "action") return actionProves(venue.action, cause) ? cause : null;
  return cause === "sold" || cause === "listing-ended" ? cause : null;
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
  return purchase.kind === "name" ? "register" : purchase.kind === "cancel" || purchase.kind === "transfer" ? purchase.kind : "buy";
}

/** Who takes the MANA once it is allowed, as the approve step names it. */
export function spenderLabel(purchase: EthereumPurchase): string {
  return purchase.kind === "name" ? "the NAMEs contract" : "the Marketplace";
}

/** The MANA a USD-pegged trade may take: the node's quote with the cap headroom the browser-wallet path allows. */
export const USD_PEGGED_HEADROOM_PCT = 105;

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
      return {
        kind: "legacy",
        marketplace: book.address.toLowerCase(),
        nft: purchase.order.contractAddress.toLowerCase(),
        tokenId: BigInt(purchase.order.tokenId),
        price: BigInt(purchase.order.price),
        fingerprint,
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
 * lacks is the marketplace's permission over the collection.
 */
export type VenueState = { kind: "live"; time?: bigint; given?: boolean } | { kind: "ended"; cause: ShopEthereumRefusal | null } | { kind: "over" } | { kind: "unknown"; needs?: "permission" };

export async function venueState(venue: EthereumVenue, account: string, chainId: EthereumChainId, block: bigint, sleep: Sleep): Promise<VenueState> {
  // Any of the nodes behind the RPC may answer, and one that lags doesn't have the block yet.
  const at = (call: { address: string; abi: Abi; functionName: string; args?: readonly unknown[] }) => onceBlockIsThere(() => callAt(chainId, block, call as never), sleep);
  const timeOf = () => onceBlockIsThere(() => blockTime(chainId, block), sleep);
  try {
    switch (venue.kind) {
      case "legacy": {
        const [order, time] = await Promise.all([at({ address: venue.marketplace, abi: LEGACY_ORDER_ABI, functionName: "orderByAssetId", args: [venue.nft, venue.tokenId] }), timeOf()]);
        const [, seller, , price, expiresAt] = order as readonly [Hex, string, string, bigint, bigint];
        if (/^0x0{40}$/i.test(seller) || price !== venue.price || expiresAt <= time) return { kind: "ended", cause: "listing-ended" };
        const owner = (await at({ address: venue.nft, abi: ERC721_ABI, functionName: "ownerOf", args: [venue.tokenId] })) as string;
        if (owner.toLowerCase() !== seller.toLowerCase()) return { kind: "ended", cause: "listing-ended" };
        if (venue.fingerprint === null) return { kind: "live" };
        const same = (await at({ address: venue.nft, abi: ESTATE_REGISTRY_ABI, functionName: "verifyFingerprint", args: [venue.tokenId, venue.fingerprint] })) as boolean;
        return same ? { kind: "live" } : { kind: "ended", cause: "listing-ended" };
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
 * Why a step couldn't be made ready at `block`, once something it reads failed with `error`: what `venueState` proves, or, for
 * a token still there to give whose call reverted, that the contract at its recipient's address can't take it. A read
 * that failed any other way says nothing of that contract. `live` when neither says.
 */
export async function whyItFailed(error: unknown, venue: EthereumVenue, account: string, chainId: EthereumChainId, block: bigint, sleep: Sleep): Promise<VenueState> {
  const state = await venueState(venue, account, chainId, block, sleep);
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
