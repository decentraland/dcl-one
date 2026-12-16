// from: marketplace@f3956826:webapp/src/modules/nft/estate/utils.ts (getFingerprint, computeEstateFingerprint),
// webapp/src/lib/estateUpgrade.ts
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.
// The Estate registry's composition fingerprint (renting an estate binds the rental to it) and the
// LR-XOR upgrade rule that makes some pre-upgrade estate listings non-executable.

import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, parseAbiParameters, type Hex } from "viem";

import { landTokenId } from "./contracts";
import { readContract, type ChainReader } from "./read";

export const estateRegistryAbi = parseAbi([
  "function getFingerprintV2(uint256 estateId) view returns (bytes32)",
  "function getEstateSize(uint256 estateId) view returns (uint256)",
  "function estateLandIds(uint256 estateId, uint256 index) view returns (uint256)",
]);

/** The registry's `getFingerprintV2` for an estate, read now. */
export function readEstateFingerprint(reader: ChainReader, registry: string, estateId: string, signal?: AbortSignal): Promise<Hex> {
  return readContract<Hex>(reader, registry, estateRegistryAbi, "getFingerprintV2", [BigInt(estateId)], signal);
}

/** Multicall3, at this address on every chain the Shop reads: it answers many reads from one block. */
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const multicallAbi = parseAbi([
  "struct Call { address target; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function tryAggregate(bool requireSuccess, Call[] calls) view returns (Result[] returnData)",
]);

/** Parcels read in one call: the node's relay refuses a larger request (an Estate can hold thousands). */
const PARCELS_PER_CALL = 1_500;

/** An Estate as the registry holds it now: its fingerprint, and whether its parcels are the ones it was shown with. */
export type EstateAsShown = { fingerprint: Hex; asShown: boolean };

/**
 * The fingerprint a purchase of the Estate is bound to, read together with its parcels, which are compared with `shown`
 * as a set: the registry keeps them in an order of its own, and one can be swapped for another at the same size. Each
 * call reads the fingerprint too, which stands for every parcel, so calls that answer the same one read the same Estate.
 */
export async function readEstateAsShown(
  reader: ChainReader,
  registry: string,
  estateId: string,
  shown: readonly { x: number; y: number }[],
  signal?: AbortSignal,
): Promise<EstateAsShown> {
  const id = BigInt(estateId);
  const ids = new Set(shown.map(({ x, y }) => landTokenId(x, y)));
  const call = (functionName: "getFingerprintV2" | "getEstateSize" | "estateLandIds", args: readonly bigint[]) => ({
    target: registry as Hex,
    callData: encodeFunctionData({ abi: estateRegistryAbi, functionName, args } as never),
  });
  const decode = <T>(functionName: string, { returnData }: { returnData: Hex }) => decodeFunctionResult({ abi: estateRegistryAbi, functionName, data: returnData } as never) as T;
  const read = async (from: number) => {
    const parcels = Array.from({ length: Math.min(PARCELS_PER_CALL, ids.size - from) }, (_, index) => call("estateLandIds", [id, BigInt(from + index)]));
    const calls = [call("getFingerprintV2", [id]), call("getEstateSize", [id]), ...parcels];
    const results = await readContract<readonly { success: boolean; returnData: Hex }[]>(reader, MULTICALL3, multicallAbi, "tryAggregate", [false, calls], signal);
    const [fingerprint, size, ...held] = results;
    if (results.length !== calls.length || !fingerprint?.success || !size?.success) throw new Error("The Estate registry didn't answer");
    return {
      fingerprint: decode<Hex>("getFingerprintV2", fingerprint),
      asShown: decode<bigint>("getEstateSize", size) === BigInt(ids.size) && held.every((parcel) => parcel.success && ids.has(decode<bigint>("estateLandIds", parcel).toString())),
    };
  };
  const [first, ...rest] = await Promise.all(Array.from({ length: Math.max(1, Math.ceil(ids.size / PARCELS_PER_CALL)) }, (_, index) => read(index * PARCELS_PER_CALL)));
  if (rest.some(({ fingerprint }) => fingerprint !== first!.fingerprint)) throw new Error("The Estate changed while it was read");
  return { fingerprint: first!.fingerprint, asShown: [first!, ...rest].every(({ asShown }) => asShown) };
}

/** `getFingerprintV2`, computed off-chain from the land ids in the registry's storage order. */
export function computeEstateFingerprint(estateId: string, landIds: readonly string[]): Hex {
  return keccak256(encodeAbiParameters(parseAbiParameters("string, uint256, uint256[]"), ["estateId", BigInt(estateId), landIds.map((id) => BigInt(id))]));
}

/** A parcel carries no fingerprint: the zero word, as upstream's `randomBytes(32).map(() => 0)`. */
export const ZERO_FINGERPRINT: Hex = `0x${"00".repeat(32)}`;

/** Estates larger than this cannot honor a pre-upgrade (v1) fingerprint. */
export const ESTATE_LR_XOR_SAFE_MAX_SIZE = 18;
/** Unix seconds from which listings are signed against getFingerprintV2. */
export const ESTATE_V2_FINGERPRINT_LISTING_CUTOFF = 1779284232;

const toSeconds = (t: number) => (t > 1e12 ? Math.floor(t / 1000) : t);

/** A pre-upgrade listing on a large estate is no longer executable and must be re-created. */
export function isEstateListingAffectedByUpgrade(estateSize: number | null | undefined, listingCreatedAt: number | null | undefined): boolean {
  if (estateSize == null || estateSize <= ESTATE_LR_XOR_SAFE_MAX_SIZE) return false;
  if (listingCreatedAt == null) return false;
  return toSeconds(listingCreatedAt) < ESTATE_V2_FINGERPRINT_LISTING_CUTOFF;
}
