// The most gas each Ethereum transaction of an email account may carry: a fixed limit for every call, whatever the network
// estimates or the page asks for. The bound sender holds each step to it before it signs. The confirmed fee bounds the ETH;
// these bound the gas.
//
// Ethereum's Amsterdam rules (EIP-8037) make new storage several times dearer, so each limit has two values, one for each set
// of rules. Which set a chain runs is read from its own blocks. Each value was set from the most its call was estimated to
// take, on mainnet's contracts: under today's rules, and on a fork of mainnet under Amsterdam's.
import { landNetwork } from "../../land/contracts";
import type { EthereumChainId, EthereumVenue } from "./sendIntent";

/** The rules a chain runs its transactions by: Osaka's, or Amsterdam's. */
export type GasRules = "osaka" | "amsterdam";

/** The most gas a call may take under each set of rules. */
export type GasLimit = Readonly<Record<GasRules, bigint>>;

/** The most gas one transaction may carry on Ethereum (EIP-7825): a transaction asking for more is refused. */
export const TRANSACTION_GAS_LIMIT = 16_777_216n;

/** MANA's approve, or its reset to zero. An approve from zero is estimated at 46,831, and at 129,561 under Amsterdam. */
export const APPROVE_GAS_LIMIT: GasLimit = { osaka: 80_000n, amsterdam: 165_000n };

/** A listing or an offer taken back on the marketplace it was signed for: 59,579, and 142,499. */
export const CANCEL_GAS_LIMIT: GasLimit = { osaka: 150_000n, amsterdam: 180_000n };

/** A NAME's ENS record given to somebody: 45,708, and 50,088. */
export const RECORD_GAS_LIMIT: GasLimit = { osaka: 80_000n, amsterdam: 80_000n };

/** A transfer: 171,853 and 464,570, both for an Estate given to a Safe. A contract that gets the token runs code of its own with it. */
export const TRANSFER_GAS_LIMIT: GasLimit = { osaka: 500_000n, amsterdam: 600_000n };

/** Registering a NAME: 301,702, and 1,056,162. */
const NAME_GAS_LIMIT: GasLimit = { osaka: 400_000n, amsterdam: 1_330_000n };

/** An offer accepted: up to 4,866,229 and 7,264,233, for an Estate of 2,001 parcels. The most an Estate's purchase may take too. */
export const ACCEPT_GAS_LIMIT: GasLimit = { osaka: 6_000_000n, amsterdam: 9_100_000n };

/**
 * A purchase of anything but an Estate. An older order: 230,766 and 628,262, both for a wearable. A signed listing: 296,879
 * and 894,189 for the dearest one of LAND, 91,541 over a plain one under Amsterdam. A plain one of a NAME takes 894,201 there.
 */
const BUY_GAS_LIMIT = { legacy: { osaka: 300_000n, amsterdam: 790_000n }, trade: { osaka: 480_000n, amsterdam: 1_240_000n } } as const satisfies Record<string, GasLimit>;

/**
 * An Estate's purchase: its registry checks the fingerprint over every parcel, about 2,300 gas each and 3,200 under
 * Amsterdam. With 100 parcels an older order takes 497,878 and 1,019,130.
 */
const BUY_ESTATE_GAS_LIMIT = { legacy: { osaka: 400_000n, amsterdam: 900_000n }, trade: { osaka: 480_000n, amsterdam: 1_180_000n }, eachParcel: { osaka: 2_800n, amsterdam: 4_050n } } as const satisfies Record<string, GasLimit>;

/** A rent: 392,062 and 1,292,583 for LAND, 5,009,996 and 7,748,253 for an Estate of 2,001 parcels. */
const RENT_GAS_LIMIT = { base: { osaka: 550_000n, amsterdam: 1_660_000n }, eachParcel: { osaka: 2_500n, amsterdam: 4_020n } } as const satisfies Record<string, GasLimit>;

const minOf = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** The most gas a rent of `parcels` (0 for LAND) may take. */
export const rentGasLimit = (parcels: bigint, rules: GasRules): bigint => RENT_GAS_LIMIT.base[rules] + RENT_GAS_LIMIT.eachParcel[rules] * parcels;

/** The most parcels a rented Estate may have: the most whose rent's limit fits in one transaction (6,490, and 3,760). */
export const rentParcelsLimit = (rules: GasRules): bigint => (TRANSACTION_GAS_LIMIT - RENT_GAS_LIMIT.base[rules]) / RENT_GAS_LIMIT.eachParcel[rules];

/** The Estate `venue` buys or rents, by the contract its call names; null for anything else, whatever a page says it is. */
export function estateIn(venue: EthereumVenue, chainId: EthereumChainId): { contract: string; tokenId: bigint } | null {
  const token =
    venue.kind === "legacy"
      ? { contract: venue.nft, tokenId: venue.tokenId }
      : venue.kind === "trade"
        ? { contract: venue.trade.sent[0]?.contractAddress ?? "", tokenId: venue.trade.sent[0]?.value ?? 0n }
        : venue.kind === "rent"
          ? { contract: venue.listing.contractAddress, tokenId: venue.listing.tokenId }
          : null;
  return token !== null && token.contract.toLowerCase() === landNetwork(chainId).estate.toLowerCase() ? token : null;
}

/** The most gas a purchase may take. `parcels`: how many the Estate it buys has; null for anything that isn't one (`estateIn`). */
export function buyGasLimit(kind: "legacy" | "trade", parcels: bigint | null, rules: GasRules): bigint {
  if (parcels === null) return BUY_GAS_LIMIT[kind][rules];
  return minOf(BUY_ESTATE_GAS_LIMIT[kind][rules] + BUY_ESTATE_GAS_LIMIT.eachParcel[rules] * parcels, ACCEPT_GAS_LIMIT[rules]);
}

/** The most gas registering a NAME may take. */
export const nameGasLimit = (rules: GasRules): bigint => NAME_GAS_LIMIT[rules];
