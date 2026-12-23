// A LAND or an Estate offered for rent, as the account confirmed it, and the check that the `Listing` the Rentals contract
// takes is exactly that. A signed listing lets anyone take the LAND for the days and the price it names while it is open, so
// every field is held: the LAND, each period and its price, the date to the second, no chosen tenant, and the three indexes
// it is signed at. An index ahead of the contract's would let the listing outlive its own removal.

import type { ChainId } from "../../model/chain";
import { landCategoryOf, RENTALS_DOMAIN } from "../../land/contracts";
import { daysByPeriod } from "../../land/rentalTerms";
import { hasExactly, isRecord, lower, mismatch, sameFields, uint, ZERO_ADDRESS } from "./intentParts";

export type RentalIntent = {
  kind: "rentalListing";
  /** The account that signs, and rents it out, lowercase. */
  account: string;
  chainId: ChainId;
  /** The LAND or the Estate registry. */
  contract: string;
  tokenId: bigint;
  /** MANA wei a day, the same for every period. */
  pricePerDay: bigint;
  /** The days each period lasts, from the shortest: the ones the Shop offers (`daysByPeriod`). */
  days: readonly number[];
  /** When the listing ends, in ms: exactly this one. */
  expiresAtMs: number;
  /** The Rentals contract's own, the account's and the LAND's index, as read when it was confirmed. */
  indexes: readonly [bigint, bigint, bigint];
};

/** The most a rental may cost in all: one billion MANA. */
export const RENTAL_COST_CEILING = 10n ** 27n;
const OFFERED: ReadonlySet<number> = new Set(Object.values(daysByPeriod));
const DOMAIN_TYPES = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
];
const LISTING_TYPES = [
  { name: "signer", type: "address" },
  { name: "contractAddress", type: "address" },
  { name: "tokenId", type: "uint256" },
  { name: "expiration", type: "uint256" },
  { name: "indexes", type: "uint256[3]" },
  { name: "pricePerDay", type: "uint256[]" },
  { name: "maxDays", type: "uint256[]" },
  { name: "minDays", type: "uint256[]" },
  { name: "target", type: "address" },
];

const holds = (value: unknown, expected: readonly bigint[]): boolean =>
  Array.isArray(value) && value.length === expected.length && value.every((item, i) => uint(item) === expected[i]);

/** Throws `IntentMismatchError` unless `typedData` is exactly the rental listing `intent` confirmed, on the chain its LAND is on. */
export function checkRental(intent: RentalIntent, typedData: Record<string, unknown>): void {
  const network = landCategoryOf(intent.contract)?.network;
  if (!network || network.chainId !== intent.chainId) mismatch("contract");
  const { days, expiresAtMs, indexes, pricePerDay } = intent;
  const ascending = days.every((d, i) => OFFERED.has(d) && (i === 0 || d > days[i - 1]!));
  if (days.length === 0 || !ascending || pricePerDay <= 0n || pricePerDay * BigInt(days.at(-1)!) > RENTAL_COST_CEILING || indexes.length !== 3) mismatch("intent");

  const { domain, types, message } = typedData;
  if (!hasExactly(domain, DOMAIN_TYPES.map((f) => f.name))) mismatch("domain");
  if (domain.name !== RENTALS_DOMAIN.name || domain.version !== RENTALS_DOMAIN.version || uint(domain.chainId) !== BigInt(intent.chainId) || lower(domain.verifyingContract) !== network.rentals.toLowerCase()) mismatch("domain");
  // Wallets derive the domain's type from the domain when it is left out; written, it must be the domain's.
  if (!isRecord(types) || ("EIP712Domain" in types && !sameFields(types.EIP712Domain, DOMAIN_TYPES))) mismatch("types");
  const names = Object.keys(types).filter((name) => name !== "EIP712Domain");
  if (names.length !== 1 || names[0] !== "Listing" || !sameFields(types.Listing, LISTING_TYPES)) mismatch("types");

  if (!hasExactly(message, LISTING_TYPES.map((f) => f.name))) mismatch("message");
  if (lower(message.signer) !== intent.account.toLowerCase()) mismatch("from");
  if (lower(message.contractAddress) !== intent.contract.toLowerCase() || uint(message.tokenId) !== intent.tokenId) mismatch("sent");
  if (uint(message.expiration) !== BigInt(Math.floor(expiresAtMs / 1000))) mismatch("expiration");
  if (!holds(message.indexes, indexes)) mismatch("checks");
  const lengths = days.map(BigInt);
  if (!holds(message.pricePerDay, days.map(() => pricePerDay)) || !holds(message.maxDays, lengths) || !holds(message.minDays, lengths)) mismatch("received");
  if (lower(message.target) !== ZERO_ADDRESS) mismatch("allowedRoot");
}
