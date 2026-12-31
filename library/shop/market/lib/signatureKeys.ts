import { encodeAbiParameters, hashTypedData, keccak256, parseAbi, type Hex } from "viem";
import { marketplaceForTrade } from "./contracts";
import { DOMAIN_TYPES, chainSalt } from "./intentParts";
import { signedTradeTypedData, TRADE_TYPES } from "./resaleIntent";
import type { OnChainTrade } from "./sendIntent";

/** What the marketplaces and the CouponManagers keep of the signatures made for them. */
export const SIGNATURES_ABI = parseAbi([
  "function contractSignatureIndex() view returns (uint256)",
  "function signerSignatureIndex(address) view returns (uint256)",
  "function cancelledSignatures(bytes32) view returns (bool)",
  "function signatureUses(bytes32) view returns (uint256)",
]);

/** A coupon as `acceptWithCoupon` takes it: a discount signed by the seller of the trade it goes with. */
export type OnChainCoupon = { signature: Hex; checks: Omit<OnChainTrade["checks"], "allowedProof">; couponAddress: Hex; data: Hex };

/**
 * The keys a Decentraland contract may record a signature's uses and cancellation under, one per generation of the
 * contract: the signature's hash (the first), `keccak256(abi.encode(signer, keccak256(signature)))` (since the
 * contract keyed them per signer), and `keccak256(abi.encode(signer, digest))` on the EIP-712 digest of what was signed (the
 * newest). It is recorded under one of them only, so reading all three always answers: a hit in any is the signature's.
 */
function signatureKeys(signer: string, signature: Hex, digest: Hex | null): Hex[] {
  const hashed = keccak256(signature);
  const perSigner = (handle: Hex) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [signer as Hex, handle]));
  return [hashed, perSigner(hashed), ...(digest ? [perSigner(digest)] : [])];
}

/** A trade's keys (`signatureKeys`) at the marketplace it was signed for. */
export function tradeSignatureKeys(trade: OnChainTrade, marketplace: string, chainId: number): Hex[] {
  const market = marketplaceForTrade({ contract: marketplace, chainId });
  return signatureKeys(trade.signer, trade.signature, market && hashTypedData(signedTradeTypedData(trade, market)));
}

/** The same for a coupon of `signer`'s, at the CouponManager it was signed for. */
export function couponSignatureKeys(coupon: OnChainCoupon, signer: string, manager: { address: string; name: string; version: string; chainId: number }): Hex[] {
  const { checks, couponAddress, data, signature } = coupon;
  const digest = hashTypedData({
    domain: { name: manager.name, version: manager.version, verifyingContract: manager.address as Hex, salt: chainSalt(manager.chainId) as Hex },
    types: {
      EIP712Domain: DOMAIN_TYPES,
      Coupon: [
        { name: "checks", type: "Checks" },
        { name: "couponAddress", type: "address" },
        { name: "data", type: "bytes" },
      ],
      Checks: TRADE_TYPES.Checks,
      ExternalCheck: TRADE_TYPES.ExternalCheck,
    },
    primaryType: "Coupon",
    message: { checks, couponAddress, data },
  });
  return signatureKeys(signer, signature, digest);
}
