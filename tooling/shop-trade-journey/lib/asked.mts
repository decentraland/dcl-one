// What a page asks a wallet to sign or send, read from the request itself: in words for the report, and decoded, so a
// scenario can check that the wallet would sign what the screen says.
import { decodeAbiParameters, decodeFunctionData, encodeFunctionData, formatEther, parseAbi, type Hex } from "viem";
import { AMOY_COLLECTION_MANAGER, AMOY_COUPON_MANAGER, AMOY_CREDITS_MANAGER, AMOY_MANA, AMOY_TRADE_CONTRACTS, SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_MANA, SEPOLIA_MARKETPLACES, SEPOLIA_MASKS, SEPOLIA_NAME_SALES, SEPOLIA_NAMES, SEPOLIA_RENTALS } from "./contracts.mts";
import type { Issued } from "./credits.mts";
import { placeOf, type Place } from "./places.mts";

/** One side of a trade. `kind`: the marketplace's asset types; a MANA amount can also be named in dollars, and `other` is an
 * amount of anything else. `to`: who gets it, where the request says so. */
export type Asset = { kind: "MANA" | "dollars" | "token" | "item" | "other"; contract: string; value: bigint; to?: string };
/** The wallet that is asked, and the chain that the request is for. */
export type By = { from: string; chain: number };
export type Asked = {
  relayedAcceptance?: true;
  /** Completes "the wallet is asked …". */
  what: string;
  /** Not of a message, which is for no chain. */
  by?: By;
  /** The contract the signature is for, or the transaction goes to. */
  contract?: string;
  /** The call it makes there, by the wallet or by the relay for it. */
  call?: { name: string; args: readonly unknown[] };
  /** Of a payment with Credits: those that the site gave the page since the step began. Null: one that can't be read. */
  credits?: (Issued | null)[];
  /** A signed listing or offer, which stays open until someone takes it, it expires or it is cancelled. */
  trade?: { gives: Asset[]; gets: Asset[]; expires: number; /** How many times it can be taken. */ uses: number; /** What else has to be so on the chain for it to be taken. */ conditions: number;
    /** From when it can be taken. */ starts: number; /** Only by those of a list that the request doesn't show. */ reserved: boolean };
  /** A signed rental listing, which stays open the same way. */
  rental?: { contract: string; tokenId: string; perDay: bigint[]; days: { least: bigint; most: bigint }[]; to: string; expires: number; uneven?: true };
  /** A creator's discount, on every item of the collections that `root` stands for. `off`: parts of a million. */
  discount?: { names: string; kind: bigint; off: bigint; root: string; uses: number; starts: number; expires: number; conditions: number; reserved: boolean };
};
export type TypedData = { domain: { name?: unknown; version?: unknown; verifyingContract?: unknown; chainId?: unknown; salt?: unknown }; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> };

/** `value`, a `type` of `types`, as its signature covers it: a signature says nothing of a field that no type declares, so
 * nobody may be told of one. */
function covered(types: TypedData["types"], type: string, value: unknown): unknown {
  const list = /^(.+)\[\d*\]$/.exec(type);
  if (list) return Array.isArray(value) ? value.map((v) => covered(types, list[1]!, v)) : value;
  const fields = types[type] as { name: string; type: string }[] | undefined;
  if (!fields || typeof value !== "object" || !value) return value;
  return Object.fromEntries(fields.filter((f) => Object.hasOwn(value, f.name)).map((f) => [f.name, covered(types, f.type, (value as Record<string, unknown>)[f.name])]));
}
/** A request to sign typed data, with only what is signed of its message. */
export const asSigned = (data: TypedData): TypedData => ({ ...data, message: covered(data.types, data.primaryType, data.message) as TypedData["message"] });

export const CALLS = parseAbi([
  "struct ExternalCheck { address contractAddress; bytes4 selector; bytes value; bool required; }",
  "struct Checks { uint256 uses; uint256 expiration; uint256 effective; bytes32 salt; uint256 contractSignatureIndex; uint256 signerSignatureIndex; bytes32 allowedRoot; bytes32[] allowedProof; ExternalCheck[] externalChecks; }",
  "struct Asset { uint256 assetType; address contractAddress; uint256 value; address beneficiary; bytes extra; }",
  "struct Trade { address signer; bytes signature; Checks checks; Asset[] sent; Asset[] received; }",
  "struct ItemToBuy { address collection; uint256[] ids; uint256[] prices; address[] beneficiaries; }",
  "struct Credit { uint256 value; uint256 expiresAt; bytes32 salt; }",
  "struct ExternalCall { address target; bytes4 selector; bytes data; uint256 expiresAt; bytes32 salt; }",
  "struct UseCreditsArgs { Credit[] credits; bytes[] creditsSignatures; ExternalCall externalCall; bytes customExternalCallSignature; uint256 maxUncreditedValue; uint256 maxCreditedValue; }",
  "function approve(address spender, uint256 amount)",
  "function setApprovalForAll(address operator, bool approved)",
  "function transferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)",
  "function cancelOrder(address nft, uint256 tokenId)",
  "function cancelBid(address nft, uint256 tokenId)",
  "function executeOrder(address nft, uint256 tokenId, uint256 price)",
  "function accept(Trade[] trades)",
  "struct Coupon { bytes signature; Checks checks; address couponAddress; bytes data; bytes callerData; }",
  "function acceptWithCoupon(Trade[] trades, Coupon[] coupons)",
  "function cancelSignature(Trade[] trades)",
  "function buy(ItemToBuy[] items)",
  "function useCredits(UseCreditsArgs args)",
  "function createCollection(address _forwarder, address _factory, bytes32 _salt, string _name, string _symbol, string _baseURI, address _creator, (string rarity, uint256 price, address beneficiary, string metadata)[] _items)",
  "function setMinters(address[] _minters, bool[] _values)",
  "function issueTokens(address[] _beneficiaries, uint256[] _itemIds)",
  "struct RentalListing { address signer; address contractAddress; uint256 tokenId; uint256 expiration; uint256[3] indexes; uint256[] pricePerDay; uint256[] maxDays; uint256[] minDays; address target; bytes signature; }",
  "function acceptListing(RentalListing _listing, address _operator, uint256 _conditionIndex, uint256 _rentalDays, bytes32 _fingerprint)",
  "function bumpAssetIndex(address _contractAddress, uint256 _tokenId)",
  "function claim(address[] _contractAddresses, uint256[] _tokenIds)",
  "function register(string _name, address _beneficiary)",
  "function reclaim(uint256 tokenId, address owner)",
]);

/** Another contract's, of the same name as one of the marketplace's: `callIn` calls it `endDiscounts`. */
export const COUPON_CALLS = parseAbi([
  "struct ExternalCheck { address contractAddress; bytes4 selector; bytes value; bool required; }",
  "struct Checks { uint256 uses; uint256 expiration; uint256 effective; bytes32 salt; uint256 contractSignatureIndex; uint256 signerSignatureIndex; bytes32 allowedRoot; bytes32[] allowedProof; ExternalCheck[] externalChecks; }",
  "struct Coupon { bytes signature; Checks checks; address couponAddress; bytes data; bytes callerData; }",
  "function cancelSignature(Coupon[] coupons)",
]);

const NAMES: Record<string, string> = Object.fromEntries(
  [[AMOY_MANA, "MANA"], ...AMOY_TRADE_CONTRACTS.slice(1).map((c, n) => [c, ["Marketplace V3", "Marketplace V2", "Marketplace V1", "the older marketplace", "the older bids contract", "the Collection Store"][n]!]), [AMOY_CREDITS_MANAGER, "the Credits manager"], [AMOY_COLLECTION_MANAGER, "the Collection Manager"],
    [AMOY_COUPON_MANAGER, "the contract of the discounts"], [SEPOLIA_MANA, "MANA"], [SEPOLIA_MARKETPLACES[0], "Marketplace V3"], [SEPOLIA_RENTALS, "the Rentals contract"], [SEPOLIA_NAME_SALES, "the contract that sells NAMEs"]].map(([address, name]) => [address!.toLowerCase(), name!]),
);
/** A contract as a person knows it, or its address. */
export const contractName = (address: unknown): string => NAMES[String(address).toLowerCase()] ?? String(address);

const KINDS: Record<string, Asset["kind"]> = { "1": "MANA", "2": "dollars", "3": "token", "4": "item" };
/** What the assets of a request are: an amount is MANA only in the MANA contract of the chain it is for. */
export const assets = (list: unknown, { mana }: Pick<Place, "mana">): Asset[] =>
  (list as { assetType: unknown; contractAddress: unknown; value: unknown; beneficiary?: unknown }[]).map((a) => {
    const [kind, contract] = [KINDS[String(a.assetType)] ?? "other", String(a.contractAddress).toLowerCase()];
    return { kind: (kind === "MANA" || kind === "dollars") && contract !== mana ? "other" : kind, contract, value: BigInt(a.value as string), ...(a.beneficiary === undefined ? {} : { to: String(a.beneficiary).toLowerCase() }) };
  });
const same = (a: unknown, b: string) => String(a).toLowerCase() === b;
/** A token as a person knows it: a LAND by its coordinates, which its id holds, an Estate by its number, and an item's copy by its own. */
export function tokenWords(contract: unknown, tokenId: string | bigint): string {
  const id = BigInt(tokenId);
  switch (String(contract).toLowerCase()) {
    case SEPOLIA_LAND:
      return `the LAND ${BigInt.asIntN(128, id >> 128n)},${BigInt.asIntN(128, id)}`;
    case SEPOLIA_ESTATES:
      return `the Estate ${id}`;
    case SEPOLIA_NAMES:
      return "the NAME";
    default:
      return `token #${id & ((1n << 216n) - 1n)}`;
  }
}
const told = (list: Asset[]) => list.map((a) => (a.kind === "MANA" ? `${formatEther(a.value)} MANA` : a.kind === "dollars" ? `$${formatEther(a.value)} in MANA` : a.kind === "token" ? tokenWords(a.contract, a.value) : a.kind === "item" ? `item ${a.value}` : `${formatEther(a.value)} of ${a.contract}`)).join(" and ");

export function callIn(data: unknown): Asked["call"] {
  try {
    const { functionName: name, args } = decodeFunctionData({ abi: CALLS, data: data as Hex });
    return { name, args: args as readonly unknown[] };
  } catch {
    // It may be the discounts' own.
  }
  try {
    return { name: "endDiscounts", args: decodeFunctionData({ abi: COUPON_CALLS, data: data as Hex }).args as readonly unknown[] };
  } catch {
    return undefined;
  }
}
/** What the data of a discount says, or null: another kind of data. */
function discountIn(data: unknown): { kind: bigint; off: bigint; root: string } | null {
  try {
    const [kind, off, root] = decodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "bytes32" }], data as Hex);
    return { kind, off, root };
  } catch {
    return null;
  }
}

const counted = (n: number, one: string) => (n === 1 ? `a ${one}` : `${n} ${one}s`);
const TOKENS: Record<string, string> = { [SEPOLIA_LAND]: "its LAND", [SEPOLIA_ESTATES]: "its Estates", [SEPOLIA_NAMES]: "its NAMEs", [SEPOLIA_MASKS]: "its masks" };
/** What a call does, as a person would say it. */
function callWords(contract: unknown, call: Asked["call"], at: Place): string {
  const [first, second, third] = call?.args ?? [];
  switch (call?.name) {
    case "approve":
      return second === 0n ? `to stop letting ${contractName(first)} spend its MANA` : `to let ${contractName(first)} spend its MANA`;
    case "setApprovalForAll":
      return `to ${second ? "let" : "stop letting"} ${contractName(first)} ${same(first, SEPOLIA_RENTALS) ? "rent out" : "sell"} ${TOKENS[String(contract)] ?? "its items of a collection"}`;
    case "transferFrom":
    case "safeTransferFrom":
      return `to transfer ${tokenWords(contract, third as bigint)}`;
    case "cancelOrder":
      return "to take down an old listing";
    case "cancelBid":
      return "to cancel an old bid";
    case "executeOrder":
      return "to buy an old listing";
    case "accept":
      return `to accept ${counted((first as unknown[]).length, "signed trade")}: ${(first as { sent: unknown; received: unknown }[]).map((t) => `${told(assets(t.received, at))} for ${told(assets(t.sent, at))}`).join("; ")}`;
    case "cancelSignature":
      return `to cancel ${counted((first as unknown[]).length, "signed trade")}`;
    case "endDiscounts":
      return `to end ${counted((first as unknown[]).length, "discount")}`;
    case "issueTokens":
      return `to issue ${counted((first as unknown[]).length, "copy").replace(/copys$/, "copies")} of items of a collection`;
    case "buy": {
      const items = first as { ids: readonly bigint[]; prices: readonly bigint[] }[];
      return `to buy ${counted(items.reduce((sum, i) => sum + i.ids.length, 0), "new item")} for ${formatEther(items.flatMap((i) => i.prices).reduce((sum, p) => sum + p, 0n))} MANA`;
    }
    case "useCredits":
      return "to pay with Credits";
    case "createCollection":
      return `to publish the collection “${call.args[3]}”, of ${counted((call.args[7] as unknown[]).length, "new item")}`;
    case "setMinters":
      return (second as boolean[]).every(Boolean) ? `to let ${(first as string[]).map(contractName).join(" and ")} sell new items of a collection` : "to change who may sell new items of a collection";
    case "acceptListing":
      return `to rent ${tokenWords((first as { contractAddress: string }).contractAddress, (first as { tokenId: bigint }).tokenId)} for ${counted(Number(call.args[3]), "day")}`;
    case "bumpAssetIndex":
      return `to take down every rental listing of ${tokenWords(first, second as bigint)}`;
    case "claim":
      return `to claim back ${(second as bigint[]).map((id, n) => tokenWords((first as string[])[n], id)).join(" and ")}`;
    case "register":
      return `to register the NAME “${first}”`;
    case "reclaim":
      return `to hand over the record of ${tokenWords(contract, first as bigint)}`;
    default:
      return `to call ${contractName(contract)}`;
  }
}

/** A typed-data signature: a listing or an offer, or a call the relay makes and pays for. */
export function askedToSign({ domain, primaryType, message, types }: TypedData, by: By): Asked {
  const contract = domain.verifyingContract === undefined ? undefined : String(domain.verifyingContract).toLowerCase();
  const at = { by, ...(contract ? { contract } : {}) };
  const place = placeOf(by.chain);
  if (primaryType === "Trade" && message.sent && message.received) {
    const { expiration, uses, externalChecks, effective, allowedRoot } = (message.checks ?? {}) as { expiration?: unknown; uses?: unknown; externalChecks?: unknown[]; effective?: unknown; allowedRoot?: unknown };
    const trade = {
      gives: assets(message.sent, place), gets: assets(message.received, place), expires: Number(expiration ?? 0), uses: Number(uses ?? 0), conditions: externalChecks?.length ?? 0,
      starts: Number(effective ?? 0), reserved: !/^(0x0*)?$/.test(String(allowedRoot ?? "")),
    };
    const offer = trade.gives[0]?.kind === "MANA";
    return { what: offer ? `to sign an offer of ${told(trade.gives)} for ${told(trade.gets)}` : `to sign a listing of ${told(trade.gives)} for ${told(trade.gets)}`, ...at, trade };
  }
  const coupon = primaryType === "Coupon" ? discountIn(message.data) : null;
  if (coupon) {
    const { expiration, uses, externalChecks, effective, allowedRoot } = (message.checks ?? {}) as Partial<Record<"expiration" | "uses" | "effective" | "allowedRoot", unknown>> & { externalChecks?: unknown[] };
    const discount = {
      ...coupon, names: String(message.couponAddress).toLowerCase(), uses: Number(uses ?? 0), starts: Number(effective ?? 0), expires: Number(expiration ?? 0),
      conditions: externalChecks?.length ?? 0, reserved: !/^(0x0*)?$/.test(String(allowedRoot ?? "")),
    };
    return { what: `to sign a discount of ${Number(coupon.off) / 10_000}%`, ...at, discount };
  }
  if (primaryType === "MetaTransaction") {
    const call = callIn(message.functionSignature ?? message.functionData);
    const fields = types.MetaTransaction as { name: string; type: string }[] | undefined;
    const relayedAcceptance = call?.name === "accept" && Array.isArray(fields) &&
      fields.map(f => `${f.name}:${f.type}`).join(",") === "nonce:uint256,from:address,functionData:bytes" &&
      domain.name === place.signsAs && domain.version === "1.0.0" &&
      String(message.from).toLowerCase() === by.from.toLowerCase() && message.functionSignature === undefined &&
      encodeFunctionData({ abi: CALLS, functionName: "accept", args: call.args } as never).toLowerCase() === String(message.functionData).toLowerCase();
    return { what: `${callWords(contract, call, place)}, with a signature`, ...at, ...(call ? { call } : {}), ...(relayedAcceptance ? { relayedAcceptance: true as const } : {}) };
  }
  if (primaryType === "Listing" && contract === SEPOLIA_RENTALS) {
    const { contractAddress, tokenId, expiration, pricePerDay, maxDays, minDays, target } = message as { contractAddress: string; tokenId: string; expiration: string; pricePerDay: string[]; maxDays: string[]; minDays: string[]; target: string };
    const perDay = pricePerDay.map(BigInt);
    // Each period is one of each: what is left over would be signed with nobody seeing it.
    const uneven = pricePerDay.length !== maxDays.length || minDays.length !== maxDays.length;
    const rental = { contract: contractAddress.toLowerCase(), tokenId: String(tokenId), perDay, days: maxDays.map((most, n) => ({ least: BigInt(minDays[n] ?? 0), most: BigInt(most) })), to: target.toLowerCase(), expires: Number(expiration), ...(uneven ? { uneven: true as const } : {}) };
    return { what: `to sign a rental listing of ${tokenWords(rental.contract, rental.tokenId)} for ${[...new Set(perDay)].map((p) => formatEther(p)).join(" or ")} MANA a day`, ...at, rental };
  }
  return { what: `to sign a ${primaryType} for ${domain.name ?? "an unnamed contract"}`, ...at };
}

/** A transaction, whose gas the wallet pays. */
export function askedToSend(tx: { to?: string; data?: string }, by: By): Asked {
  const contract = tx.to?.toLowerCase();
  const call = callIn(tx.data);
  return { what: `${callWords(contract, call, placeOf(by.chain))}, and to pay the gas`, by, ...(contract ? { contract } : {}), ...(call ? { call } : {}) };
}

/** Throws at a request for the other testnet, which has contracts of the same names. */
export const onlyAt = ({ chain, name }: Pick<Place, "chain" | "name">) => ({ what, by }: Asked): void => {
  if (by && by.chain !== chain.id) throw new Error(`the wallet was asked ${what}, on chain ${by.chain}, and this run is on ${name}`);
};
