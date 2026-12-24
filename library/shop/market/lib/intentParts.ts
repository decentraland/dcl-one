// The pieces the signing-intent checks share (`signingIntent.ts`, `purchaseIntent.ts`): the mismatch they throw, strict
// readers of typed-data values as a signer hashes them, and the one reader of a meta-transaction's envelope.

import type { Hex } from "viem";
import type { MetaTxStyle } from "../../checkout/chain/contracts";

/** The item a trade lists, bids for or sells: a minted token (a resale), or a collection item (a primary sale, a mint). */
export type IntentAsset =
  | { kind: "token"; contract: string; tokenId: bigint; /** The estate fingerprint the trade carries, if any. */ extra?: Hex }
  | { kind: "item"; contract: string; itemId: bigint };

/** The part of the typed data that differs from the intent: for reports, never shown to the account. */
export type MismatchReason =
  | "kind"
  | "domain"
  | "types"
  | "message"
  | "sent"
  | "received"
  | "uses"
  | "expiration"
  | "allowedRoot"
  | "externalChecks"
  | "checks"
  | "contract"
  | "from"
  | "call"
  /** A purchase: the call settles something no confirmed unit left matches (an item, a price, a coupon, a recipient). */
  | "units"
  /** A purchase or a NAME: the Credits envelope spends otherwise than confirmed (credited, from the wallet, its credits). */
  | "credits"
  /** The confirmed intent itself is not one a purchase can be held to (no units, a malformed coupon or account). */
  | "intent"
  /** An Ethereum send: the chain, a field outside the transaction's own, a step out of order or sent twice. */
  | "chain"
  | "fields"
  | "step"
  /** An Ethereum send: a contract other than the step's, value carried, or gas and fees past what was confirmed. */
  | "to"
  | "value"
  | "fee"
  /** An Ethereum purchase: the MANA allowance differs from the venue's own amount, or the venue is not the book's. */
  | "approve"
  | "venue";

/** The typed data is not what the account confirmed. */
export class IntentMismatchError extends Error {
  override name = "IntentMismatchError";
  constructor(readonly reason: MismatchReason) {
    super("This isn't what you confirmed, so nothing was signed.");
  }
}

export const ASSET_TYPE = { ERC20: 1n, USD_PEGGED_MANA: 2n, ERC721: 3n, COLLECTION_ITEM: 4n } as const;
/** Half the order of secp256k1: a signature's `s` past it has a twin below it, and the marketplace takes only that one. */
const HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * Whether the marketplace can read `signature` as a wallet's: 65 bytes, its last one 27 or 28 and its `s` in the lower half.
 * Others recover the same signer off chain, and the contract refuses them.
 */
export function isContractSignature(signature: string): boolean {
  const s = /^0x[0-9a-f]{64}([0-9a-f]{64})(?:1b|1c)$/i.exec(signature)?.[1];
  return s !== undefined && BigInt(`0x${s}`) <= HALF_ORDER;
}

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
export const ZERO_WORD = `0x${"0".repeat(64)}`;

export const DOMAIN_FIELDS = ["name", "version", "verifyingContract", "salt"] as const;
export const DOMAIN_TYPES = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "verifyingContract", type: "address" },
  { name: "salt", type: "bytes32" },
] as const;

const UINT = /^\d{1,78}$/;
const UINT256_LIMIT = 2n ** 256n;
export const HEX = /^0x([0-9a-fA-F]{2})*$/;
export const WORD = /^0x[0-9a-fA-F]{64}$/;
export const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function mismatch(reason: MismatchReason): never {
  throw new IntentMismatchError(reason);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Exactly `keys`, no more, each present. */
export function hasExactly(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => key in value);
}

export const lower = (value: unknown): string => (typeof value === "string" ? value.toLowerCase() : "");

/** A uint256 as the signer will hash it: a decimal string, a number or a bigint. Null when it is none of those. */
export function uint(value: unknown): bigint | null {
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === "string" && UINT.test(value)) return BigInt(value);
  return null;
}

/** Empty bytes, written either way the builders write them. */
export const emptyBytes = (value: unknown): boolean => value === "0x" || value === "";

export function sameFields(fields: unknown, expected: readonly { name: string; type: string }[]): boolean {
  return (
    Array.isArray(fields) &&
    fields.length === expected.length &&
    fields.every((f, i) => hasExactly(f, ["name", "type"]) && f.name === expected[i]!.name && f.type === expected[i]!.type)
  );
}

export function chainSalt(chainId: number): string {
  return `0x${chainId.toString(16).padStart(64, "0")}`;
}

/** A contract a meta-transaction may be signed for: its own EIP-712 domain. */
type MetaTxContract = { address: string; name: string; version: string };

/**
 * The call a meta-transaction signs for `account`, and the contract of `contracts` it is for, once the rest of it is
 * exactly as the Shop builds it: `MetaTransaction` as its primary type, that contract's own domain on `chainId` (its name,
 * version and address, the chain in `salt`), that type alone with its call under the contract's field (`fieldOf`; null
 * for a contract that takes none), and a message of nothing but a nonce a uint256 holds, the account and a call at least
 * a selector long. The domain's own type: `declared` must be written out as the domain's; `derived` may also be left
 * out, as wallets derive it from the domain.
 */
export function readMetaTransaction<C extends MetaTxContract>(
  typedData: Record<string, unknown>,
  contracts: readonly C[],
  fieldOf: (contract: C) => MetaTxStyle | null,
  chainId: number,
  account: string,
  domainType: "declared" | "derived",
): { contract: C; call: Hex } {
  if (typedData.primaryType !== "MetaTransaction") mismatch("kind");
  const { domain, types, message } = typedData;
  if (!hasExactly(domain, DOMAIN_FIELDS)) mismatch("domain");
  const contract = contracts.find((c) => c.address.toLowerCase() === lower(domain.verifyingContract));
  const field = contract ? fieldOf(contract) : null;
  if (!contract || !field || domain.name !== contract.name || domain.version !== contract.version || lower(domain.salt) !== chainSalt(chainId)) mismatch("domain");
  if (!isRecord(types)) mismatch("types");
  if ("EIP712Domain" in types ? !sameFields(types.EIP712Domain, DOMAIN_TYPES) : domainType === "declared") mismatch("types");
  const names = Object.keys(types).filter((name) => name !== "EIP712Domain");
  // Written here, not taken from the builders' `metaTxType`: a change there must not change what is accepted.
  const expected = [
    { name: "nonce", type: "uint256" },
    { name: "from", type: "address" },
    { name: field, type: "bytes" },
  ];
  if (names.length !== 1 || names[0] !== "MetaTransaction" || !sameFields(types.MetaTransaction, expected)) mismatch("types");
  if (!hasExactly(message, ["nonce", "from", field])) mismatch("message");
  const nonce = uint(message.nonce);
  if (nonce === null || nonce >= UINT256_LIMIT) mismatch("message");
  if (lower(message.from) !== account.toLowerCase()) mismatch("from");
  const call = message[field];
  if (typeof call !== "string" || !HEX.test(call) || call.length < 10) mismatch("call");
  return { contract, call: call.toLowerCase() as Hex };
}
